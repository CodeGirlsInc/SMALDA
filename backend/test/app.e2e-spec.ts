/**
 * E2E test suite — critical user journeys
 *
 * Requires real Postgres 16 + Redis 7 (matches the CI backend-e2e job).
 * External services (Stellar, Mail, Queue) are mocked so no network calls
 * are made during the test run.
 */

import { Test, TestingModule } from '@nestjs/testing';
import {
  INestApplication,
  VersioningType,
  ValidationPipe,
} from '@nestjs/common';
import { DataSource } from '@nestjs/typeorm';
import * as request from 'supertest';
import { PDFDocument } from 'pdf-lib';

import { AppModule } from '../src/app.module';
import { StellarService } from '../src/stellar/stellar.service';
import { QueueService } from '../src/queue/queue.service';
import { MailService } from '../src/mail/mail.service';
import { DocumentProcessor } from '../src/queue/document.processor';
import { User, UserRole } from '../src/users/entities/user.entity';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockStellarService = {
  anchorHash: jest
    .fn()
    .mockResolvedValue({ txHash: 'mock-tx-hash', ledger: 12345 }),
  verifyHash: jest.fn().mockResolvedValue(true),
};

const mockQueueService = {
  enqueueAnalyze: jest.fn().mockResolvedValue({}),
  enqueueAnchor: jest.fn().mockResolvedValue({}),
  getConnectionOptions: jest
    .fn()
    .mockReturnValue({ host: 'localhost', port: 6379 }),
  onModuleDestroy: jest.fn(),
  queueName: 'document-processing',
};

const mockMailService = {
  sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
  sendPasswordReset: jest.fn().mockResolvedValue(undefined),
  sendWelcome: jest.fn().mockResolvedValue(undefined),
  sendVerificationComplete: jest.fn().mockResolvedValue(undefined),
  sendRiskAlert: jest.fn().mockResolvedValue(undefined),
};

