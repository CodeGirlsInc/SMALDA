import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { RefreshSession } from './entities/refresh-session.entity';
import { TwoFactorService } from './two-factor.service';
import { TokenRevocationService } from './token-revocation.service';
import { ActivityTrackerService } from '../activity-tracker/activity-tracker.service';
import { MailService } from '../mail/mail.service';

const mockUser = {
  id: 'user-1',
  email: 'test@example.com',
  passwordHash: '$2b$12$hashedpassword',
  fullName: 'Test User',
  role: 'user' as const,
  isVerified: true,
};

const mockUsersService = {
  findByEmail: jest.fn(),
  create: jest.fn(),
  findById: jest.fn(),
  update: jest.fn(),
  changeEmail: jest.fn(),
};

const mockJwtService = {
  signAsync: jest.fn().mockResolvedValue('mock-token'),
  verifyAsync: jest.fn(),
  decode: jest.fn(),
};

const revokedJtis = new Set<string>();
const mockRevocationService = {
  revoke: jest.fn(async (jti: string) => {
    revokedJtis.add(jti);
  }),
  revokeUser: jest.fn(),
  isUserRevoked: jest.fn().mockResolvedValue(false),
  isRevoked: jest.fn(async (jti?: string) => !!jti && revokedJtis.has(jti)),
};

const mockMailService = {
  sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
  sendPasswordReset: jest.fn().mockResolvedValue(undefined),
};

const mockSessionsRepository = {
  save: jest.fn(async (session: object) => ({ id: 'session-1', ...session })),
  create: jest.fn((session: object) => session),
  update: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
};

