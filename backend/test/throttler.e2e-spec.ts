/**
 * E2E: the global ThrottlerGuard built from THROTTLE_TTL / THROTTLE_LIMIT (#1726).
 *
 * Uses the same throttlerOptions() factory as AppModule but a small test module,
 * so it needs no Postgres or Redis. ConfigService is faked because ConfigService
 * prefers process.env over loaded config and the e2e setup file raises
 * THROTTLE_LIMIT for the database-backed suite.
 */
import { Controller, Get, Global, INestApplication, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as request from 'supertest';

import { throttlerOptions } from '../src/config/env-extras.util';

const LIMIT = 3;
const TTL_SECONDS = 60;

@Controller('ping')
class PingController {
  @Get()
  ping() {
    return { ok: true };
  }
}

@Global()
@Module({
  providers: [
    {
      provide: ConfigService,
      useValue: {
        get: (key: string) =>
          ({ THROTTLE_TTL: TTL_SECONDS, THROTTLE_LIMIT: LIMIT })[key],
      },
    },
  ],
  exports: [ConfigService],
})
class FakeConfigModule {}

describe('Throttler (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        FakeConfigModule,
        ThrottlerModule.forRootAsync({
          inject: [ConfigService],
          useFactory: (config: ConfigService) =>
            throttlerOptions(
              config.get<number>('THROTTLE_TTL'),
              config.get<number>('THROTTLE_LIMIT'),
            ),
        }),
      ],
      controllers: [PingController],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('allows `limit` requests, then answers request limit + 1 with 429', async () => {
    for (let i = 1; i <= LIMIT; i++) {
      await request(app.getHttpServer()).get('/ping').expect(200);
    }
    await request(app.getHttpServer()).get('/ping').expect(429);
  });

  it('keeps blocking for a window measured in seconds, not milliseconds', async () => {
    const res = await request(app.getHttpServer()).get('/ping').expect(429);
    const retryAfter = Number(res.headers['retry-after']);
    // THROTTLE_TTL=60 means about 60 seconds left in the window. A 60 ms window
    // would have expired (and let this request through) long before now.
    expect(retryAfter).toBeGreaterThan(TTL_SECONDS - 10);
    expect(retryAfter).toBeLessThanOrEqual(TTL_SECONDS);
  });
});
