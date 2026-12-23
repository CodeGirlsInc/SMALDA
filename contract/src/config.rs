use std::env;
use std::sync::Arc;
use std::time::Duration;

use thiserror::Error;
use url::Url;

use crate::module::network::{network_from_env, validate_horizon_url};
use crate::retry::{CircuitBreaker, RetryPolicy};
use crate::stellar::MIN_BASE_FEE;

/// Deployment environment. Controls log output format: JSON in production,
/// human-readable in development. Unrecognized values default to development.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Environment {
    Development,
    Production,
}

impl Environment {
    fn from_env_str(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "production" | "prod" => Self::Production,
            _ => Self::Development,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub port: u16,
    pub stellar_horizon_url: String,
    pub stellar_secret_key: Option<String>,
    pub stellar_anchor_account: Option<String>,
    pub read_only: bool,
    pub redis_url: String,
    pub rate_limit_per_second: u32,
    pub rate_limit_burst: u32,
    pub submit_rate_limit_per_second: u32,
    pub submit_rate_limit_burst: u32,
    pub stellar_max_retries: u32,
    pub horizon_retry_initial_backoff_ms: u64,
    pub horizon_retry_max_backoff_ms: u64,
    pub horizon_retry_jitter: f64,
    pub horizon_cb_failure_threshold: u32,
    pub horizon_cb_cooldown_secs: u64,
    /// Per-operation fee in stroops attached to submitted transactions.
    ///
    /// The network base fee is not a constant, so a transaction pinned at the
    /// historical minimum is rejected with insufficient fee during a spike and
    /// anchoring fails outright. Raise this to boost submissions without a redeploy.
    pub stellar_base_fee: u32,
    pub log_level: String,
    pub environment: Environment,
    pub webhook_urls: Vec<String>,
    pub webhook_secret: Option<String>,
    /// Bearer token required to read `/metrics` (#1380). When unset the
    /// endpoint is left open for local development, but production refuses to
    /// start without it.
    pub metrics_token: Option<String>,
    /// Bearer token required on the write routes (`VERIFIER_API_TOKEN`).
    pub write_api_token: Option<String>,
    /// Bearer token required to read `/audit`.
    pub audit_token: Option<String>,
    pub cache_verification_ttl: u64,
    pub shutdown_timeout_secs: u64,
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("configuration validation failed:\n{0}")]
    Validation(String),
}

