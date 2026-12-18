/**
 * E2E: OAuth sign-in is optional (#1728).
 *
 * Mirrors the real AuthController's OAuth routes (same guard, same paths) in a
 * small test module with the real oauthStrategyProviders, so it needs no
 * Postgres or Redis.
 */
import {
  Controller,
  Get,
  Global,
  INestApplication,
  Module,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';

import { OAuthProviderGuard } from '../src/auth/guards/oauth-provider.guard';
import { oauthStrategyProviders } from '../src/auth/oauth-strategy.providers';

@Controller('auth')
class OAuthRoutesController {
  @Get('login-check')
  loginCheck() {
    return { ok: true };
  }

  @Get('google')
  @UseGuards(OAuthProviderGuard('google'))
  googleAuth() {
    return undefined;
  }

  @Get('google/callback')
  @UseGuards(OAuthProviderGuard('google'))
  googleCallback() {
    return { ok: true };
  }

  @Get('github')
  @UseGuards(OAuthProviderGuard('github'))
  githubAuth() {
    return undefined;
  }

  @Get('github/callback')
  @UseGuards(OAuthProviderGuard('github'))
  githubCallback() {
    return { ok: true };
  }
}

async function bootApp(env: Record<string, string>): Promise<INestApplication> {
  @Global()
  @Module({
    providers: [
      { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
    ],
    exports: [ConfigService],
  })
  class FakeConfigModule {}

  const moduleRef = await Test.createTestingModule({
    imports: [FakeConfigModule, PassportModule.register({ defaultStrategy: 'jwt' })],
    controllers: [OAuthRoutesController],
    providers: [...oauthStrategyProviders],
  }).compile();

  const app = moduleRef.createNestApplication();
  await app.init();
  return app;
}

describe('Optional OAuth (e2e)', () => {
  describe('with every OAuth variable unset', () => {
    let app: INestApplication;
    beforeAll(async () => {
      app = await bootApp({});
    });
    afterAll(async () => {
      await app.close();
    });

    it('boots and still serves the non-OAuth routes', async () => {
      await request(app.getHttpServer()).get('/auth/login-check').expect(200);
    });

    it.each(['/auth/google', '/auth/google/callback'])(
      '%s answers 404 with a clear message',
      async (path) => {
        const res = await request(app.getHttpServer()).get(path).expect(404);
        expect(res.body.message).toMatch(/Google sign-in is not enabled/);
        expect(res.body.message).toMatch(/GOOGLE_CLIENT_ID/);
      },
    );

    it.each(['/auth/github', '/auth/github/callback'])(
      '%s answers 404 with a clear message',
      async (path) => {
        const res = await request(app.getHttpServer()).get(path).expect(404);
        expect(res.body.message).toMatch(/GitHub sign-in is not enabled/);
        expect(res.body.message).toMatch(/GITHUB_CLIENT_ID/);
      },
    );
  });

  describe('with only Google configured', () => {
    let app: INestApplication;
    beforeAll(async () => {
      app = await bootApp({
        GOOGLE_CLIENT_ID: 'test-google-id',
        GOOGLE_CLIENT_SECRET: 'test-google-secret',
        GOOGLE_CALLBACK_URL: 'http://localhost:3001/api/v1/auth/google/callback',
      });
    });
    afterAll(async () => {
      await app.close();
    });

    it('/auth/google redirects to Google', async () => {
      const res = await request(app.getHttpServer()).get('/auth/google').expect(302);
      expect(res.headers.location).toContain('accounts.google.com');
      expect(res.headers.location).toContain('client_id=test-google-id');
    });

    it('/auth/github is still a 404', async () => {
      await request(app.getHttpServer()).get('/auth/github').expect(404);
    });
  });
});
