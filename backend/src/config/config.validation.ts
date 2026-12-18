import * as Joi from 'joi';

import {
  THROTTLE_DEFAULT_LIMIT,
  THROTTLE_DEFAULT_TTL_SECONDS,
} from './env-extras.util';

const originList = Joi.string()
  .pattern(/^https?:\/\/[^,\s]+(?:\s*,\s*https?:\/\/[^,\s]+)*$/)
  .required();

/**
 * Custom validation to ensure placeholder values are not used in production
 */
const notPlaceholder = Joi.string()
  .invalid(
    'your-super-secret-jwt-key-change-this-in-production',
    'your-super-secret-refresh-key-change-this-in-production',
    'your-google-client-id',
    'your-google-client-secret',
    'your-github-client-id',
    'your-github-client-secret',
    'your-email@gmail.com',
    'your-app-password',
    'your-stellar-secret-key',
  )
  .messages({
    'any.invalid':
      'Placeholder value detected - please set a real production value for this environment variable',
  });

/**
 * An OAuth client id or secret. Optional and may be empty, unless REQUIRE_OAUTH
 * is true, in which case it must be a non-empty value. In production a value
 * that is still a placeholder from .env.example is always rejected.
 */
function oauthCredential() {
  return Joi.string()
    .allow('')
    .optional()
    .when('REQUIRE_OAUTH', {
      is: true,
      then: Joi.string().invalid('').required(),
    })
    .when('NODE_ENV', {
      is: 'production',
      then: notPlaceholder,
    });
}

