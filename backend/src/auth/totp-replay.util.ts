/**
 * TOTP replay-prevention backed by Redis (#1745).
 *
 * Each accepted time step is stored per user so the same code cannot be
 * re-used within the 90-second window that speakeasy's `window: 1` allows.
 * The key expires automatically after three TOTP periods (90 s) so it never
 * accumulates stale data.
 */
import {
  Injectable,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

/** How many TOTP periods (30 s each) to hold the last-used step. */
const TOTP_PERIOD = 30;
const KEY_TTL_SECONDS = TOTP_PERIOD * 3; // covers window: 1 (±1 period)
const KEY_PREFIX = 'totp:last_step:';

@Injectable()
export class TotpReplayService implements OnModuleDestroy {
  private client: Redis | null = null;
  private connection: Promise<Redis> | null = null;

  constructor(private readonly configService: ConfigService) {}

  /**
   * Returns true and records `timeStep` if it is strictly greater than the
   * previously accepted step for `userId`.  Returns false (replay detected)
   * when the same or an older step is presented again.
   */
  async tryAccept(userId: string, timeStep: number): Promise<boolean> {
    const client = await this.getClient();
    const key = `${KEY_PREFIX}${userId}`;

    try {
      // Lua script: atomic read-then-conditionally-write.
      const result = await client.eval(
        `
        local current = redis.call('GET', KEYS[1])
        if current and tonumber(current) >= tonumber(ARGV[1]) then
          return 0
        end
        redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
        return 1
        `,
        1,
        key,
        String(timeStep),
        String(KEY_TTL_SECONDS),
      );
      return result === 1;
    } catch {
      throw new ServiceUnavailableException(
        'TOTP replay-prevention store is unavailable',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      await this.client.quit().catch(() => undefined);
      this.client = null;
      this.connection = null;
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
