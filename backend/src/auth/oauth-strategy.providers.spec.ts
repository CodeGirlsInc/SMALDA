import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';

import { oauthStrategyProviders } from './oauth-strategy.providers';
import { GithubStrategy } from './strategies/github.strategy';
import { GoogleStrategy } from './strategies/google.strategy';

async function resolve(values: Record<string, string>) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      ...oauthStrategyProviders,
      {
        provide: ConfigService,
        useValue: { get: (key: string) => values[key] },
      },
    ],
  }).compile();
  return {
    google: moduleRef.get(GoogleStrategy),
    github: moduleRef.get(GithubStrategy),
  };
}

describe('oauthStrategyProviders (#1728)', () => {
  it('boots with every OAuth variable unset, registering no strategies', async () => {
    const { google, github } = await resolve({});
    expect(google).toBeNull();
    expect(github).toBeNull();
  });

  it('boots with empty OAuth variables', async () => {
    const { google, github } = await resolve({
      GOOGLE_CLIENT_ID: '',
      GOOGLE_CLIENT_SECRET: '',
      GITHUB_CLIENT_ID: '',
      GITHUB_CLIENT_SECRET: '',
    });
    expect(google).toBeNull();
    expect(github).toBeNull();
  });

  it('registers only the provider that has credentials', async () => {
    const { google, github } = await resolve({
      GOOGLE_CLIENT_ID: 'gid',
      GOOGLE_CLIENT_SECRET: 'gsecret',
    });
    expect(google).toBeInstanceOf(GoogleStrategy);
    expect(github).toBeNull();
  });

  it('registers both providers when both are configured', async () => {
    const { google, github } = await resolve({
      GOOGLE_CLIENT_ID: 'gid',
      GOOGLE_CLIENT_SECRET: 'gsecret',
      GITHUB_CLIENT_ID: 'hid',
      GITHUB_CLIENT_SECRET: 'hsecret',
    });
    expect(google).toBeInstanceOf(GoogleStrategy);
    expect(github).toBeInstanceOf(GithubStrategy);
  });
});