impl AppConfig {
    pub fn from_env() -> Result<Self, ConfigError> {
        let mut errors = Vec::new();
        // APP_ENV (set by the container) decides; NODE_ENV is only a fallback (issue #1445).
        let node_env = env::var("APP_ENV")
            .or_else(|_| env::var("NODE_ENV"))
            .unwrap_or_else(|_| "development".to_string());
        let is_production = node_env == "production";

        // List of placeholder values that are not allowed in production
        let placeholders = [
            "your-stellar-secret-key",
            "your-webhook-secret",
            "changeme",
            "test123",
        ];

        // Helper to read env var with default and check for placeholders in production
        fn get_env_or_default(
            key: &str,
            default: &str,
            is_production: bool,
            errors: &mut Vec<String>,
            placeholders: &[&str],
        ) -> String {
            let value = env::var(key).unwrap_or_else(|_| default.to_string());

            if is_production && placeholders.contains(&value.as_str()) {
                errors.push(format!(
                    "{} contains a placeholder value '{}' - please set a real production value",
                    key, value
                ));
            }

            value
        }

        // Basic string values with defaults
        let port_raw =
            get_env_or_default("PORT", "8080", is_production, &mut errors, &placeholders);
        let stellar_horizon_url = get_env_or_default(
            "STELLAR_HORIZON_URL",
            "https://horizon-testnet.stellar.org",
            is_production,
            &mut errors,
            &placeholders,
        );
        let redis_url = get_env_or_default(
            "REDIS_URL",
            "redis://127.0.0.1:6379",
            is_production,
            &mut errors,
            &placeholders,
        );
        let log_level = get_env_or_default(
            "LOG_LEVEL",
            "info",
            is_production,
            &mut errors,
            &placeholders,
        );
        let environment = Environment::from_env_str(&get_env_or_default(
            "APP_ENV",
            "development",
            is_production,
            &mut errors,
            &placeholders,
        ));
        let webhook_urls_raw = get_env_or_default(
            "WEBHOOK_URLS",
            "",
            is_production,
            &mut errors,
            &placeholders,
        );

        let read_only = env::var("READ_ONLY")
            .map(|v| matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);

        let stellar_secret_key = match env::var("STELLAR_SECRET_KEY") {
            Ok(key) => {
                if key.len() != 56 || !key.starts_with('S') {
                    errors.push(
                        "STELLAR_SECRET_KEY must be a 56-character string starting with 'S'"
                            .to_string(),
                    );
                }
                if is_production && placeholders.contains(&key.as_str()) {
                    errors.push(format!(
                        "STELLAR_SECRET_KEY contains a placeholder value '{}' - please set a real production value",
                        key
                    ));
                }
                Some(key)
            }
            Err(_) => {
                if read_only {
                    None
                } else {
                    errors.push(
                        "STELLAR_SECRET_KEY is required but not set. Set STELLAR_SECRET_KEY or enable READ_ONLY=true with STELLAR_ANCHOR_ACCOUNT configured.".to_string(),
                    );
                    None
                }
            }
        };
        let webhook_secret = env::var("WEBHOOK_SECRET").ok().and_then(|key| {
            if is_production && placeholders.contains(&key.as_str()) {
                errors.push(format!(
                    "WEBHOOK_SECRET contains a placeholder value '{}' - please set a real production value",
                    key
                ));
                None
            } else {
                Some(key)
            }
        });

        // Bearer token guarding /metrics (#1380). Optional outside production;
        // required in production so request-pattern data is never public.
        let metrics_token = env::var("METRICS_TOKEN")
            .ok()
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty());
        if is_production && metrics_token.is_none() {
            errors.push(
                "METRICS_TOKEN must be set in production so /metrics is not publicly readable"
                    .to_string(),
            );
        }