const mockDocumentProcessor = {
  onModuleDestroy: jest.fn(),
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let pdfCounter = 0;

async function createTestPdf(): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  // Vary page size to produce unique file hashes
  pdfDoc.addPage([612 + (pdfCounter++ % 20), 792]);
  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('App (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(StellarService)
      .useValue(mockStellarService)
      .overrideProvider(QueueService)
      .useValue(mockQueueService)
      .overrideProvider(MailService)
      .useValue(mockMailService)
      .overrideProvider(DocumentProcessor)
      .useValue(mockDocumentProcessor)
      .compile();

    app = moduleFixture.createNestApplication();

    // Mirror the production bootstrap (see main.ts)
    app.setGlobalPrefix('api');
    app.enableVersioning({
      type: VersioningType.URI,
      defaultVersion: '1',
    });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );

    await app.init();
    dataSource = app.get(DataSource);
  });

  beforeEach(async () => {
    // Truncate every table between tests for isolation
    const tables = [
      'activities',
      'access_logs',
      'disputes',
      'dispute_reasons',
      'verification_records',
      'documents',
      'users',
    ];
    for (const table of tables) {
      await dataSource.query(`TRUNCATE TABLE "${table}" CASCADE`);
    }

    // Clear mock call counts between tests
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  /** Convenience wrapper — register a user and return the supertest response. */
  async function register(
    email: string,
    password: string,
    fullName: string,
  ) {
    return request(app.getHttpServer())
      .post('/api/v1/auth/register')
      .send({ email, password, fullName });
  }

  /** Convenience wrapper — login and return the supertest response. */
  async function login(email: string, password: string) {
    return request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password });
  }

  // ════════════════════════════════════════════════════════════════════════
  // 1. Auth flow
  // ════════════════════════════════════════════════════════════════════════

  describe('Auth flow', () => {
    it('should register a new user and return an access_token', async () => {
      const res = await register('alice@test.com', 'Password123!', 'Alice');
      expect(res.status).toBe(201);
      expect(res.body).toHaveProperty('access_token');
      expect(res.body).toHaveProperty('refresh_token');
    });

    it('should login with valid credentials and return both tokens', async () => {
      await register('bob@test.com', 'Secret456!', 'Bob');
      const res = await login('bob@test.com', 'Secret456!');
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('access_token');
      expect(res.body).toHaveProperty('refresh_token');
    });

    it('should reject duplicate email registration with 409', async () => {
      await register('dup@test.com', 'Password123!', 'First');
      const res = await register('dup@test.com', 'Password123!', 'Second');
      expect(res.status).toBe(409);
    });

    it('should reject login with wrong password with 401', async () => {
      await register('wrong@test.com', 'Correct123!', 'User');
      const res = await login('wrong@test.com', 'incorrect');
      expect(res.status).toBe(401);
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // 2. Document journey: register → upload → list → get → risk → verify
  // ════════════════════════════════════════════════════════════════════════

  describe('Document journey', () => {
    let token: string;

    beforeEach(async () => {
      const reg = await register(
        'docuser@test.com',
        'Password123!',
        'Doc User',
      );
      token = reg.body.access_token;
    });

    it('should upload → list → get → risk-assess → verify', async () => {
      const pdfBuffer = await createTestPdf();

      // ── Upload ──────────────────────────────────────────────────────────
      const uploadRes = await request(app.getHttpServer())
        .post('/api/v1/documents/upload')
        .set('Authorization', `Bearer ${token}`)
        .attach('file', pdfBuffer, {
          filename: 'land-title.pdf',
          contentType: 'application/pdf',
        });
      expect(uploadRes.status).toBe(202);
      const docId: string = uploadRes.body.id;
      expect(docId).toBeDefined();

      // ── List documents ──────────────────────────────────────────────────
      const listRes = await request(app.getHttpServer())
        .get('/api/v1/documents')
        .set('Authorization', `Bearer ${token}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.data.length).toBeGreaterThanOrEqual(1);

      // ── Get single document ─────────────────────────────────────────────
      const getRes = await request(app.getHttpServer())
        .get(`/api/v1/documents/${docId}`)
        .set('Authorization', `Bearer ${token}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.id).toBe(docId);

      // ── Risk assessment ─────────────────────────────────────────────────
      const riskRes = await request(app.getHttpServer())
        .get(`/api/v1/documents/${docId}/risk`)
        .set('Authorization', `Bearer ${token}`);
      expect(riskRes.status).toBe(200);
      expect(riskRes.body).toHaveProperty('score');
      expect(typeof riskRes.body.score).toBe('number');
      expect(riskRes.body).toHaveProperty('flags');
      expect(Array.isArray(riskRes.body.flags)).toBe(true);

      // ── Verify (queue) ──────────────────────────────────────────────────
      // The queue is mocked, so finish the analysis step by hand.
      await dataSource.query(
        `UPDATE "documents" SET "status" = 'analyzed' WHERE "id" = $1`,
        [docId],
      );
      const verifyRes = await request(app.getHttpServer())
        .post(`/api/v1/documents/${docId}/verify`)
        .set('Authorization', `Bearer ${token}`);
      expect(verifyRes.status).toBe(202);
      expect(verifyRes.body.message).toBe('Verification queued');
      expect(mockQueueService.enqueueAnchor).toHaveBeenCalledWith(
        docId,
        expect.anything(),
      );
    });

    it('should return the existing document when uploading a duplicate hash', async () => {
      const pdfBuffer = await createTestPdf();

      const first = await request(app.getHttpServer())
        .post('/api/v1/documents/upload')
        .set('Authorization', `Bearer ${token}`)
        .attach('file', pdfBuffer, {
          filename: 'doc-v1.pdf',
          contentType: 'application/pdf',
        });
      expect(first.status).toBe(202);

      // Upload the exact same bytes again
      const second = await request(app.getHttpServer())
        .post('/api/v1/documents/upload')
        .set('Authorization', `Bearer ${token}`)
        .attach('file', pdfBuffer, {
          filename: 'doc-v2.pdf',
          contentType: 'application/pdf',
        });
      expect(second.status).toBe(200);
      expect(second.body.id).toBe(first.body.id);
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // 3. Authorization — cross-user isolation
  // ════════════════════════════════════════════════════════════════════════

  describe('Authorization', () => {
    let tokenA: string;
    let tokenB: string;
    let docIdA: string;

    beforeEach(async () => {
      const regA = await register('usera@test.com', 'Password123!', 'User A');
      tokenA = regA.body.access_token;

      const regB = await register('userb@test.com', 'Password123!', 'User B');
      tokenB = regB.body.access_token;

      // User A uploads a document
      const pdfBuffer = await createTestPdf();
      const uploadRes = await request(app.getHttpServer())
        .post('/api/v1/documents/upload')
        .set('Authorization', `Bearer ${tokenA}`)
        .attach('file', pdfBuffer, {
          filename: 'user-a-doc.pdf',
          contentType: 'application/pdf',
        });
      docIdA = uploadRes.body.id;
    });

    it('should prevent User B from reading User A\'s document (403)', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/v1/documents/${docIdA}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(403);
    });

    it('should only return User B\'s own documents', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/documents')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(0);
    });

    it('should return only User B\'s own disputes', async () => {
      // File a dispute as User A
      await request(app.getHttpServer())
        .post('/api/v1/disputes')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ documentId: docIdA, description: 'Ownership dispute test' });

      // User B should see no disputes
      const res = await request(app.getHttpServer())
        .get('/api/v1/disputes')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(0);
    });

    it('should reject unauthenticated requests to protected endpoints (401)', async () => {
      const res = await request(app.getHttpServer()).get('/api/v1/documents');
      expect(res.status).toBe(401);
    });

    it('should reject regular user from admin access-logs endpoint (403)', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/admin/access-logs')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(res.status).toBe(403);
    });

    it('should reject unauthenticated request to admin access-logs (401)', async () => {
      const res = await request(app.getHttpServer()).get(
        '/api/v1/admin/access-logs',
      );
      expect(res.status).toBe(401);
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // 4. Public verification path (no authentication)
  // ════════════════════════════════════════════════════════════════════════

  describe('Public verification', () => {
    it('should return verified: false for an unknown hash', async () => {
      const hash = 'a'.repeat(64); // valid SHA-256 format, unknown
      const res = await request(app.getHttpServer()).get(
        `/api/v1/verify/${hash}`,
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        verified: false,
        message: 'Document not found',
      });
    });

    it('should reject an invalid hash format with 400', async () => {
      const res = await request(app.getHttpServer()).get(
        '/api/v1/verify/not-a-hash',
      );
      expect(res.status).toBe(400);
    });

    it('should reject a hash that is too short', async () => {
      const res = await request(app.getHttpServer()).get(
        '/api/v1/verify/abc123',
      );
      expect(res.status).toBe(400);
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // 5. Last-admin protection
  // ════════════════════════════════════════════════════════════════════════

  describe('Last-admin protection', () => {
    it('leaves at least one admin when two admins are demoted concurrently', async () => {
      await register('admin-a@test.com', 'Password123!', 'Admin A');
      await register('admin-b@test.com', 'Password123!', 'Admin B');

      const users = dataSource.getRepository(User);
      await users.update(
        { email: 'admin-a@test.com' },
        { role: UserRole.ADMIN },
      );
      await users.update(
        { email: 'admin-b@test.com' },
        { role: UserRole.ADMIN },
      );

      const [adminA, adminB] = await users.find({
        where: { role: UserRole.ADMIN },
        order: { email: 'ASC' },
      });

      const tokenA = (await login('admin-a@test.com', 'Password123!')).body
        .access_token;
      const tokenB = (await login('admin-b@test.com', 'Password123!')).body
        .access_token;
      const results = await Promise.all([
        request(app.getHttpServer())
          .patch(`/api/v1/users/${adminB.id}`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ role: UserRole.USER }),
        request(app.getHttpServer())
          .patch(`/api/v1/users/${adminA.id}`)
          .set('Authorization', `Bearer ${tokenB}`)
          .send({ role: UserRole.USER }),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual([200, 400]);

      const remainingAdmins = await users.count({
        where: { role: UserRole.ADMIN },
      });
      expect(remainingAdmins).toBeGreaterThanOrEqual(1);
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // 6. Health check
  // ════════════════════════════════════════════════════════════════════════

  describe('Health check', () => {
    it('should return a health status object', async () => {
      const res = await request(app.getHttpServer()).get('/api/v1/health');
      // Status may be 200 (ok) or 503 (degraded) depending on infra;
      // the important thing is that the endpoint responds.
      expect([200, 503]).toContain(res.status);
      expect(res.body).toHaveProperty('status');
      expect(['ok', 'error']).toContain(res.body.status);
    });
  });
});
