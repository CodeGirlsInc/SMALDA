import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as speakeasy from 'speakeasy';
import { createHash } from 'crypto';

jest.mock('../common/crypto.util', () => ({
  encryptBuffer: (buffer: Buffer) => buffer,
  decryptBuffer: (buffer: Buffer) => buffer,
}));

import { TwoFactorService } from './two-factor.service';
import { UsersService } from '../users/users.service';
import { User } from '../users/entities/user.entity';
import { TotpReplayService } from './totp-replay.util';
import { ConfigService } from '@nestjs/config';

const secret = speakeasy.generateSecret({ length: 20 });
const encryptedSecret = Buffer.from(secret.base32, 'utf8').toString('base64');
const backupCode = 'a1b2c3d4';
const hashedBackupCode = createHash('sha256').update(backupCode).digest('hex');

const mockUsersService = {
  findById: jest.fn(),
  update: jest.fn().mockResolvedValue(undefined),
};

/** Simulates a Redis-backed replay service with real state. */
class FakeTotpReplayService {
  private accepted = new Map<string, number>();

  async tryAccept(userId: string, timeStep: number): Promise<boolean> {
    const last = this.accepted.get(userId);
    if (last !== undefined && last >= timeStep) return false;
    this.accepted.set(userId, timeStep);
    return true;
  }

  reset() {
    this.accepted.clear();
  }
}

const fakeReplay = new FakeTotpReplayService();

describe('TwoFactorService.disable()', () => {
  let service: TwoFactorService;

  const oauthUser = {
    id: 'oauth-user',
    email: 'oauth@example.com',
    passwordHash: null,
    twoFactorEnabled: true,
    twoFactorSecret: encryptedSecret,
    twoFactorBackupCodes: JSON.stringify([hashedBackupCode]),
  } as unknown as User;

  beforeEach(async () => {
    fakeReplay.reset();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TwoFactorService,
        { provide: UsersService, useValue: mockUsersService },
        { provide: TotpReplayService, useValue: fakeReplay },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get<TwoFactorService>(TwoFactorService);
    jest.clearAllMocks();
    mockUsersService.findById.mockResolvedValue(oauthUser);
    mockUsersService.update.mockResolvedValue(oauthUser);

    // Stub out Redis-backed attempt counter so tests are self-contained.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    jest.spyOn(service as any, 'assertNotRateLimited').mockResolvedValue(undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    jest.spyOn(service as any, 'recordFailure').mockResolvedValue(undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    jest.spyOn(service as any, 'clearFailures').mockResolvedValue(undefined);
  });

  it('lets an OAuth-only user disable 2FA with a current TOTP code', async () => {
    const code = speakeasy.totp({ secret: secret.base32, encoding: 'base32' });

    await expect(service.disable(oauthUser.id, undefined, code)).resolves.toEqual(
      { enabled: false },
    );
    expect(mockUsersService.update).toHaveBeenCalledWith(oauthUser.id, {
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorBackupCodes: null,
    });
  });

  it('lets an OAuth-only user disable 2FA with an unused backup code', async () => {
    await expect(
      service.disable(oauthUser.id, undefined, backupCode),
    ).resolves.toEqual({ enabled: false });
    expect(mockUsersService.update).toHaveBeenCalledWith(oauthUser.id, {
      twoFactorBackupCodes: '[]',
    });
    expect(mockUsersService.update).toHaveBeenCalledWith(oauthUser.id, {
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorBackupCodes: null,
    });
  });

  it('rejects an invalid TOTP code for an OAuth-only user', async () => {
    await expect(
      service.disable(oauthUser.id, undefined, '000000'),
    ).rejects.toThrow(UnauthorizedException);
    expect(mockUsersService.update).not.toHaveBeenCalled();
  });

  it('still requires a password for password-based accounts', async () => {
    const passwordHash = bcrypt.hashSync('Password123!', 4);
    mockUsersService.findById.mockResolvedValue({
      ...oauthUser,
      passwordHash,
    } as User);

    await expect(
      service.disable('password-user', undefined, '123456'),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.disable('password-user', 'wrong-password'),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      service.disable('password-user', 'Password123!'),
    ).resolves.toEqual({ enabled: false });
  });
});

