import {
  CanActivate,
  ExecutionContext,
  Inject,
  mixin,
  NotFoundException,
  Type,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';

import {
  isOAuthProviderEnabled,
  oauthDisabledMessage,
  OAuthProvider,
} from '../oauth-config';

/**
 * #1728: guard for the /auth/google and /auth/github routes. When the provider
 * has no credentials configured, its strategy was never registered, so asking
 * passport for it would crash with "Unknown authentication strategy". Answer
 * with a clear 404 instead; otherwise defer to the normal passport guard.
 */
export function OAuthProviderGuard(provider: OAuthProvider): Type<CanActivate> {
  class OAuthGuard extends AuthGuard(provider) {
    constructor(@Inject(ConfigService) private readonly config: ConfigService) {
      super();
    }

    canActivate(context: ExecutionContext) {
      const enabled = isOAuthProviderEnabled(
        (key) => this.config.get<string>(key),
        provider,
      );
      if (!enabled) {
        throw new NotFoundException(oauthDisabledMessage(provider));
      }
      return super.canActivate(context);
    }
  }

  return mixin(OAuthGuard);
}
