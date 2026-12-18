//! Binary entry point for `stellar-doc-verifier`.
//!
//! Loads configuration from the environment, initializes structured
//! logging, wires up the Stellar client / Redis cache / metrics registry
//! into `AppState`, and starts the Axum HTTP server.

use std::sync::Arc;
use std::time::Duration;
use stellar_doc_verifier::app;
use stellar_doc_verifier::cache::{CacheBackend, RedisCache};
use stellar_doc_verifier::config::{AppConfig, Environment};
use stellar_doc_verifier::metrics::MetricsRegistry;
use stellar_doc_verifier::rate_limit::build_rate_limiter;
use stellar_doc_verifier::stellar::StellarClient;
use stellar_doc_verifier::*;
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Load configuration
    let config = AppConfig::from_env()?;

    // Initialize tracing
    let env_filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        EnvFilter::new(format!(
            "stellar_doc_verifier={},tower_http={}",
            config.log_level, config.log_level
        ))
    });

    match config.environment {
        Environment::Production => {
            tracing_subscriber::fmt()
                .with_env_filter(env_filter)
                .with_span_events(tracing_subscriber::fmt::format::FmtSpan::CLOSE)
                .json()
                .init();
        }
        Environment::Development => {
            tracing_subscriber::fmt()
                .with_env_filter(env_filter)
                .with_span_events(tracing_subscriber::fmt::format::FmtSpan::CLOSE)
                .init();
        }
    }

    info!("Starting Stellar Document Verification Service");

    // Startup configuration summary (redacting secrets)
    info!(
        "Configuration: port={}, stellar_horizon_url={}, redis_url={}, rate_limit_per_second={}, rate_limit_burst={}, submit_rate_limit_per_second={}, submit_rate_limit_burst={}, stellar_max_retries={}, stellar_base_fee={}, log_level={}, webhook_urls={:?}, stellar_secret_key=[REDACTED], webhook_secret=[REDACTED], cache_verification_ttl={}, shutdown_timeout_secs={}, read_only={}",
        config.port,
        config.stellar_horizon_url,
        redact_url(&config.redis_url),
        config.rate_limit_per_second,
        config.rate_limit_burst,
        config.submit_rate_limit_per_second,
        config.submit_rate_limit_burst,
        config.stellar_max_retries,
        config.stellar_base_fee,
        config.log_level,
        config.webhook_urls.iter().map(|u| redact_url(u)).collect::<Vec<_>>(),
        config.cache_verification_ttl,
        config.shutdown_timeout_secs,
        config.read_only,
    );

    // Initialize components
    let stellar_url = config.stellar_horizon_url.clone();
    let redis_url = config.redis_url.clone();
    let stellar = Arc::new(
        StellarClient::new(&stellar_url)
            .with_base_fee(config.stellar_base_fee)
            .with_max_retries(config.stellar_max_retries),
    );
    let cache = Arc::new(CacheBackend::Redis(RedisCache::new(&redis_url).await?));
    let metrics = Arc::new(MetricsRegistry::new());

    let state = AppState {
        stellar,
        cache: cache.clone(),
        metrics,
        stellar_secret_key: config.stellar_secret_key.clone().unwrap_or_default(),
        stellar_anchor_account: config.stellar_anchor_account.clone(),
        read_only: config.read_only,
        cache_verification_ttl: config.cache_verification_ttl,
        rate_limiter: build_rate_limiter(
            config.rate_limit_per_second,
            config.rate_limit_burst,
        ),
        submit_rate_limiter: build_rate_limiter(
            config.submit_rate_limit_per_second,
            config.submit_rate_limit_burst,
        ),
        webhook_urls: config.webhook_urls.clone(),
        webhook_secret: config.webhook_secret.clone(),
        metrics_token: config.metrics_token.clone(),
        write_api_token: config.write_api_token.clone(),
    };
    let app = app(state);

    // Start server
    let addr = format!("0.0.0.0:{}", config.port);
    info!("Listening on {}", addr);
    let listener = TcpListener::bind(&addr).await?;

    let shutdown_timeout = Duration::from_secs(config.shutdown_timeout_secs);
    let notify = Arc::new(Notify::new());

    let server = axum::serve(listener, app).with_graceful_shutdown(shutdown_signal(notify.clone()));

    tokio::select! {
        result = server => {
            match result {
                Ok(()) => info!("All connections drained; shutdown complete"),
                Err(e) => warn!("Server error during shutdown: {}", e),
            }
        }
        _ = async {
            notify.notified().await;
            info!(
                "Shutdown signal received; draining in-flight requests (timeout: {}s)",
                config.shutdown_timeout_secs
            );
            tokio::time::sleep(shutdown_timeout).await;
        } => {
            warn!(
                "Graceful shutdown timeout of {}s exceeded; forcing remaining connections closed",
                config.shutdown_timeout_secs
            );
        }
    }

    info!("Closing cache connection");
    cache.close().await;

    Ok(())
}

/// Strip userinfo and query string so credentials and tokens never reach logs (issue #1444).
fn redact_url(raw: &str) -> String {
    match url::Url::parse(raw) {
        Ok(mut u) => {
            let _ = u.set_username("");
            let _ = u.set_password(None);
            u.set_query(None);
            u.to_string()
        }
        Err(_) => "[unparseable url]".to_string(),
    }
}

/// Waits for SIGINT (Ctrl+C) or SIGTERM, then notifies the shutdown timeout
/// watcher. Only once this future resolves does the shutdown timeout clock
/// start -- normal operation is never time-boxed, only the drain window.
async fn shutdown_signal(notify: Arc<Notify>) {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {
            info!("Received SIGINT, starting graceful shutdown");
        },
        _ = terminate => {
            info!("Received SIGTERM, starting graceful shutdown");
        },
    }

    notify.notify_one();
}
