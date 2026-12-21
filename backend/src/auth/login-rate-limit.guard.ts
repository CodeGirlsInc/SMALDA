import {
  Injectable,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
} from '@nestjs/common';

/**
 * Rate-limits the login endpoint to make brute-force / credential-stuffing
 * impractical (#1747).
 *
 * - Only failed attempts consume the budget: the guard rejects once the budget
 *   is spent, and the controller calls the callback the guard attaches to the
 *   request when a login fails.
 * - Attempts are counted per IP and email.
 * - Expired entries are swept periodically, so the Map stays bounded by the
 *   callers that failed within one window.
 * - `request.ip` already reflects the `trust proxy` setting from `main.ts`.
 */
@Injectable()
export class LoginRateLimitGuard implements CanActivate {
  /**
   * Map<key, timestamps[]>  — timestamps of *failed* attempts within the
   * current window, in ascending order.
   */
  private readonly attempts = new Map<string, number[]>();
  private readonly windowMs = 15 * 60 * 1000; // 15 minutes
  private readonly maxAttempts = 5;
  private lastSweep = 0;

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const ip: string = request.ip ?? 'unknown';
    // Guards run before validation, so the body may hold any type.
    const email = String(request.body?.email ?? '').trim().toLowerCase();
    const key = `${ip}:${email}`;
    const now = Date.now();
    this.sweep(now);

    // Evict stale entries while checking the count.
    const recent = (this.attempts.get(key) ?? []).filter(
      (t) => now - t < this.windowMs,
    );

    if (recent.length > 0) {
      this.attempts.set(key, recent);
    } else {
      this.attempts.delete(key);
    }

    if (recent.length >= this.maxAttempts) {
      throw new HttpException('Too many login attempts', HttpStatus.TOO_MANY_REQUESTS);
    }

    // Attach a callback so the controller can record a failure after the fact.
    (request as unknown as Record<string, unknown>)._recordLoginFailure = () => {
      const ts = (this.attempts.get(key) ?? []).filter(
        (t) => Date.now() - t < this.windowMs,
      );
      ts.push(Date.now());
      this.attempts.set(key, ts);
    };

    return true;
  }

  /** Drops keys whose attempts have all expired, at most once a minute. */
  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [key, timestamps] of this.attempts) {
      if (timestamps.every((t) => now - t >= this.windowMs)) {
        this.attempts.delete(key);
      }
    }
  }
}
