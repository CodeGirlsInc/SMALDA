/** #1566: build TypeORM connection options from the validated DATABASE_* variables. */
export function typeOrmConnection(get: (key: string) => string | undefined) {
  const url = get('DATABASE_URL');
  if (url) return { url };
  return {
    host: get('DATABASE_HOST') ?? 'localhost',
    port: Number(get('DATABASE_PORT') ?? 5432),
    username: get('DATABASE_USER'),
    password: get('DATABASE_PASSWORD'),
    database: get('DATABASE_NAME'),
  };
}

/** Defaults shared with config.validation.ts so both sides agree on them. */
export const THROTTLE_DEFAULT_TTL_SECONDS = 60;
export const THROTTLE_DEFAULT_LIMIT = 10;

/**
 * #1726: @nestjs/throttler v6 shape. `ttlSeconds` is the THROTTLE_TTL env value
 * in seconds; the throttler itself wants milliseconds, so it is converted here
 * exactly once and never guessed from the magnitude of the number.
 */
export function throttlerOptions(
  ttlSeconds?: string | number,
  limit?: string | number,
) {
  const seconds = Number(ttlSeconds ?? THROTTLE_DEFAULT_TTL_SECONDS);
  return {
    throttlers: [
      {
        name: 'default',
        ttl: seconds * 1000,
        limit: Number(limit ?? THROTTLE_DEFAULT_LIMIT),
      },
    ],
  };
}

/** #1568: accept winston levels and map the Nest-only 'log' to 'info'. */
export const WINSTON_LEVELS = ['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'] as const;

export function winstonLevel(level?: string, env = process.env.NODE_ENV): string {
  const value = level === 'log' ? 'info' : level;
  if (value && (WINSTON_LEVELS as readonly string[]).includes(value)) return value;
  return env === 'production' ? 'warn' : 'debug';
}
