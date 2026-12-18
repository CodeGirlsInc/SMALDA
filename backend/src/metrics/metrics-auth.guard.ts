/**
 * Auth guard for the metrics endpoint (#1485).
 *
 * Exposing queue depth and counters to unauthenticated scrapes leaked
 * operational data, and the scrape itself used to mutate the counters. A
 * shared bearer token is now required; a missing token or an unset server
 * configuration denies access with 401.
 */
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'crypto';

@Injectable()
export class MetricsAuthGuard implements CanActivate {
  private readonly expectedToken: string | undefined;

  constructor(configService: ConfigService) {
    this.expectedToken = configService.get<string>('METRICS_TOKEN');
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
    }>();
    const header = request.headers['authorization'] ?? '';
    const [scheme, token, ...rest] = header.split(' ');

    if (
      !this.expectedToken ||
      scheme !== 'Bearer' ||
      !token ||
      rest.length > 0 ||
      !this.tokensEqual(token, this.expectedToken)
    ) {
      throw new UnauthorizedException('Invalid or missing metrics token');
    }
    return true;
  }

  private tokensEqual(provided: string, expected: string): boolean {
    const providedHash = createHash('sha256').update(provided).digest();
    const expectedHash = createHash('sha256').update(expected).digest();
    return timingSafeEqual(providedHash, expectedHash);
  }
}
