import { typeOrmConnection } from './env-extras.util';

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
