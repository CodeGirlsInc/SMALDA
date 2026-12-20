import {
  BadRequestException,
  Injectable,
  OnModuleDestroy,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes } from 'crypto';
import * as bcrypt from 'bcrypt';
import * as speakeasy from 'speakeasy';
import Redis from 'ioredis';

import { UsersService } from '../users/users.service';
import { User } from '../users/entities/user.entity';
import { decryptBuffer, encryptBuffer } from '../common/crypto.util';
import { TotpReplayService } from './totp-replay.util';

const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_SECONDS = 60;
const ATTEMPT_KEY_PREFIX = 'totp:attempts:';

@Injectable()
export class TwoFactorService implements OnModuleDestroy {
  private client: Redis | null = null;
  private connection: Promise<Redis> | null = null;

  constructor(
    private readonly usersService: UsersService,
    private readonly configService: ConfigService,
    private readonly totpReplay: TotpReplayService,
  ) {}

  async setup(user: User) {
    const secret = speakeasy.generateSecret({
      length: 20,
      name: `SMALDA (${user.email})`,
      issuer: 'SMALDA',
    });

    // The TOTP secret is encrypted at rest; only the user gets the plain value.
    const encrypted = encryptBuffer(Buffer.from(secret.base32, 'utf8')).toString(
      'base64',
    );
    await this.usersService.update(user.id, {
      twoFactorSecret: encrypted,
      twoFactorEnabled: false,
    });

    return { secret: secret.base32, otpauthUrl: secret.otpauth_url };
  }

  async confirm(userId: string, code: string) {
    const user = await this.getUserWithSecret(userId);
    await this.assertNotRateLimited(userId);

    const accepted = await this.verifyTotp(user, code, userId);
    if (!accepted) {
      await this.recordFailure(userId);
      throw new UnauthorizedException('Invalid two-factor code');
    }

    const backupCodes = Array.from({ length: 8 }, () =>
      randomBytes(4).toString('hex'),
    );
    await this.usersService.update(userId, {
      twoFactorEnabled: true,
      twoFactorBackupCodes: JSON.stringify(backupCodes.map(hashCode)),
    });
    await this.clearFailures(userId);

    // The plain backup codes are shown once and stored only as hashes.
    return { enabled: true, backupCodes };
  }

  async challenge(userId: string, code: string) {
    const user = await this.getUserWithSecret(userId);
    await this.assertNotRateLimited(userId);

    if (
      (await this.verifyTotp(user, code, userId)) ||
      (await this.consumeBackupCode(user, code))
    ) {
      await this.clearFailures(userId);
      return true;
    }

    await this.recordFailure(userId);
    throw new UnauthorizedException('Invalid two-factor code');
  }

  async disable(userId: string, password?: string, code?: string) {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new BadRequestException('Authenticated user is required');
    }

    if (user.passwordHash) {
      if (!password) {
        throw new BadRequestException(
          'Password is required to disable two-factor authentication',
        );
      }

      const passwordMatches = await bcrypt.compare(password, user.passwordHash);
      if (!passwordMatches) {
        throw new UnauthorizedException('Invalid password');
      }
    } else {
      if (!code) {
        throw new BadRequestException(
          'A current two-factor code is required to disable two-factor authentication',
        );
      }

      const userWithSecret = await this.getUserWithSecret(userId);
      await this.assertNotRateLimited(userId);

      if (
        !(await this.verifyTotp(userWithSecret, code, userId)) &&
        !(await this.consumeBackupCode(userWithSecret, code))
      ) {
        await this.recordFailure(userId);
        throw new UnauthorizedException('Invalid two-factor code');
      }

      await this.clearFailures(userId);
    }

    await this.usersService.update(userId, {
      twoFactorEnabled: false,
      twoFactorSecret: null as unknown as undefined,
      twoFactorBackupCodes: null as unknown as undefined,
    });

    return { enabled: false };
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      await this.client.quit().catch(() => undefined);
      this.client = null;
      this.connection = null;
    }
  }

  private async getUserWithSecret(userId: string): Promise<User> {
    const user = await this.usersService.findById(userId);
    if (!user?.twoFactorSecret) {
      throw new BadRequestException('Two-factor authentication is not set up');
    }
    return user;
  }

  /**
   * Verifies a TOTP code and, on success, records the accepted time step in
   * Redis to prevent replay within the same window (#1745).
   */
  private async verifyTotp(
    user: User,
    code: string,
    userId: string,
  ): Promise<boolean> {
    const secret = decryptBuffer(
      Buffer.from(user.twoFactorSecret as string, 'base64'),
    ).toString('utf8');

    const verified = speakeasy.totp.verifyDelta({
      secret,
      encoding: 'base32',
      token: code,
      window: 1,
    });

    if (!verified) return false;

    // Block replay of the exact same time step (#1745).
    const accepted = await this.totpReplay.tryAccept(userId, verified.delta + Math.floor(Date.now() / 30_000));
    return accepted;
  }

  private async consumeBackupCode(user: User, code: string): Promise<boolean> {
    const stored: string[] = JSON.parse(user.twoFactorBackupCodes || '[]');
    const index = stored.indexOf(hashCode(code));
    if (index < 0) return false;

    stored.splice(index, 1);
    await this.usersService.update(user.id, {
      twoFactorBackupCodes: JSON.stringify(stored),
    });
    return true;
  }

  /**
   * Rate-limit check backed by Redis so the counter is shared across all
   * instances and survives restarts (#1745).
   */
  private async assertNotRateLimited(userId: string): Promise<void> {
    const client = await this.getClient();
    const key = `${ATTEMPT_KEY_PREFIX}${userId}`;

    try {
      const count = await client.get(key);
      if (count !== null && Number(count) >= MAX_ATTEMPTS) {
        throw new UnauthorizedException(
          'Too many two-factor attempts. Try again later.',
        );
      }
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      throw new ServiceUnavailableException(
        'Two-factor rate-limit store is unavailable',
      );
    }
  }

  private async recordFailure(userId: string): Promise<void> {
    const client = await this.getClient();
    const key = `${ATTEMPT_KEY_PREFIX}${userId}`;

    try {
      const count = await client.incr(key);
      if (count === 1) {
        // Set TTL only on the first increment so the window resets cleanly.
        await client.expire(key, ATTEMPT_WINDOW_SECONDS);
      }
    } catch {
      throw new ServiceUnavailableException(
        'Two-factor rate-limit store is unavailable',
      );
    }
  }

  private async clearFailures(userId: string): Promise<void> {
    try {
      const client = await this.getClient();
      await client.del(`${ATTEMPT_KEY_PREFIX}${userId}`);
    } catch {
      // Clearing failures is best-effort; a stale key will expire on its own.
    }
  }

  private getClient(): Promise<Redis> {
    if (!this.connection) {
      const client = new Redis({
        host: this.configService.get<string>('REDIS_HOST') || '127.0.0.1',
        port: Number(this.configService.get<string>('REDIS_PORT') || '6379'),
        password:
          this.configService.get<string>('REDIS_PASSWORD') || undefined,
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        enableOfflineQueue: false,
      });

      this.connection = client
        .connect()
        .then(() => {
          this.client = client;
          return client;
        })
        .catch((error) => {
          this.connection = null;
          client.disconnect();
          throw error;
        });
    }

    return this.connection;
  }
}

function hashCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}
