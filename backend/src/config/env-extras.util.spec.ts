import { throttlerOptions, typeOrmConnection } from './env-extras.util';

function getter(values: Record<string, string | undefined>) {
  return (key: string) => values[key];
}

describe('typeOrmConnection', () => {
  const discrete = {
    DATABASE_HOST: 'db.internal',
    DATABASE_PORT: '5433',
    DATABASE_USER: 'smalda_user',
    DATABASE_PASSWORD: 's3cret',
    DATABASE_NAME: 'smalda_db',
  };

  it('builds options from the validated host/port/user/password/name values', () => {
    expect(typeOrmConnection(getter(discrete))).toEqual({
      host: 'db.internal',
      port: 5433,
      username: 'smalda_user',
      password: 's3cret',
      database: 'smalda_db',
    });
  });

  it('never returns a url key when DATABASE_URL is unset', () => {
    expect(typeOrmConnection(getter(discrete))).not.toHaveProperty('url');
  });

  it('treats an empty DATABASE_URL as unset', () => {
    const options = typeOrmConnection(getter({ ...discrete, DATABASE_URL: '' }));
    expect(options).not.toHaveProperty('url');
    expect(options).toHaveProperty('host', 'db.internal');
  });

  it('lets DATABASE_URL override the discrete values when set', () => {
    const url = 'postgresql://u:p@override-host:5432/other';
    expect(
      typeOrmConnection(getter({ ...discrete, DATABASE_URL: url })),
    ).toEqual({ url });
  });

  it('falls back to localhost:5432 when host and port are absent', () => {
    expect(typeOrmConnection(getter({}))).toMatchObject({
      host: 'localhost',
      port: 5432,
    });
  });
});

describe('throttlerOptions (#1726)', () => {
  it('returns the @nestjs/throttler v6 { throttlers: [...] } shape', () => {
    const options = throttlerOptions(60, 10);
    expect(Object.keys(options)).toEqual(['throttlers']);
    expect(options.throttlers).toEqual([
      { name: 'default', ttl: 60000, limit: 10 },
    ]);
  });

  it('treats THROTTLE_TTL as seconds and converts to milliseconds', () => {
    expect(throttlerOptions(60, 10).throttlers[0].ttl).toBe(60_000);
    expect(throttlerOptions('90', 5).throttlers[0].ttl).toBe(90_000);
  });

  it('does not read a small TTL as milliseconds', () => {
    expect(throttlerOptions(1, 5).throttlers[0].ttl).toBe(1000);
  });

  it('does not guess seconds vs milliseconds from the size of the number', () => {
    // A value of 60000 is 60000 seconds now; there is no "looks like ms" branch.
    expect(throttlerOptions(60000, 5).throttlers[0].ttl).toBe(60_000_000);
  });

  it('falls back to the documented defaults of 60 seconds and 10 requests', () => {
    expect(throttlerOptions().throttlers).toEqual([
      { name: 'default', ttl: 60_000, limit: 10 },
    ]);
  });

  it('coerces string env values for the limit', () => {
    expect(throttlerOptions(60, '25').throttlers[0].limit).toBe(25);
  });
});
