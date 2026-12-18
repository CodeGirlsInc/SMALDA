export type OAuthProvider = 'google' | 'github';

const CREDENTIAL_KEYS: Record<OAuthProvider, [string, string]> = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
};

const LABELS: Record<OAuthProvider, string> = {
  google: 'Google',
  github: 'GitHub',
};

/**
 * #1728: an OAuth provider is enabled only when both its client id and client
 * secret are set to non-blank values. Anything else leaves it disabled, which
 * means no strategy is registered and its routes answer 404.
 */
export function isOAuthProviderEnabled(
  get: (key: string) => string | undefined,
  provider: OAuthProvider,
): boolean {
  return CREDENTIAL_KEYS[provider].every((key) => Boolean(get(key)?.trim()));
}

export function oauthProviderLabel(provider: OAuthProvider): string {
  return LABELS[provider];
}

export function oauthDisabledMessage(provider: OAuthProvider): string {
  const [id, secret] = CREDENTIAL_KEYS[provider];
  return `${LABELS[provider]} sign-in is not enabled on this server. Set ${id} and ${secret} to enable it.`;
}