        // Service credential for the write routes (/submit, /revoke, /transfer).
        let write_api_token = env::var("VERIFIER_API_TOKEN")
            .ok()
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty());
        if is_production && write_api_token.is_none() {
            errors.push(
                "VERIFIER_API_TOKEN must be set in production so write routes are authenticated"
                    .to_string(),
            );
        }

        let audit_token = env::var("AUDIT_API_TOKEN")
            .ok()
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty());
        if is_production && audit_token.is_none() {
            errors.push(
                "AUDIT_API_TOKEN must be set in production so /audit is not publicly readable".to_string(),
            );
        }


        // Numeric values with defaults
        let rate_limit_per_second_raw = get_env_or_default(
            "RATE_LIMIT_PER_SECOND",
            "10",
            is_production,
            &mut errors,
            &placeholders,
        );
        let rate_limit_burst_raw = get_env_or_default(
            "RATE_LIMIT_BURST",
            &rate_limit_per_second_raw,
            is_production,
            &mut errors,
            &placeholders,
        );
        let submit_rate_limit_per_second_raw = get_env_or_default(
            "SUBMIT_RATE_LIMIT_PER_SECOND",
            "1",
            is_production,
            &mut errors,
            &placeholders,
        );
        let submit_rate_limit_burst_raw = get_env_or_default(
            "SUBMIT_RATE_LIMIT_BURST",
            "2",
            is_production,
            &mut errors,
            &placeholders,
        );
        let stellar_max_retries_raw = get_env_or_default(
            "STELLAR_MAX_RETRIES",
            "3",
            is_production,
            &mut errors,
            &placeholders,
        );
        let horizon_retry_initial_backoff_ms_raw = get_env_or_default(
            "HORIZON_RETRY_INITIAL_BACKOFF_MS",
            "200",
            is_production,
            &mut errors,
            &placeholders,
        );
        let horizon_retry_max_backoff_ms_raw = get_env_or_default(
            "HORIZON_RETRY_MAX_BACKOFF_MS",
            "5000",
            is_production,
            &mut errors,
            &placeholders,
        );
        let horizon_retry_jitter_raw = get_env_or_default(
            "HORIZON_RETRY_JITTER",
            "0.25",
            is_production,
            &mut errors,
            &placeholders,
        );
        let horizon_cb_failure_threshold_raw = get_env_or_default(
            "HORIZON_CB_FAILURE_THRESHOLD",
            "5",
            is_production,
            &mut errors,
            &placeholders,
        );
        let horizon_cb_cooldown_secs_raw = get_env_or_default(
            "HORIZON_CB_COOLDOWN_SECS",
            "30",
            is_production,
            &mut errors,
            &placeholders,
        );
        let stellar_base_fee_raw = get_env_or_default(
            "STELLAR_BASE_FEE",
            &MIN_BASE_FEE.to_string(),
            is_production,
            &mut errors,
            &placeholders,
        );
        let cache_verification_ttl_raw = get_env_or_default(
            "CACHE_VERIFICATION_TTL",
            "3600",
            is_production,
            &mut errors,
            &placeholders,
        );
        let shutdown_timeout_raw = get_env_or_default(
            "SHUTDOWN_TIMEOUT_SECS",
            "30",
            is_production,
            &mut errors,
            &placeholders,
        );

        let stellar_anchor_account = env::var("STELLAR_ANCHOR_ACCOUNT").ok().and_then(|v| {
            let t = v.trim().to_string();
            if t.is_empty() { None } else { Some(t) }
        });
        if read_only && stellar_anchor_account.is_none() {
            errors.push("READ_ONLY=true requires STELLAR_ANCHOR_ACCOUNT to be set".to_string());
        }


        // Parse and validate port
        let port: u16 = match port_raw.parse() {
            Ok(p) if p > 0 => p,
            Ok(_) => {
                errors.push("PORT must be between 1 and 65535".to_string());
                8080
            }
            Err(_) => {
                errors.push(format!("PORT must be a valid u16, got '{}'", port_raw));
                8080
            }
        };

        // Validate horizon URL
        if Url::parse(&stellar_horizon_url).is_err() {
            errors.push(format!(
                "STELLAR_HORIZON_URL must be a valid URL, got '{}'",
                stellar_horizon_url
            ));
        } else if let Err(error) = network_from_env()
            .and_then(|network| validate_horizon_url(&network, &stellar_horizon_url))
        {
            errors.push(error);
        }

        // Parse numeric values
        let rate_limit_per_second: u32 = match rate_limit_per_second_raw.parse() {
            Ok(v) if v > 0 => v,
            Ok(_) => {
                errors.push("RATE_LIMIT_PER_SECOND must be greater than 0".to_string());
                10
            }
            Err(_) => {
                errors.push(format!(
                    "RATE_LIMIT_PER_SECOND must be a valid u32, got '{}'",
                    rate_limit_per_second_raw
                ));
                10
            }
        };

        let rate_limit_burst: u32 = match rate_limit_burst_raw.parse() {
            Ok(v) if v > 0 => v,
            Ok(_) => {
                errors.push("RATE_LIMIT_BURST must be greater than 0".to_string());
                rate_limit_per_second
            }
            Err(_) => {
                errors.push(format!(
                    "RATE_LIMIT_BURST must be a valid u32, got '{}'",
                    rate_limit_burst_raw
                ));
                rate_limit_per_second
            }
        };

        let submit_rate_limit_per_second: u32 = match submit_rate_limit_per_second_raw.parse() {
            Ok(v) if v > 0 => v,
            Ok(_) => {
                errors.push("SUBMIT_RATE_LIMIT_PER_SECOND must be greater than 0".to_string());
                1
            }
            Err(_) => {
                errors.push(format!(
                    "SUBMIT_RATE_LIMIT_PER_SECOND must be a valid u32, got '{}'",
                    submit_rate_limit_per_second_raw
                ));
                1
            }
        };

        let submit_rate_limit_burst: u32 = match submit_rate_limit_burst_raw.parse() {
            Ok(v) if v > 0 => v,
            Ok(_) => {
                errors.push("SUBMIT_RATE_LIMIT_BURST must be greater than 0".to_string());
                2
            }
            Err(_) => {
                errors.push(format!(
                    "SUBMIT_RATE_LIMIT_BURST must be a valid u32, got '{}'",
                    submit_rate_limit_burst_raw
                ));
                2
            }
        };

        let stellar_max_retries: u32 = match stellar_max_retries_raw.parse() {
            Ok(v) => v,
            Err(_) => {
                errors.push(format!(
                    "STELLAR_MAX_RETRIES must be a valid u32, got '{}'",
                    stellar_max_retries_raw
                ));
                3
            }
        };

        let horizon_retry_initial_backoff_ms: u64 = match horizon_retry_initial_backoff_ms_raw
            .parse()
        {
            Ok(v) if v > 0 => v,
            Ok(_) => {
                errors.push("HORIZON_RETRY_INITIAL_BACKOFF_MS must be greater than 0".to_string());
                200
            }
            Err(_) => {
                errors.push(format!(
                    "HORIZON_RETRY_INITIAL_BACKOFF_MS must be a valid u64, got '{}'",
                    horizon_retry_initial_backoff_ms_raw
                ));
                200
            }
        };

        let horizon_retry_max_backoff_ms: u64 = match horizon_retry_max_backoff_ms_raw.parse() {
            Ok(v) if v == 0 => {
                errors.push("HORIZON_RETRY_MAX_BACKOFF_MS must be greater than 0".to_string());
                5000
            }
            Ok(v) if v < horizon_retry_initial_backoff_ms => {
                errors.push(
                    "HORIZON_RETRY_MAX_BACKOFF_MS must be greater than or equal to HORIZON_RETRY_INITIAL_BACKOFF_MS".to_string(),
                );
                horizon_retry_initial_backoff_ms
            }
            Ok(v) => v,
            Err(_) => {
                errors.push(format!(
                    "HORIZON_RETRY_MAX_BACKOFF_MS must be a valid u64, got '{}'",
                    horizon_retry_max_backoff_ms_raw
                ));
                5000
            }
        };

        let horizon_retry_jitter: f64 = match horizon_retry_jitter_raw.parse::<f64>() {
            Ok(v) if v.is_finite() && (0.0..=1.0).contains(&v) => v,
            Ok(_) => {
                errors.push("HORIZON_RETRY_JITTER must be between 0.0 and 1.0".to_string());
                0.25
            }
            Err(_) => {
                errors.push(format!(
                    "HORIZON_RETRY_JITTER must be a valid f64, got '{}'",
                    horizon_retry_jitter_raw
                ));
                0.25
            }
        };

        let horizon_cb_failure_threshold: u32 = match horizon_cb_failure_threshold_raw.parse() {
            Ok(v) if v > 0 => v,
            Ok(_) => {
                errors.push("HORIZON_CB_FAILURE_THRESHOLD must be greater than 0".to_string());
                5
            }
            Err(_) => {
                errors.push(format!(
                    "HORIZON_CB_FAILURE_THRESHOLD must be a valid u32, got '{}'",
                    horizon_cb_failure_threshold_raw
                ));
                5
            }
        };

        let horizon_cb_cooldown_secs: u64 = match horizon_cb_cooldown_secs_raw.parse() {
            Ok(v) if v > 0 => v,
            Ok(_) => {
                errors.push("HORIZON_CB_COOLDOWN_SECS must be greater than 0".to_string());
                30
            }
            Err(_) => {
                errors.push(format!(
                    "HORIZON_CB_COOLDOWN_SECS must be a valid u64, got '{}'",
                    horizon_cb_cooldown_secs_raw
                ));
                30
            }
        };

        let stellar_base_fee: u32 = match stellar_base_fee_raw.parse() {
            // Zero is rejected at config time rather than being clamped later:
            // every Stellar network refuses a zero fee, so a typo here should
            // fail at startup, not on the first submission during an incident.
            Ok(0) => {
                errors.push("STELLAR_BASE_FEE must be greater than 0".to_string());
                MIN_BASE_FEE
            }
            Ok(v) => v,
            Err(_) => {
                errors.push(format!(
                    "STELLAR_BASE_FEE must be a valid u32, got '{}'",
                    stellar_base_fee_raw
                ));
                MIN_BASE_FEE
            }
        };

        let cache_verification_ttl: u64 = match cache_verification_ttl_raw.parse() {
            Ok(v) => v,
            Err(_) => {
                errors.push(format!(
                    "CACHE_VERIFICATION_TTL must be a valid u64, got '{}'",
                    cache_verification_ttl_raw
                ));
                3600
            }
        };
        let shutdown_timeout_secs: u64 = match shutdown_timeout_raw.parse() {
            Ok(v) if v > 0 => v,
            Ok(_) => {
                errors.push("SHUTDOWN_TIMEOUT_SECS must be greater than 0".to_string());
                30
            }
            Err(_) => {
                errors.push(format!(
                    "SHUTDOWN_TIMEOUT_SECS must be a valid u64, got '{}'",
                    shutdown_timeout_raw
                ));
                30
            }
        };

        // Parse webhook URLs (comma-separated, ignore empty)
        let webhook_urls: Vec<String> = webhook_urls_raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();

        if !errors.is_empty() {
            let joined = errors.join("\n- ");
            return Err(ConfigError::Validation(format!("- {}", joined)));
        }

        Ok(Self {
            port,
            stellar_horizon_url,
            stellar_secret_key,
            stellar_anchor_account,
            read_only,
            redis_url,
            rate_limit_per_second,
            rate_limit_burst,
            submit_rate_limit_per_second,
            submit_rate_limit_burst,
            stellar_max_retries,
            horizon_retry_initial_backoff_ms,
            horizon_retry_max_backoff_ms,
            horizon_retry_jitter,
            horizon_cb_failure_threshold,
            horizon_cb_cooldown_secs,
            stellar_base_fee,
            log_level,
            environment,
            webhook_urls,
            webhook_secret,
            metrics_token,
            write_api_token,
            audit_token,
            cache_verification_ttl,
            shutdown_timeout_secs,
        })
    }

    /// Build the Horizon [`RetryPolicy`] from the configured retry settings.
    pub fn horizon_retry_policy(&self) -> RetryPolicy {
        RetryPolicy {
            max_attempts: self.stellar_max_retries.saturating_add(1),
            initial_backoff: Duration::from_millis(self.horizon_retry_initial_backoff_ms),
            max_backoff: Duration::from_millis(self.horizon_retry_max_backoff_ms),
            multiplier: 2.0,
            jitter: self.horizon_retry_jitter,
        }
    }

    /// Build the Horizon [`CircuitBreaker`] from the configured threshold and cooldown.
    pub fn horizon_circuit_breaker(&self) -> Arc<CircuitBreaker> {
        CircuitBreaker::new(
            self.horizon_cb_failure_threshold,
            Duration::from_secs(self.horizon_cb_cooldown_secs),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn clear_env() {
        let keys = [
            "PORT",
            "STELLAR_HORIZON_URL",
            "STELLAR_NETWORK",
            "STELLAR_SECRET_KEY",
            "STELLAR_ANCHOR_ACCOUNT",
            "READ_ONLY",
            "REDIS_URL",
            "RATE_LIMIT_PER_SECOND",
            "RATE_LIMIT_BURST",
            "SUBMIT_RATE_LIMIT_PER_SECOND",
            "SUBMIT_RATE_LIMIT_BURST",
            "STELLAR_MAX_RETRIES",
            "HORIZON_RETRY_INITIAL_BACKOFF_MS",
            "HORIZON_RETRY_MAX_BACKOFF_MS",
            "HORIZON_RETRY_JITTER",
            "HORIZON_CB_FAILURE_THRESHOLD",
            "HORIZON_CB_COOLDOWN_SECS",
            "STELLAR_BASE_FEE",
            "LOG_LEVEL",
            "APP_ENV",
            "WEBHOOK_URLS",
            "WEBHOOK_SECRET",
            "METRICS_TOKEN",
            "VERIFIER_API_TOKEN",
            "AUDIT_API_TOKEN",
            "CACHE_VERIFICATION_TTL",
            "SHUTDOWN_TIMEOUT_SECS",
        ];
        for key in keys {
            env::remove_var(key);
        }
    }

    #[test]
    fn from_env_uses_defaults_when_missing() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        let cfg = AppConfig::from_env().expect("config should load with defaults");

        assert_eq!(cfg.port, 8080);
        assert_eq!(
            cfg.stellar_horizon_url,
            "https://horizon-testnet.stellar.org"
        );
        assert_eq!(cfg.redis_url, "redis://127.0.0.1:6379");
        assert_eq!(cfg.rate_limit_per_second, 10);
        assert_eq!(cfg.submit_rate_limit_per_second, 1);
        assert_eq!(cfg.submit_rate_limit_burst, 2);
        assert_eq!(cfg.horizon_retry_initial_backoff_ms, 200);
        assert_eq!(cfg.horizon_retry_max_backoff_ms, 5000);
        assert!((cfg.horizon_retry_jitter - 0.25).abs() < f64::EPSILON);
        assert_eq!(cfg.horizon_cb_failure_threshold, 5);
        assert_eq!(cfg.horizon_cb_cooldown_secs, 30);
        assert_eq!(cfg.cache_verification_ttl, 3600);
        assert_eq!(cfg.shutdown_timeout_secs, 30);
    }

    #[test]
    fn from_env_invalid_values_report_errors() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var("PORT", "0");
        env::set_var("STELLAR_HORIZON_URL", "not-a-url");
        env::set_var("RATE_LIMIT_PER_SECOND", "0");
        env::set_var("SUBMIT_RATE_LIMIT_BURST", "0");

        let err = AppConfig::from_env().expect_err("config should fail");
        let msg = err.to_string();

        assert!(msg.contains("PORT must be between 1 and 65535"));
        assert!(msg.contains("STELLAR_HORIZON_URL must be a valid URL"));
        assert!(msg.contains("RATE_LIMIT_PER_SECOND must be greater than 0"));
        assert!(msg.contains("SUBMIT_RATE_LIMIT_BURST must be greater than 0"));
    }

    #[test]
    fn from_env_rejects_network_horizon_mismatch() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var("STELLAR_NETWORK", "mainnet");
        env::set_var("STELLAR_HORIZON_URL", "https://horizon-testnet.stellar.org");
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );

        let error = AppConfig::from_env().expect_err("mismatched network should fail startup");
        assert!(error.to_string().contains("does not match"));
    }

    #[test]
    fn from_env_parses_valid_config() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var("PORT", "9090");
        env::set_var("STELLAR_HORIZON_URL", "https://example.com");
        env::set_var("REDIS_URL", "redis://redis:6379");
        env::set_var("RATE_LIMIT_PER_SECOND", "100");
        env::set_var("WEBHOOK_URLS", "https://a.com, https://b.com");
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );

        let cfg = AppConfig::from_env().expect("config should load");

        assert_eq!(cfg.port, 9090);
        assert_eq!(cfg.stellar_horizon_url, "https://example.com");
        assert_eq!(cfg.redis_url, "redis://redis:6379");
        assert_eq!(cfg.rate_limit_per_second, 100);
        assert_eq!(cfg.webhook_urls.len(), 2);
    }

    #[test]
    fn from_env_rejects_invalid_horizon_retry_and_cb_values() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        env::set_var("HORIZON_RETRY_INITIAL_BACKOFF_MS", "0");
        env::set_var("HORIZON_RETRY_MAX_BACKOFF_MS", "0");
        env::set_var("HORIZON_RETRY_JITTER", "1.5");
        env::set_var("HORIZON_CB_FAILURE_THRESHOLD", "0");
        env::set_var("HORIZON_CB_COOLDOWN_SECS", "0");

        let msg = AppConfig::from_env()
            .expect_err("invalid horizon retry/cb settings should fail")
            .to_string();
        assert!(msg.contains("HORIZON_RETRY_INITIAL_BACKOFF_MS"));
        assert!(msg.contains("HORIZON_RETRY_MAX_BACKOFF_MS"));
        assert!(msg.contains("HORIZON_RETRY_JITTER"));
        assert!(msg.contains("HORIZON_CB_FAILURE_THRESHOLD"));
        assert!(msg.contains("HORIZON_CB_COOLDOWN_SECS"));

        clear_env();
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        env::set_var("HORIZON_RETRY_INITIAL_BACKOFF_MS", "1000");
        env::set_var("HORIZON_RETRY_MAX_BACKOFF_MS", "500");
        let msg = AppConfig::from_env()
            .expect_err("max_backoff < initial_backoff should fail")
            .to_string();
        assert!(msg.contains("HORIZON_RETRY_MAX_BACKOFF_MS must be greater than or equal"));
    }

    #[test]
    fn horizon_retry_initial_backoff_ms_changes_backoff_behaviour() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        env::set_var("HORIZON_RETRY_JITTER", "0");
        env::set_var("HORIZON_RETRY_INITIAL_BACKOFF_MS", "450");

        let policy = AppConfig::from_env().unwrap().horizon_retry_policy();
        assert_eq!(policy.initial_backoff, Duration::from_millis(450));
        assert_eq!(policy.backoff_for(0), Duration::from_millis(450));
        assert_eq!(policy.backoff_for(1), Duration::from_millis(900));
    }

    #[test]
    fn horizon_retry_max_backoff_ms_caps_backoff_behaviour() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        env::set_var("HORIZON_RETRY_JITTER", "0");
        env::set_var("HORIZON_RETRY_INITIAL_BACKOFF_MS", "200");
        env::set_var("HORIZON_RETRY_MAX_BACKOFF_MS", "350");

        let policy = AppConfig::from_env().unwrap().horizon_retry_policy();
        assert_eq!(policy.max_backoff, Duration::from_millis(350));
        assert_eq!(policy.backoff_for(0), Duration::from_millis(200));
        assert_eq!(policy.backoff_for(1), Duration::from_millis(350));
    }

    #[test]
    fn horizon_retry_jitter_changes_backoff_spread() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        env::set_var("HORIZON_RETRY_INITIAL_BACKOFF_MS", "1000");
        env::set_var("HORIZON_RETRY_MAX_BACKOFF_MS", "5000");
        env::set_var("HORIZON_RETRY_JITTER", "0.0");

        let zero_jitter = AppConfig::from_env().unwrap().horizon_retry_policy();
        for _ in 0..10 {
            assert_eq!(zero_jitter.backoff_for(0), Duration::from_millis(1000));
        }

        env::set_var("HORIZON_RETRY_JITTER", "0.5");
        let with_jitter = AppConfig::from_env().unwrap().horizon_retry_policy();
        assert!((with_jitter.jitter - 0.5).abs() < f64::EPSILON);
        let saw_non_exact = (0..32).any(|_| {
            let d = with_jitter.backoff_for(0);
            assert!(d >= Duration::from_millis(500) && d <= Duration::from_millis(1500));
            d != Duration::from_millis(1000)
        });
        assert!(saw_non_exact, "expected jitter=0.5 to vary backoff");
    }

    #[test]
    fn horizon_cb_failure_threshold_changes_when_breaker_opens() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        env::set_var("HORIZON_CB_FAILURE_THRESHOLD", "2");

        let cb = AppConfig::from_env().unwrap().horizon_circuit_breaker();
        assert_eq!(cb.failure_threshold(), 2);
        assert!(cb.is_closed());
        assert!(!cb.on_failure());
        assert!(cb.is_closed());
        assert!(cb.on_failure());
        assert!(cb.is_open());
    }

    #[test]
    fn horizon_cb_cooldown_secs_changes_circuit_breaker_cooldown() {
        let _guard = ENV_LOCK.lock().unwrap();
        clear_env();
        env::set_var(
            "STELLAR_SECRET_KEY",
            "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        );
        env::set_var("HORIZON_CB_COOLDOWN_SECS", "42");

        let cb = AppConfig::from_env().unwrap().horizon_circuit_breaker();
        assert_eq!(cb.cooldown(), Duration::from_secs(42));
        cb.on_failure();
        cb.on_failure();
        cb.on_failure();
        cb.on_failure();
        cb.on_failure();
        assert!(cb.is_open());
        assert!(!cb.try_admit());
    }
}