describe('AuthService', () => {
  let service: AuthService;

  beforeEach(async () => {
    jest.clearAllMocks();
    revokedJtis.clear();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: mockUsersService },
        { provide: JwtService, useValue: mockJwtService },
        {
          provide: getRepositoryToken(RefreshSession),
          useValue: mockSessionsRepository,
        },
        { provide: TwoFactorService, useValue: { challenge: jest.fn() } },
        { provide: TokenRevocationService, useValue: mockRevocationService },
        { provide: ActivityTrackerService, useValue: { record: jest.fn() } },
        { provide: MailService, useValue: mockMailService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'JWT_SECRET') return 'test-secret';
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('listSessions()', () => {
    beforeEach(() => {
      mockSessionsRepository.find.mockResolvedValueOnce([
        { id: 'session-1' },
        { id: 'session-2' },
      ]);
    });

    it('marks the session the refresh token belongs to', async () => {
      mockJwtService.verifyAsync.mockResolvedValueOnce({ sid: 'session-2' });

      const sessions = await service.listSessions('user-1', 'refresh-token');

      expect(sessions.map((s) => s.current)).toEqual([false, true]);
    });

    it('marks none when the refresh token is invalid', async () => {
      mockJwtService.verifyAsync.mockRejectedValueOnce(new Error('expired'));

      const sessions = await service.listSessions('user-1', 'refresh-token');

      expect(sessions.map((s) => s.current)).toEqual([false, false]);
    });
  });

  describe('handleOAuthLogin()', () => {
    it('should create a new user if no existing user with same email', async () => {
      mockUsersService.findByEmail.mockResolvedValue(null);
      mockUsersService.create.mockResolvedValue({
        ...mockUser,
        passwordHash: null,
      });

      const result = await service.handleOAuthLogin(
        'new@example.com',
        'New User',
      );
      expect(mockUsersService.create).toHaveBeenCalledWith({
        email: 'new@example.com',
        fullName: 'New User',
        passwordHash: null,
        role: 'user',
        isVerified: true,
      });
      expect(result.access_token).toBe('mock-token');
    });

    it('should link OAuth to existing OAuth-only account (no password)', async () => {
      const existingOAuthUser = { ...mockUser, passwordHash: null };
      mockUsersService.findByEmail.mockResolvedValue(existingOAuthUser);

      const result = await service.handleOAuthLogin(
        'test@example.com',
        'Test User',
      );
      expect(result.access_token).toBe('mock-token');
      expect(mockUsersService.create).not.toHaveBeenCalled();
    });

    it('should reject OAuth login if email matches a password-based account', async () => {
      mockUsersService.findByEmail.mockResolvedValue(mockUser);

      await expect(
        service.handleOAuthLogin('test@example.com', 'Test User'),
      ).rejects.toThrow(ConflictException);
    });

    it('should throw BadRequestException if no email is provided', async () => {
      await expect(
        service.handleOAuthLogin('', 'Test User'),
      ).rejects.toThrow('Email is required');
    });
  });

  describe('OAuth exchange codes', () => {
    it('consumes a code exactly once', async () => {
      const code = await service.createOAuthExchangeCode({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
      });

      await expect(service.exchangeOAuthCode(code)).resolves.toEqual({
        access_token: 'access-token',
        refresh_token: 'refresh-token',
      });
      await expect(service.exchangeOAuthCode(code)).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('logout()', () => {
    const exp = () => Math.floor(Date.now() / 1000) + 3600;

    it('should revoke the jti of a verified token', async () => {
      mockJwtService.verifyAsync.mockResolvedValueOnce({
        sub: 'user-1',
        jti: 'jti-1',
        exp: exp(),
      });

      await service.logout('test-token');
      await expect(service.isTokenBlacklisted('jti-1')).resolves.toBe(true);
    });

    it('revokes both distinct verified access credentials', async () => {
      mockJwtService.verifyAsync.mockImplementation(async (token: string) => ({
        sub: 'user-1',
        jti: `jti-${token}`,
        exp: exp(),
      }));

      await service.logout(
        ['access-token-a', 'access-token-b'],
        'refresh-token',
      );

      await expect(
        service.isTokenBlacklisted('jti-access-token-a'),
      ).resolves.toBe(true);
      await expect(
        service.isTokenBlacklisted('jti-access-token-b'),
      ).resolves.toBe(true);
    });

    it('continues revoking after a malformed access credential', async () => {
      mockJwtService.verifyAsync.mockImplementation(async (token: string) => {
        if (token === 'bad-access-token') throw new Error('invalid');
        return { sub: 'user-1', jti: `jti-${token}`, exp: exp() };
      });

      await service.logout(
        ['bad-access-token', 'good-access-token'],
        'refresh-token',
      );

      await expect(
        service.isTokenBlacklisted('jti-good-access-token'),
      ).resolves.toBe(true);
      await expect(
        service.isTokenBlacklisted('jti-bad-access-token'),
      ).resolves.toBe(false);
    });

    it('should handle malformed tokens gracefully', async () => {
      mockJwtService.verifyAsync.mockRejectedValueOnce(new Error('invalid'));

      await expect(service.logout('bad-token')).resolves.toBeUndefined();
      expect(mockRevocationService.revoke).not.toHaveBeenCalled();
    });
  });

  describe('isTokenBlacklisted()', () => {
    it('should return false for non-revoked tokens', async () => {
      await expect(service.isTokenBlacklisted('nonexistent-jti')).resolves.toBe(
        false,
      );
    });
  });

  describe('resetPassword()', () => {
    const payload = () => ({
      sub: 'user-1',
      typ: 'password_reset',
      jti: 'reset-1',
      exp: Math.floor(Date.now() / 1000) + 600,
    });

    it('rejects the old base64(email) tokens', async () => {
      mockJwtService.verifyAsync.mockRejectedValueOnce(new Error('malformed'));
      await expect(
        service.resetPassword(
          Buffer.from('test@example.com').toString('base64'),
          'NewPassword1!',
        ),
      ).rejects.toThrow('Invalid or expired token');
      expect(mockUsersService.update).not.toHaveBeenCalled();
    });

    it('rejects a token issued for another purpose', async () => {
      mockJwtService.verifyAsync.mockResolvedValueOnce({
        ...payload(),
        typ: 'access',
      });
      await expect(
        service.resetPassword('token', 'NewPassword1!'),
      ).rejects.toThrow('Invalid or expired token');
    });

    it('revokes sessions and access tokens, and works only once', async () => {
      mockJwtService.verifyAsync
        .mockResolvedValueOnce(payload())
        .mockResolvedValueOnce(payload());

      await service.resetPassword('token', 'NewPassword1!');
      expect(mockSessionsRepository.update).toHaveBeenCalledWith(
        { userId: 'user-1' },
        { revokedAt: expect.any(Date) },
      );
      expect(mockRevocationService.revokeUser).toHaveBeenCalledWith(
        'user-1',
        3600,
      );

      await expect(
        service.resetPassword('token', 'Another1!'),
      ).rejects.toThrow('Invalid or expired token');
    });
  });

  describe('setPassword()', () => {
    const oauthUser = { ...mockUser, passwordHash: null };

    it('sets a password for an OAuth-only user after a recent login', async () => {
      mockUsersService.findById.mockResolvedValue(oauthUser);
      mockJwtService.verifyAsync.mockResolvedValueOnce({
        sub: oauthUser.id,
        iat: Math.floor(Date.now() / 1000) - 60,
      });

      await expect(
        service.setPassword(oauthUser.id, 'NewPassword123!', 'recent-token'),
      ).resolves.toEqual({ message: 'Password set. Please sign in again.' });
      expect(mockUsersService.update).toHaveBeenCalledWith(oauthUser.id, {
        passwordHash: expect.any(String),
      });
      expect(mockSessionsRepository.update).toHaveBeenCalledWith(
        { userId: oauthUser.id },
        { revokedAt: expect.any(Date) },
      );
    });

    it('rejects a stale login token', async () => {
      mockUsersService.findById.mockResolvedValue(oauthUser);
      mockJwtService.verifyAsync.mockResolvedValueOnce({
        sub: oauthUser.id,
        iat: Math.floor(Date.now() / 1000) - 3600,
      });

      await expect(
        service.setPassword(oauthUser.id, 'NewPassword123!', 'stale-token'),
      ).rejects.toThrow(UnauthorizedException);
      expect(mockUsersService.update).not.toHaveBeenCalled();
    });

    it('does not overwrite an existing password', async () => {
      mockUsersService.findById.mockResolvedValue(mockUser);
      mockJwtService.verifyAsync.mockResolvedValueOnce({
        sub: mockUser.id,
        iat: Math.floor(Date.now() / 1000),
      });

      await expect(
        service.setPassword(mockUser.id, 'NewPassword123!', 'recent-token'),
      ).rejects.toThrow(ConflictException);
      expect(mockUsersService.update).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// refreshToken() — atomic rotation and token-family revocation (#1746)
// ---------------------------------------------------------------------------
describe('AuthService — refreshToken() concurrency and replay (#1746)', () => {
  let service: AuthService;

  /**
   * Tracks sessions by id.  The `affected` field returned by the query builder
   * update mirrors TypeORM's UpdateResult.
   */
  let sessions: Map<string, { userId: string; revokedAt: Date | null }>;

  const mockJwtServiceLocal = {
    signAsync: jest.fn().mockResolvedValue('new-token'),
    verifyAsync: jest.fn(),
  };
  const revokedJtisLocal = new Set<string>();
  const mockRevocationLocal = {
    revoke: jest.fn(async (jti: string) => { revokedJtisLocal.add(jti); }),
    revokeUser: jest.fn(),
    isUserRevoked: jest.fn().mockResolvedValue(false),
    isRevoked: jest.fn(async (jti?: string) => !!jti && revokedJtisLocal.has(jti)),
  };

  /**
   * Builds a fake repository whose `createQueryBuilder` supports the atomic
   * UPDATE … WHERE revoked_at IS NULL pattern.
   */
  function buildFakeSessionsRepo() {
    sessions = new Map([
      ['session-active', { userId: 'user-1', revokedAt: null }],
    ]);

    return {
      save: jest.fn(async (s: object) => ({ id: 'session-new', ...s })),
      create: jest.fn((s: object) => s),
      update: jest.fn(async (_where: object, _set: object) => {
        // Used by revokeAllUserSessions.
        for (const [, v] of sessions) {
          if (!v.revokedAt) v.revokedAt = new Date();
        }
      }),
      findOne: jest.fn(async () => sessions.get('session-active') ?? null),
      find: jest.fn(),
      createQueryBuilder: jest.fn(() => ({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn(async () => {
          const session = sessions.get('session-active');
          if (!session || session.revokedAt) {
            return { affected: 0 };
          }
          session.revokedAt = new Date();
          return { affected: 1 };
        }),
      })),
    };
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    revokedJtisLocal.clear();

    const fakeRepo = buildFakeSessionsRepo();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: UsersService, useValue: { findByEmail: jest.fn(), create: jest.fn(), findById: jest.fn().mockResolvedValue({ id: 'user-1', email: 'test@example.com', role: 'user' }) } },
        { provide: JwtService, useValue: mockJwtServiceLocal },
        { provide: getRepositoryToken(RefreshSession), useValue: fakeRepo },
        { provide: TwoFactorService, useValue: { challenge: jest.fn() } },
        { provide: TokenRevocationService, useValue: mockRevocationLocal },
        { provide: ActivityTrackerService, useValue: { record: jest.fn() } },
        { provide: MailService, useValue: { sendVerificationEmail: jest.fn(), sendPasswordReset: jest.fn() } },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'JWT_SECRET') return 'test-secret';
              if (key === 'JWT_REFRESH_SECRET') return 'refresh-secret';
              if (key === 'JWT_EXPIRATION') return '1h';
              return undefined;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  it('allows exactly one of two concurrent refreshes to succeed (#1746)', async () => {
    const payload = {
      sub: 'user-1',
      email: 'test@example.com',
      role: 'user',
      typ: 'refresh',
      sid: 'session-active',
      jti: 'jti-refresh-1',
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    mockJwtServiceLocal.verifyAsync.mockResolvedValue(payload);

    // Fire both refreshes concurrently with the same token.
    const [r1, r2] = await Promise.allSettled([
      service.refreshToken({ refreshToken: 'token' }),
      service.refreshToken({ refreshToken: 'token' }),
    ]);

    const successes = [r1, r2].filter((r) => r.status === 'fulfilled');
    const failures = [r1, r2].filter((r) => r.status === 'rejected');

    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect((failures[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('revokes all user sessions when a revoked refresh token is replayed (#1746)', async () => {
    const payload = {
      sub: 'user-1',
      email: 'test@example.com',
      role: 'user',
      typ: 'refresh',
      sid: 'session-active',
      jti: 'jti-refresh-replay',
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    mockJwtServiceLocal.verifyAsync.mockResolvedValue(payload);

    // First refresh succeeds and revokes the session.
    await service.refreshToken({ refreshToken: 'token' });

    // Replay well after the rotation → all sessions should be revoked.
    sessions.get('session-active')!.revokedAt = new Date(Date.now() - 60_000);
    await expect(
      service.refreshToken({ refreshToken: 'token' }),
    ).rejects.toThrow(UnauthorizedException);

    // revokeAllUserSessions (via repo.update) should have been called.
    const repo = module_sessions_repo_hack(service);
    expect(repo.update).toHaveBeenCalledWith(
      { userId: 'user-1' },
      { revokedAt: expect.any(Date) },
    );
  });

  it('only rejects a token reused right after rotation, e.g. by a second tab', async () => {
    mockJwtServiceLocal.verifyAsync.mockResolvedValue({
      sub: 'user-1',
      typ: 'refresh',
      sid: 'session-active',
      jti: 'jti-refresh-tab',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    await service.refreshToken({ refreshToken: 'token' });
    await expect(
      service.refreshToken({ refreshToken: 'token' }),
    ).rejects.toThrow(UnauthorizedException);

    expect(module_sessions_repo_hack(service).update).not.toHaveBeenCalledWith(
      { userId: 'user-1' },
      expect.anything(),
    );
    expect(mockRevocationLocal.revokeUser).not.toHaveBeenCalled();
  });
});

/** Extracts the private sessions repository from an AuthService for assertion. */
function module_sessions_repo_hack(svc: AuthService) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (svc as any).sessionsRepository;
}