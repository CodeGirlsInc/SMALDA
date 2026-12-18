import { ConfigValidationSchema } from './config.validation';

/**
 * Returns a fully valid environment object with sensible defaults.
 * Tests selectively remove or corrupt keys.
 */
function validEnv(): Record<string, string> {
  return {
    NODE_ENV: 'development',
    APP_PORT: '3001',
    APP_URL: 'http://localhost:3001',
    FRONTEND_URL: 'http://localhost:3000',
    DATABASE_HOST: 'localhost',
    DATABASE_PORT: '5432',
    DATABASE_USER: 'postgres',
    DATABASE_PASSWORD: 'secret',
    DATABASE_NAME: 'testdb',
    REDIS_HOST: 'localhost',
    REDIS_PORT: '6379',
    STELLAR_NETWORK: 'Test SDF Network ; September 2015',
    STELLAR_SECRET_KEY: 'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    STELLAR_HORIZON_URL: 'https://horizon-testnet.stellar.org',
    JWT_SECRET: 'a'.repeat(32),
    JWT_EXPIRATION: '15m',
    JWT_REFRESH_SECRET: 'b'.repeat(32),
    JWT_REFRESH_EXPIRATION: '7d',
    GOOGLE_CLIENT_ID: 'google-id',
    GOOGLE_CLIENT_SECRET: 'google-secret',
    GOOGLE_CALLBACK_URL: 'http://localhost:3001/api/v1/auth/google/callback',
    GITHUB_CLIENT_ID: 'github-id',
    GITHUB_CLIENT_SECRET: 'github-secret',
    GITHUB_CALLBACK_URL: 'http://localhost:3001/api/v1/auth/github/callback',
    MAIL_HOST: 'smtp.example.com',
    MAIL_PORT: '587',
    MAIL_USER: 'user@example.com',
    MAIL_PASSWORD: 'mailpass',
    MAIL_FROM: 'no-reply@example.com',
    ENCRYPTION_SECRET: 'e'.repeat(32),
  };
}

function validate(env: Record<string, string>) {
  return ConfigValidationSchema.validate(env, { abortEarly: false });
}