const OAUTH_PROVIDERS = [
  { label: 'GOOGLE', id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET' },
  { label: 'GITHUB', id: 'GITHUB_CLIENT_ID', secret: 'GITHUB_CLIENT_SECRET' },
];

/**
 * Joi schema that validates all required environment variables at startup.
 * The app will refuse to start with a clear error if anything is wrong.
 */
export const ConfigValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'staging', 'production', 'test')
    .default('development'),

  // ── Server ─────────────────────────────────────────────────────────────────
  APP_PORT: Joi.number().positive().default(3001),
  APP_URL: Joi.string().uri().required(),
  FRONTEND_URL: originList,
  // Shared bearer token required to read /metrics. If unset, metrics are
  // disabled (the guard denies every request).
  METRICS_TOKEN: Joi.string().allow('').optional(),

  // ── Database ───────────────────────────────────────────────────────────────
  // TypeORM is built from the discrete DATABASE_* values below. DATABASE_URL is
  // an optional override (it wins when set) and is validated here too, so the
  // validation schema and the connection code read the same variables.
  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .allow('')
    .optional(),
  DATABASE_HOST: Joi.string().required(),
  DATABASE_PORT: Joi.number().positive().default(5432),
  DATABASE_USER: Joi.string().required(),
  DATABASE_PASSWORD: Joi.string().required(),
  DATABASE_NAME: Joi.string().required(),

  // ── Redis ──────────────────────────────────────────────────────────────────
  REDIS_HOST: Joi.string().default('localhost'),
  REDIS_PORT: Joi.number().positive().default(6379),
  REDIS_PASSWORD: Joi.string().allow('').optional(),
  QUEUE_WORKER_ENABLED: Joi.boolean().default(true),

  // ── Stellar ────────────────────────────────────────────────────────────────
  // Defaults to testnet in development; must be explicitly set to "public"
  // in production — any other value in production is rejected.
  STELLAR_NETWORK: Joi.string()
    .valid(
      'Test SDF Network ; September 2015',
      'Public Global Stellar Network ; September 2015',
    )
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.string()
        .valid('Public Global Stellar Network ; September 2015')
        .required()
        .messages({
          'any.only':
            'STELLAR_NETWORK must be explicitly set to "Public Global Stellar Network ; September 2015" in production.',
          'any.required':
            'STELLAR_NETWORK is required in production and must be "Public Global Stellar Network ; September 2015".',
        }),
      otherwise: Joi.string().default('Test SDF Network ; September 2015'),
    }),

  STELLAR_SECRET_KEY: Joi.string()
    .pattern(/^S[A-Z2-7]{55}$/)
    .required()
    .messages({
      'string.pattern.base':
        'STELLAR_SECRET_KEY must be a valid Stellar secret seed (S + 55 base32 characters A–Z/2–7). Replace the .env.example placeholder with a key from `stellar keys generate`.',
      'string.empty':
        'STELLAR_SECRET_KEY is empty. Set it to a Stellar secret seed, for example one from `stellar keys generate`.',
      'any.required': 'STELLAR_SECRET_KEY is required',
    }),
  STELLAR_HORIZON_URL: Joi.string().uri().required(),

  // Maximum stroops per Stellar transaction. The effective fee is the lower
  // of Horizon's fetchBaseFee() and this cap.
  STELLAR_MAX_FEE: Joi.number().positive().default(10000),
  STELLAR_MAX_RETRIES: Joi.number().integer().positive().default(3),

  // Optional Rust stellar-doc-verifier. When unset the backend keeps using
  // its stellar-sdk anchoring path.
  VERIFIER_URL: Joi.string().uri().allow('').optional(),
  STELLAR_VERIFIER_URL: Joi.string().uri().allow('').optional(),
  VERIFIER_TIMEOUT_MS: Joi.number().positive().default(10000),
  VERIFIER_MAX_RETRIES: Joi.number().integer().positive().default(3),

  // ── Auth ───────────────────────────────────────────────────────────────────
  JWT_SECRET: Joi.string()
    .when('NODE_ENV', {
      is: 'production',
      then: notPlaceholder.min(32).required(),
      otherwise: Joi.string().min(32).required(),
    })
    .messages({
      'string.min': 'JWT_SECRET must be at least 32 characters.',
      'any.required': 'JWT_SECRET is required.',
    }),
  JWT_EXPIRATION: Joi.string().default('15m'),
  JWT_REFRESH_SECRET: Joi.string().when('NODE_ENV', {
    is: 'production',
    then: notPlaceholder.min(32).required(),
    otherwise: Joi.string().min(32).required(),
  }),
  JWT_REFRESH_EXPIRATION: Joi.string().default('7d'),
  AUTH_COOKIE_DOMAIN: Joi.string().allow('').optional(),

  // ── OAuth ──────────────────────────────────────────────────────────────────
  // OAuth sign-in is optional. A provider is enabled only when BOTH its client
  // id and client secret are set; otherwise its strategy is not registered and
  // its routes answer 404. Set REQUIRE_OAUTH=true (for example in production) to
  // make the app refuse to start unless every provider is fully configured.
  REQUIRE_OAUTH: Joi.boolean().default(false),

  GOOGLE_CLIENT_ID: oauthCredential(),
  GOOGLE_CLIENT_SECRET: oauthCredential(),
  GOOGLE_CALLBACK_URL: Joi.string().uri().allow('').optional(),

  GITHUB_CLIENT_ID: oauthCredential(),
  GITHUB_CLIENT_SECRET: oauthCredential(),
  GITHUB_CALLBACK_URL: Joi.string().uri().allow('').optional(),

  // ── Mail ───────────────────────────────────────────────────────────────────
  MAIL_HOST: Joi.string().required(),
  MAIL_PORT: Joi.number().positive().default(587),
  MAIL_USER: Joi.string().when('NODE_ENV', {
    is: 'production',
    then: notPlaceholder.required(),
    otherwise: Joi.string().required(),
  }),
  MAIL_PASSWORD: Joi.string().when('NODE_ENV', {
    is: 'production',
    then: notPlaceholder.required(),
    otherwise: Joi.string().required(),
  }),
  MAIL_FROM: Joi.string().email().required(),

  // Keep SMTP config in sync for compatibility
  SMTP_HOST: Joi.string().default(Joi.ref('MAIL_HOST')),
  SMTP_PORT: Joi.number().default(Joi.ref('MAIL_PORT')),
  SMTP_USER: Joi.string().default(Joi.ref('MAIL_USER')),
  SMTP_PASS: Joi.string().default(Joi.ref('MAIL_PASSWORD')),
  SMTP_FROM: Joi.string().default(Joi.ref('MAIL_FROM')),

  // ── Rate Limiting ─────────────────────────────────────────────────────────
  // THROTTLE_TTL is the window length in SECONDS (converted to milliseconds
  // for @nestjs/throttler). THROTTLE_LIMIT is the max requests per window.
  THROTTLE_TTL: Joi.number().positive().default(THROTTLE_DEFAULT_TTL_SECONDS),
  THROTTLE_LIMIT: Joi.number().positive().default(THROTTLE_DEFAULT_LIMIT),

  // ── File Upload ────────────────────────────────────────────────────────────
  UPLOAD_DIR: Joi.string().default('./uploads'),

  // -- Encryption secret ----------
  ENCRYPTION_SECRET: Joi.string().min(32).required().messages({
    'string.min': 'ENCRYPTION_SECRET must be at least 32 characters.',
    'any.required': 'ENCRYPTION_SECRET is required.',
  }),

  // ── Logging ────────────────────────────────────────────────────────────────
  // Defaults to "debug" in development and "warn" in production.
  LOG_LEVEL: Joi.string()
    .valid('error', 'warn', 'log', 'debug', 'verbose')
    .when('NODE_ENV', {
      is: 'production',
      then: Joi.string().default('warn'),
      otherwise: Joi.string().default('debug'),
    }),

  // Number of trusted reverse-proxy hops, or a CIDR/subnet string. X-Forwarded-For
  // is only honoured by Express when this is configured; it defaults to false so
  // a forged header from an untrusted peer is ignored.
  TRUST_PROXY: Joi.alternatives()
    .try(Joi.boolean(), Joi.number().integer().min(0), Joi.string())
    .default(false),

  // Access-log retention window (days) used by the nightly purge job.
  ACCESS_LOG_RETENTION_DAYS: Joi.number().integer().positive().default(90),

  // ── Per-user upload quota ─────────────────────────────────────────────────
  USER_DOCUMENT_QUOTA: Joi.number().default(20),
  // Max claim proximity (km) for overlap risk; must be non-negative.
  OVERLAP_PROXIMITY_KM: Joi.number().min(0).default(0.1),

  // ── Date parsing ──────────────────────────────────────────────────────────
  DATE_ORDER: Joi.string().valid('DMY', 'MDY').default('DMY'),
}).custom((value, helpers) => {
  // A client id without its secret (or the reverse) is a half-configured
  // provider: fail loudly instead of silently leaving it disabled.
  for (const { id, secret } of OAUTH_PROVIDERS) {
    const hasId = Boolean(String(value[id] ?? '').trim());
    const hasSecret = Boolean(String(value[secret] ?? '').trim());
    if (hasId !== hasSecret) {
      return helpers.message({
        custom: `${id} and ${secret} must be set together (or both left empty to disable that provider)`,
      });
    }
  }
  return value;
});

const REDACTED = '[REDACTED]';
const SECRET_CONFIG_KEYS = new Set([
  'STELLAR_SECRET_KEY',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'DATABASE_URL',
  'DATABASE_PASSWORD',
  'REDIS_PASSWORD',
  'MAIL_PASSWORD',
  'SMTP_PASS',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_SECRET',
  'ENCRYPTION_SECRET',
  'METRICS_TOKEN',
]);

/**
 * Returns a safe copy of a validated config object with all sensitive keys
 * replaced by '[REDACTED]'. Use this whenever the config must be serialized
 * (e.g. for debug logging or error messages) so secrets never appear in logs.
 */
export function safeSerializeConfig(config: Record<string, unknown>): string {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    safe[key] = SECRET_CONFIG_KEYS.has(key) ? REDACTED : value;
  }
  return JSON.stringify(safe);
}