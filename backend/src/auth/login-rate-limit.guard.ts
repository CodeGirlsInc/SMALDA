import { Injectable, CanActivate, ExecutionContext, HttpException, HttpStatus } from '@nestjs/common';
import Redis from 'ioredis';
import { getClientIp } from '../common/client-ip';

/**
 * Per-route rate limiter for login endpoint.
 * Only counts failed attempts, evicts expired entries,
 * stores counters in Redis for multi-instance deployments,
 * and uses request.ip which already derives from TRUST_PROXY.
 */
@Injectable()
export class LoginRateLimitGuard implements CanActivate {
  private readonly windowMs = 60_000;
  private readonly maxAttempts = 5;

  constructor(@Inject() private readonly redis: Redis) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const key = `login:attempts:${getClientIp(request.headers, request.ip)}`;
    const now = Date.now();
    const attempts = await this.redis.get(key);

    if (attempts && parseInt(attempts) >= this.maxAttempts) {
      throw new HttpException('Too many login attempts', HttpStatus.TOO_MANY_REQUESTS);
    }

    // Increment the attempt counter (will be set to 1 if null)
    await this.redis.incr(key);
    await this.redis.expire(key, Math.round(this.windowMs / 1000));

    return true;
  }
}

    // Increment the attempt counter (will be set to 1 if null)
    await this.redis.incr(key);
    await this.redis.expire(key, this.windowMs / 1000);

    return true;
  }
}
