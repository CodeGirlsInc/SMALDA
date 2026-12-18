// The database-backed e2e suite makes far more requests than the production
// default of THROTTLE_LIMIT=10 per minute. Raise it for that suite unless the
// caller set it explicitly. throttler.e2e-spec.ts does not depend on this.
process.env.THROTTLE_LIMIT ??= '10000';
