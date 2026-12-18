import {
  correlationIdStorage,
  generateCorrelationId,
  getCorrelationId,
  runWithCorrelationId,
} from './correlation-id.storage';

/**
 * Unit tests for the correlation ID utilities.
 *
 * These cover three pieces of behavior:
 *   - generateCorrelationId: picks or creates an ID for a request
 *   - runWithCorrelationId: binds an ID to an async execution context
 *   - getCorrelationId: reads the ID from the current context
 */
describe('CorrelationIdStorage', () => {
  // Reset the AsyncLocalStorage after every test so a context set in one test
  // can never leak into the next one and cause order-dependent failures.
  afterEach(() => {
    correlationIdStorage.disable();
  });

  describe('generateCorrelationId', () => {
    // When a client or upstream gateway already sent an x-request-id,
    // we reuse it so the same ID follows the request across services.
    it('should honor an inbound header value', () => {
      const id = generateCorrelationId('inbound-id');
      expect(id).toBe('inbound-id');
    });

    // Node represents repeated headers as string[]. We take the first value
    // rather than rejecting the request or joining the values.
    it('should use the first value when inbound is an array', () => {
      const id = generateCorrelationId(['first-id', 'second-id']);
      expect(id).toBe('first-id');
    });

    // With no inbound header, a fresh UUID is generated.
    // The regex checks the standard 8-4-4-4-12 hex UUID format.
    it('should generate a UUID when no inbound header is provided', () => {
      const id = generateCorrelationId();
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    });

    // A whitespace-only header is treated as missing (it is trimmed to empty),
    // so we fall back to generating a UUID instead of using a blank ID.
    it('should generate a UUID for empty headers', () => {
      const id = generateCorrelationId('   ');
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    });
  });

  describe('runWithCorrelationId', () => {
    // Inside the callback, getCorrelationId() should return the ID we passed
    // in, proving the AsyncLocalStorage context is set up correctly.
    it('should make the correlation ID available inside the callback', async () => {
      await runWithCorrelationId('test-correlation-id', async () => {
        expect(getCorrelationId()).toBe('test-correlation-id');
      });
    });

    // The wrapper must be transparent: whatever the callback resolves to
    // should be passed straight back to the caller.
    it('should return the callback result', async () => {
      const result = await runWithCorrelationId('id', async () => 42);
      expect(result).toBe(42);
    });
  });

  describe('getCorrelationId', () => {
    // Outside any runWithCorrelationId call there is no active context, so the
    // function returns a default placeholder, or a custom fallback if given.
    it('should return fallback when no correlation ID is set', () => {
      expect(getCorrelationId()).toBe('no-correlation-id');
      expect(getCorrelationId('fallback')).toBe('fallback');
    });
  });
});