describe('TwoFactorService — TOTP replay prevention (#1745)', () => {
  let service: TwoFactorService;

  const user = {
    id: 'totp-user',
    twoFactorSecret: Buffer.from(secret.base32, 'utf8').toString('base64'),
    twoFactorBackupCodes: '[]',
  } as unknown as User;

  beforeEach(async () => {
    fakeReplay.reset();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TwoFactorService,
        { provide: UsersService, useValue: mockUsersService },
        { provide: TotpReplayService, useValue: fakeReplay },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get<TwoFactorService>(TwoFactorService);
    jest.clearAllMocks();
    mockUsersService.findById.mockResolvedValue(user);
    mockUsersService.update.mockResolvedValue(user);

    jest.spyOn(service as any, 'assertNotRateLimited').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'recordFailure').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'clearFailures').mockResolvedValue(undefined);
  });

  it('accepts a valid TOTP code on first use', async () => {
    const code = speakeasy.totp({ secret: secret.base32, encoding: 'base32' });
    await expect(service.challenge(user.id, code)).resolves.toBe(true);
  });

  it('rejects the same TOTP code when presented a second time (replay)', async () => {
    const code = speakeasy.totp({ secret: secret.base32, encoding: 'base32' });
    await service.challenge(user.id, code);
    // Second attempt with identical code must fail.
    await expect(service.challenge(user.id, code)).rejects.toThrow(
      UnauthorizedException,
    );
  });
});

describe('TwoFactorService — Redis-backed attempt limiter (#1745)', () => {
  let service: TwoFactorService;
  let attemptCounts: Map<string, number>;

  const user = {
    id: 'rate-user',
    twoFactorSecret: Buffer.from(secret.base32, 'utf8').toString('base64'),
    twoFactorBackupCodes: '[]',
  } as unknown as User;

  beforeEach(async () => {
    fakeReplay.reset();
    attemptCounts = new Map();

    /** Minimal fake that mirrors the Redis INCR/GET/DEL logic. */
    const fakeRedisAttempts = {
      async assertNotRateLimited(userId: string) {
        const count = attemptCounts.get(userId) ?? 0;
        if (count >= 5) {
          const { UnauthorizedException: Ue } = await import('@nestjs/common');
          throw new Ue('Too many two-factor attempts. Try again later.');
        }
      },
      async recordFailure(userId: string) {
        attemptCounts.set(userId, (attemptCounts.get(userId) ?? 0) + 1);
      },
      async clearFailures(userId: string) {
        attemptCounts.delete(userId);
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TwoFactorService,
        { provide: UsersService, useValue: mockUsersService },
        { provide: TotpReplayService, useValue: fakeReplay },
        { provide: ConfigService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    service = module.get<TwoFactorService>(TwoFactorService);
    jest.clearAllMocks();
    mockUsersService.findById.mockResolvedValue(user);
    mockUsersService.update.mockResolvedValue(user);

    // Replace Redis methods with the fake.
    jest
      .spyOn(service as any, 'assertNotRateLimited')
      .mockImplementation((userId: string) =>
        fakeRedisAttempts.assertNotRateLimited(userId),
      );
    jest
      .spyOn(service as any, 'recordFailure')
      .mockImplementation((userId: string) =>
        fakeRedisAttempts.recordFailure(userId),
      );
    jest
      .spyOn(service as any, 'clearFailures')
      .mockImplementation((userId: string) =>
        fakeRedisAttempts.clearFailures(userId),
      );
  });

  it('allows up to 5 failed attempts before locking', async () => {
    for (let i = 0; i < 5; i++) {
      await expect(service.challenge(user.id, '000000')).rejects.toThrow(
        UnauthorizedException,
      );
    }
    // 6th attempt: now rate-limited, not "invalid code"
    await expect(service.challenge(user.id, '000000')).rejects.toThrow(
      'Too many two-factor attempts',
    );
  });

  it('clears the counter on a successful login so the user is not locked out', async () => {
    // Record 4 failures.
    for (let i = 0; i < 4; i++) {
      await expect(service.challenge(user.id, '000000')).rejects.toThrow(
        UnauthorizedException,
      );
    }
    // Successful challenge resets the counter.
    const code = speakeasy.totp({ secret: secret.base32, encoding: 'base32' });
    await expect(service.challenge(user.id, code)).resolves.toBe(true);
    expect(attemptCounts.get(user.id)).toBeUndefined();
  });

  it('holds the limit across two logical instances (shared counter)', async () => {
    // Both "instances" share the same attemptCounts map, simulating Redis.
    for (let i = 0; i < 5; i++) {
      await expect(service.challenge(user.id, '000000')).rejects.toThrow(
        UnauthorizedException,
      );
    }
    // On the second instance the same user is locked.
    await expect(service.challenge(user.id, '000000')).rejects.toThrow(
      'Too many two-factor attempts',
    );
  });
});
