import { readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'dotenv';

import { ConfigValidationSchema } from './config.validation';
import { typeOrmConnection } from './env-extras.util';

const backendRoot = join(__dirname, '..', '..');
const example = parse(readFileSync(join(backendRoot, '.env.example')));
const compose = readFileSync(join(backendRoot, '..', 'docker-compose.yml'), 'utf8');

function composePostgres(key: string): string | undefined {
  const match = compose.match(new RegExp(`${key}:\\s*['"]?([^'"\\s]+)['"]?`));
  return match?.[1];
}

describe('backend/.env.example database settings (#1725)', () => {
  it('matches the docker-compose postgres service', () => {
    expect(example.DATABASE_USER).toBe(composePostgres('POSTGRES_USER'));
    expect(example.DATABASE_PASSWORD).toBe(composePostgres('POSTGRES_PASSWORD'));
    expect(example.DATABASE_NAME).toBe(composePostgres('POSTGRES_DB'));
    expect(compose).toContain(`'${example.DATABASE_PORT}:5432'`);
    expect(example.DATABASE_HOST).toBe('localhost');
  });

  it('is accepted by the validation schema for every database key', () => {
    const { error } = ConfigValidationSchema.validate(
      { ...example, ENCRYPTION_SECRET: 'e'.repeat(32) },
      { abortEarly: false, allowUnknown: true },
    );
    const dbErrors = (error?.details ?? []).filter((d) =>
      String(d.path[0]).startsWith('DATABASE_'),
    );
    expect(dbErrors).toEqual([]);
  });

  it('produces connection options with no url from a fresh copy', () => {
    const options = typeOrmConnection((key) => example[key]);
    expect(options).not.toHaveProperty('url');
    expect(options).toEqual({
      host: 'localhost',
      port: 5432,
      username: 'postgres',
      password: 'password',
      database: 'smalda',
    });
  });
});
