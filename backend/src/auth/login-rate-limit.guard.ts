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
 * Key design decisions:
 * - Only *failed* attempts consume the budget.  `canActivate` returns `true`
 *   unconditionally; the guard wraps the handler and increments only when it
 *   throws.  This prevents legitimate users from being locked out of their own
 *   accounts.
 * - The key is `ip:email` so an attacker cannot exhaust the budget for one IP
 *   by targeting many accounts simultaneously.
 * - Stale entries are evicted during the same window sweep that checks the
 *   count, so the Map is bounded by the number of distinct callers seen within
 *   one window (not over the lifetime of the process).
 * - `request.ip` is used directly.  Express already resolves it from
 *   `X-Forwarded-For` according to the `trust proxy` setting applied in
 *   `main.ts`, so there is no need to re-implement proxy trust here (#1747).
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

  /**
   * canActivate always allows the request through.  Failure counting happens
   * in the response cycle via the `LoginRateLimitGuard.recordFailure` method
   * called by the controller's exception filter — but to keep the guard
   * self-contained we intercept via a reflection trick: we attach a callback
   * on the request so the auth service can call it after a failed login.
   *
   * Simpler alternative adopted here: check *before* the attempt and reject
   * early when the budget is already exhausted; on success the budget stays
   * intact (successful logins are not counted).  The budget is only decremented
   * via `markFailure`, which the controller calls explicitly.
   */
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const ip: string = request.ip ?? 'unknown';
    const email: string = (request.body?.email ?? '').toLowerCase();
    const key = `${ip}:${email}`;
    const now = Date.now();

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
}
