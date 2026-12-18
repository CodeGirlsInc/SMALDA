import { Logger, Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
  isOAuthProviderEnabled,
  oauthProviderLabel,
  OAuthProvider,
} from './oauth-config';
import { GithubStrategy } from './strategies/github.strategy';
import { GoogleStrategy } from './strategies/google.strategy';

const logger = new Logger('OAuth');

function optionalStrategy<T>(
  provider: OAuthProvider,
  token: new (config: ConfigService) => T,
): Provider {
  return {
    provide: token,
    useFactory: (config: ConfigService): T | null => {
      const enabled = isOAuthProviderEnabled(
        (key) => config.get<string>(key),
        provider,
      );
      if (!enabled) {
        logger.log(
          `${oauthProviderLabel(provider)} sign-in disabled (client credentials not set)`,
        );
        return null;
      }
      return new token(config);
    },
    inject: [ConfigService],
  };
}

/**
 * #1728: the Google and GitHub passport strategies are only constructed (and so
 * only registered with passport) when their credentials are configured. With
 * them unset the factories resolve to null and the API still boots.
 */
export const oauthStrategyProviders: Provider[] = [
  optionalStrategy('google', GoogleStrategy),
  optionalStrategy('github', GithubStrategy),
];
