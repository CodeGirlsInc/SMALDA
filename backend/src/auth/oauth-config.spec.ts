import {
  isOAuthProviderEnabled,
  oauthDisabledMessage,
} from './oauth-config';

const getter = (values: Record<string, string | undefined>) => (key: string) =>
  values[key];

describe('isOAuthProviderEnabled (#1728)', () => {
  it('is enabled when both the client id and secret are set', () => {
    const get = getter({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's' });
    expect(isOAuthProviderEnabled(get, 'google')).toBe(true);
  });

  it('is disabled when nothing is set', () => {
    expect(isOAuthProviderEnabled(getter({}), 'github')).toBe(false);
  });

  it.each([
    ['empty strings', { GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '' }],
    ['blank strings', { GITHUB_CLIENT_ID: '  ', GITHUB_CLIENT_SECRET: ' ' }],
    ['only the id', { GITHUB_CLIENT_ID: 'id' }],
    ['only the secret', { GITHUB_CLIENT_SECRET: 's' }],
  ])('is disabled with %s', (_name, values) => {
    expect(isOAuthProviderEnabled(getter(values), 'github')).toBe(false);
  });

  it('judges each provider on its own credentials', () => {
    const get = getter({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's' });
    expect(isOAuthProviderEnabled(get, 'google')).toBe(true);
    expect(isOAuthProviderEnabled(get, 'github')).toBe(false);
  });

  it('explains which variables enable a disabled provider', () => {
    expect(oauthDisabledMessage('google')).toContain('Google');
    expect(oauthDisabledMessage('google')).toContain('GOOGLE_CLIENT_ID');
    expect(oauthDisabledMessage('github')).toContain('GITHUB_CLIENT_SECRET');
  });
});
