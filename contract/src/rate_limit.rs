//! Rate limiting for the verifier service.
//!
//! Uses `governor` keyed limiters so quotas apply per client (by IP / token),
//! not globally. Write routes use a separate limiter from public read routes.

use governor::{Quota, RateLimiter};
use std::net::IpAddr;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use std::collections::HashMap;

pub type KeyedLimiter = RateLimiter<
    String,
    governor::state::keyed::DefaultKeyedStateStore<String>,
    governor::clock::DefaultClock,
>;

pub struct RateLimitPolicy {
    limiter: KeyedLimiter,
    per_second: u32,
    last_seen: Mutex<HashMap<String, Instant>>,
    ttl: Duration,
}

impl RateLimitPolicy {
    pub fn new(per_second: u32, burst: u32) -> Self {
        let quota = Quota::per_second(NonZeroU32::new(per_second).unwrap())
            .allow_burst(NonZeroU32::new(burst).unwrap());
        Self {
            limiter: RateLimiter::keyed(quota),
            per_second,
            last_seen: Mutex::new(HashMap::new()),
            ttl: Duration::from_secs(600),
        }
    }

    pub fn check_key(&self, key: &str) -> Result<(), u64> {
        self.touch(key);
        self.limiter
            .check_key(&key.to_string())
            .map_err(|_| self.retry_after_secs())
    }

    fn touch(&self, key: &str) {
        let mut map = self.last_seen.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        map.insert(key.to_string(), now);
        // opportunistic eviction
        if map.len() > 1024 {
            let ttl = self.ttl;
            map.retain(|_, seen| now.duration_since(*seen) < ttl);
            // if still large, drop oldest-ish by shrinking arbitrary entries
            if map.len() > 2048 {
                let keys: Vec<String> = map.keys().take(map.len() - 1024).cloned().collect();
                for k in keys { map.remove(&k); }
            }
        }
    }

    pub fn retry_after_secs(&self) -> u64 {
        let per_second = self.per_second.max(1) as u64;
        let one_token_micros = (1_000_000 + per_second - 1) / per_second;
        let secs = (one_token_micros + 999_999) / 1_000_000;
        secs.max(1)
    }
}

pub fn build_rate_limiter(per_second: u32, burst: u32) -> Arc<RateLimitPolicy> {
    Arc::new(RateLimitPolicy::new(per_second, burst))
}

pub fn retry_after_duration(secs: u64) -> Duration {
    Duration::from_secs(secs)
}

pub fn client_key_from_headers(
    headers: &axum::http::HeaderMap,
    remote: Option<IpAddr>,
    auth: Option<&str>,
) -> String {
    if let Some(token) = auth {
        if !token.is_empty() {
            return format!("token:{}", token);
        }
    }
    if let Some(v) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = v.split(',').next() {
            let ip = first.trim();
            if !ip.is_empty() {
                return format!("ip:{}", ip);
            }
        }
    }
    if let Some(ip) = remote {
        return format!("ip:{}", ip);
    }
    "ip:unknown".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_rate_limiter_does_not_panic() {
        let _limiter = build_rate_limiter(10, 10);
    }

    #[test]
    fn test_rate_limiter_allows_first_request() {
        let limiter = build_rate_limiter(10, 10);
        assert!(limiter.check_key("a").is_ok());
    }

    #[test]
    fn test_rate_limiter_allows_burst() {
        let limiter = build_rate_limiter(10, 5);
        for _ in 0..5 {
            assert!(limiter.check_key("a").is_ok());
        }
    }

    #[test]
    fn test_build_rate_limiter_various_burst_values() {
        let _l1 = build_rate_limiter(1, 1);
        let _l2 = build_rate_limiter(100, 200);
        let _l3 = build_rate_limiter(50, 50);
    }

    #[test]
    fn retry_after_is_at_least_one_second_for_every_accepted_quota() {
        for per_second in [1u32, 2, 3, 10, 50, 100, 1_000] {
            let policy = RateLimitPolicy::new(per_second, per_second);
            let secs = policy.retry_after_secs();
            assert!(secs >= 1, "per_second={} produced Retry-After: 0", per_second);
        }
    }

    #[test]
    fn check_reports_retry_after_once_the_burst_is_spent() {
        let policy = RateLimitPolicy::new(1, 2);
        assert!(policy.check_key("a").is_ok());
        assert!(policy.check_key("a").is_ok());
        let secs = policy.check_key("a").expect_err("third check should be rejected");
        assert!((1..=2).contains(&secs), "expected a bounded Retry-After, got {}", secs);
    }

    #[test]
    fn different_keys_have_independent_buckets() {
        let policy = RateLimitPolicy::new(1, 1);
        assert!(policy.check_key("ip:1.1.1.1").is_ok());
        assert!(policy.check_key("ip:1.1.1.1").is_err());
        assert!(policy.check_key("ip:2.2.2.2").is_ok());
    }

    #[test]
    fn retry_after_duration_matches_the_header_value() {
        assert_eq!(retry_after_duration(3), Duration::from_secs(3));
    }
}