describe('ConfigValidationSchema', () => {
  describe('valid configuration', () => {
    it('should pass validation with all required keys present', () => {
      const { error } = validate(validEnv());
      expect(error).toBeUndefined();
    });

    it('should default DATE_ORDER to DMY', () => {
      const { value, error } = validate(validEnv());
      expect(error).toBeUndefined();
      expect(value.DATE_ORDER).toBe('DMY');
    });
  });

  describe('DATABASE_URL override (#1725)', () => {
    it('accepts a postgres URL', () => {
      const env = validEnv();
      env.DATABASE_URL = 'postgresql://u:p@localhost:5432/smalda';
      expect(validate(env).error?.message ?? '').not.toContain('DATABASE_URL');
    });

    it('accepts an empty DATABASE_URL', () => {
      const env = validEnv();
      env.DATABASE_URL = '';
      expect(validate(env).error?.message ?? '').not.toContain('DATABASE_URL');
    });

    it('rejects a non-postgres scheme', () => {
      const env = validEnv();
      env.DATABASE_URL = 'mysql://u:p@localhost:3306/smalda';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('DATABASE_URL');
    });

    it('still requires the discrete values when DATABASE_URL is set', () => {
      const env = validEnv();
      env.DATABASE_URL = 'postgresql://u:p@localhost:5432/smalda';
      delete env.DATABASE_HOST;
      const { error } = validate(env);
      expect(error!.message).toContain('DATABASE_HOST');
    });
  });

  describe('optional OAuth (#1728)', () => {
    const oauthKeys = [
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
    ];

    function withoutOAuth(): Record<string, string> {
      const env = validEnv();
      for (const key of oauthKeys) delete env[key];
      return env;
    }

    it('passes with every OAuth variable unset', () => {
      expect(validate(withoutOAuth()).error).toBeUndefined();
    });

    it('passes with every OAuth variable empty', () => {
      const env = withoutOAuth();
      for (const key of oauthKeys) env[key] = '';
      expect(validate(env).error).toBeUndefined();
    });

    it('passes in production with OAuth unset and no flag', () => {
      const env = withoutOAuth();
      env.NODE_ENV = 'production';
      env.STELLAR_NETWORK = 'Public Global Stellar Network ; September 2015';
      expect(validate(env).error).toBeUndefined();
    });

    it('allows one provider to be configured and the other left off', () => {
      const env = withoutOAuth();
      env.GOOGLE_CLIENT_ID = 'google-id';
      env.GOOGLE_CLIENT_SECRET = 'google-secret';
      expect(validate(env).error).toBeUndefined();
    });

    it.each([
      ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
      ['GOOGLE_CLIENT_SECRET', 'GOOGLE_CLIENT_ID'],
      ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
      ['GITHUB_CLIENT_SECRET', 'GITHUB_CLIENT_ID'],
    ])('rejects %s set without %s', (present, absent) => {
      const env = withoutOAuth();
      env[present] = 'value';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain(present);
      expect(error!.message).toContain(absent);
      expect(error!.message).toContain('must be set together');
    });

    it('defaults REQUIRE_OAUTH to false', () => {
      const { value } = validate(withoutOAuth());
      expect(value.REQUIRE_OAUTH).toBe(false);
    });

    it.each(oauthKeys)(
      'rejects a missing %s when REQUIRE_OAUTH=true',
      (missing) => {
        const env = validEnv();
        env.REQUIRE_OAUTH = 'true';
        delete env[missing];
        const { error } = validate(env);
        expect(error).toBeDefined();
        expect(error!.message).toContain(missing);
      },
    );

    it('rejects empty credentials when REQUIRE_OAUTH=true', () => {
      const env = withoutOAuth();
      env.REQUIRE_OAUTH = 'true';
      for (const key of oauthKeys) env[key] = '';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('GOOGLE_CLIENT_ID');
    });

    it('accepts REQUIRE_OAUTH=true when every credential is set', () => {
      const env = validEnv();
      env.REQUIRE_OAUTH = 'true';
      expect(validate(env).error).toBeUndefined();
    });

    it('rejects a placeholder OAuth value in production', () => {
      const env = validEnv();
      env.NODE_ENV = 'production';
      env.STELLAR_NETWORK = 'Public Global Stellar Network ; September 2015';
      env.GOOGLE_CLIENT_ID = 'your-google-client-id';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('Placeholder value detected');
    });
  });

  describe('missing required keys', () => {
    it('should reject when STELLAR_SECRET_KEY is missing', () => {
      const env = validEnv();
      delete env.STELLAR_SECRET_KEY;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('STELLAR_SECRET_KEY');
    });

    it('rejects invalid STELLAR_SECRET_KEY seed format (placeholder from .env.example)', () => {
      const env = validEnv();
      env.STELLAR_SECRET_KEY = 'your-stellar-secret-key';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toMatch(/STELLAR_SECRET_KEY|base32|seed/i);
    });

    it('rejects short STELLAR_SECRET_KEY values', () => {
      const env = validEnv();
      env.STELLAR_SECRET_KEY = 'SAEXAMPLEKEY';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('STELLAR_SECRET_KEY');
    });

    it('accepts OVERLAP_PROXIMITY_KM default and rejects negative values', () => {
      const env = validEnv();
      const { error: ok } = validate(env);
      expect(ok).toBeUndefined();
      env.OVERLAP_PROXIMITY_KM = '-1';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toMatch(/OVERLAP_PROXIMITY_KM/);
    });


    it('should reject when DATABASE_HOST is missing', () => {
      const env = validEnv();
      delete env.DATABASE_HOST;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('DATABASE_HOST');
    });

    it('should reject when DATABASE_USER is missing', () => {
      const env = validEnv();
      delete env.DATABASE_USER;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('DATABASE_USER');
    });

    it('should reject when DATABASE_PASSWORD is missing', () => {
      const env = validEnv();
      delete env.DATABASE_PASSWORD;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('DATABASE_PASSWORD');
    });

    it('should reject when DATABASE_NAME is missing', () => {
      const env = validEnv();
      delete env.DATABASE_NAME;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('DATABASE_NAME');
    });

    it('should reject when APP_URL is missing', () => {
      const env = validEnv();
      delete env.APP_URL;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('APP_URL');
    });

    it('should reject when FRONTEND_URL is missing', () => {
      const env = validEnv();
      delete env.FRONTEND_URL;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('FRONTEND_URL');
    });

    it('should reject when JWT_SECRET is missing', () => {
      const env = validEnv();
      delete env.JWT_SECRET;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('JWT_SECRET');
    });

    it('should reject when JWT_REFRESH_SECRET is missing', () => {
      const env = validEnv();
      delete env.JWT_REFRESH_SECRET;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('JWT_REFRESH_SECRET');
    });

    it('should reject when STELLAR_HORIZON_URL is missing', () => {
      const env = validEnv();
      delete env.STELLAR_HORIZON_URL;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('STELLAR_HORIZON_URL');
    });

    it('should reject when MAIL_HOST is missing', () => {
      const env = validEnv();
      delete env.MAIL_HOST;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('MAIL_HOST');
    });

    it('should reject when MAIL_USER is missing', () => {
      const env = validEnv();
      delete env.MAIL_USER;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('MAIL_USER');
    });

    it('should reject when MAIL_PASSWORD is missing', () => {
      const env = validEnv();
      delete env.MAIL_PASSWORD;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('MAIL_PASSWORD');
    });

    it('should reject when MAIL_FROM is missing', () => {
      const env = validEnv();
      delete env.MAIL_FROM;
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('MAIL_FROM');
    });
  });

  describe('out-of-range and malformed values', () => {
    it('should reject a negative DATABASE_PORT', () => {
      const env = validEnv();
      env.DATABASE_PORT = '-1';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('DATABASE_PORT');
    });

    it('should reject a non-numeric DATABASE_PORT', () => {
      const env = validEnv();
      env.DATABASE_PORT = 'not-a-number';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('DATABASE_PORT');
    });

    it('should reject a negative APP_PORT', () => {
      const env = validEnv();
      env.APP_PORT = '-500';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('APP_PORT');
    });

    it('should reject a negative REDIS_PORT', () => {
      const env = validEnv();
      env.REDIS_PORT = '-100';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('REDIS_PORT');
    });

    it('should reject a negative THROTTLE_TTL', () => {
      const env = validEnv();
      env.THROTTLE_TTL = '-10';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('THROTTLE_TTL');
    });

    it('should reject a negative THROTTLE_LIMIT', () => {
      const env = validEnv();
      env.THROTTLE_LIMIT = '-5';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('THROTTLE_LIMIT');
    });

    it('should reject an invalid APP_URL (not a URI)', () => {
      const env = validEnv();
      env.APP_URL = 'not-a-url';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('APP_URL');
    });

    it('should reject an invalid FRONTEND_URL (not a URI)', () => {
      const env = validEnv();
      env.FRONTEND_URL = 'not-a-url';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('FRONTEND_URL');
    });

    it('should reject an invalid MAIL_FROM (not an email)', () => {
      const env = validEnv();
      env.MAIL_FROM = 'not-an-email';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('MAIL_FROM');
    });

    it('should reject an invalid STELLAR_HORIZON_URL (not a URI)', () => {
      const env = validEnv();
      env.STELLAR_HORIZON_URL = 'not-a-url';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('STELLAR_HORIZON_URL');
    });

    it('should reject a JWT_SECRET shorter than 32 characters', () => {
      const env = validEnv();
      env.JWT_SECRET = 'short';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('JWT_SECRET');
    });

    it('should reject a JWT_REFRESH_SECRET shorter than 32 characters', () => {
      const env = validEnv();
      env.JWT_REFRESH_SECRET = 'short';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('JWT_REFRESH_SECRET');
    });

    it('should reject an invalid NODE_ENV value', () => {
      const env = validEnv();
      env.NODE_ENV = 'invalid';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('NODE_ENV');
    });

    it('should reject an invalid DATE_ORDER value', () => {
      const env = validEnv();
      env.DATE_ORDER = 'YMD';
      const { error } = validate(env);
      expect(error).toBeDefined();
      expect(error!.message).toContain('DATE_ORDER');
    });

    it('should reject placeholder values in production', () => {
      const env = validEnv();
      env.NODE_ENV = 'production';
      env.JWT_SECRET = 'your-super-secret-jwt-key-change-this-in-production';
      const { error } = validate(env);
      expect(error).toBeDefined();
      // The error details should reference JWT_SECRET and mention placeholders
      const jwtDetail = error!.details.find((d) => d.path?.includes('JWT_SECRET'));
      expect(jwtDetail).toBeDefined();
      expect(jwtDetail!.message).toContain('Placeholder value detected');
    });
  });
});
