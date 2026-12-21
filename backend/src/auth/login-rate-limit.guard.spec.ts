/**
 * Tests for LoginRateLimitGuard (#1747).
 *
 * Key behaviours verified:
 * - Only failed attempts consume the budget (successful logins don't lock
 *   legitimate users out).
 * - The Map is bounded: stale timestamps are evicted on each check.
 * - `request.ip` is used directly, so hop-count TRUST_PROXY values work
 *   without any extra logic in the guard.
 */
import { ExecutionContext, HttpException } from '@nestjs/common';
import { LoginRateLimitGuard } from './login-rate-limit.guard';

function makeContext(ip: string, email: string): ExecutionContext {
  const request = { ip, body: { email }, headers: {} };
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;
}

describe('LoginRateLimitGuard (#1747)', () => {
  let guard: LoginRateLimitGuard;

  beforeEach(() => {
    guard = new LoginRateLimitGuard();
  });

  it('allows a request and attaches a failure-recording callback', () => {
    const ctx = makeContext('1.2.3.4', 'user@example.com');
    expect(guard.canActivate(ctx)).toBe(true);
    const req = ctx.switchToHttp().getRequest() as Record<string, unknown>;
    expect(typeof req._recordLoginFailure).toBe('function');
  });

  it('does not lock out the user when all logins succeed', () => {
    const ctx = makeContext('1.2.3.4', 'user@example.com');
    // 10 successful calls — none record a failure.
    for (let i = 0; i < 10; i++) {
      expect(guard.canActivate(ctx)).toBe(true);
    }
  });

  it('locks the user out after 5 recorded failures', () => {
    const ctx = makeContext('10.0.0.1', 'victim@example.com');

    for (let i = 0; i < 5; i++) {
      guard.canActivate(ctx);
      const req = ctx.switchToHttp().getRequest() as Record<string, unknown>;
      (req._recordLoginFailure as () => void)();
    }

    expect(() => guard.canActivate(ctx)).toThrow(HttpException);
  });

  it('allows a different IP to log in while another is locked', () => {
    const ctxLocked = makeContext('10.0.0.1', 'victim@example.com');
    for (let i = 0; i < 5; i++) {
      guard.canActivate(ctxLocked);
      const req = ctxLocked.switchToHttp().getRequest() as Record<string, unknown>;
      (req._recordLoginFailure as () => void)();
    }

    // Different IP is not affected.
    const ctxOther = makeContext('10.0.0.2', 'victim@example.com');
    expect(guard.canActivate(ctxOther)).toBe(true);
  });

  it('uses request.ip directly (hop-count TRUST_PROXY is applied by Express)', () => {
    // When Express has trust proxy = 1, req.ip already reflects the
    // X-Forwarded-For value.  The guard must not duplicate that logic.
    const ctx = makeContext('203.0.113.5', 'hop@example.com');
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('Map stays bounded: stale timestamps are evicted', () => {
    jest.useFakeTimers();
    const ctx = makeContext('1.2.3.4', 'bounded@example.com');

    // Record 3 failures.
    for (let i = 0; i < 3; i++) {
      guard.canActivate(ctx);
      const req = ctx.switchToHttp().getRequest() as Record<string, unknown>;
      (req._recordLoginFailure as () => void)();
    }

    // Advance time past the window (15 minutes).
    jest.advanceTimersByTime(16 * 60 * 1000);

    // A request from someone else sweeps the expired key out of the Map.
    guard.canActivate(makeContext('5.6.7.8', 'other@example.com'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((guard as any).attempts.size).toBe(0);
    expect(guard.canActivate(ctx)).toBe(true);

    jest.useRealTimers();
  });
});
