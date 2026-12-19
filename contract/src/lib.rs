//! # Public API surface
//!
//! Every module below is `pub`. That was historical, not deliberate: the crate
//! grew by adding modules and the visibility was never reconsidered, so a
//! consumer had no way to tell which parts were a supported contract and which
//! were internals they happened to be able to reach.
//!
//! The list below is the intended surface. `tests/public_api_surface.rs` parses
//! this file and fails if the set of `pub mod` declarations drifts, so adding a
//! module is a deliberate decision with a reason attached rather than an
//! accident.
//!
//! ## Reachable by external consumers on purpose
//!
//! | Module | Why it is public |
//! |---|---|
//! | *(root)* `app` | Not a module: `pub fn app(state)` at the crate root builds the Axum `Router` (it delegates to `routes::app`). This is the entry point for embedding the service. |
//! | `cache` | `CacheBackend` / `InMemoryCache` / `RedisCache` are named in `AppState`, which integration tests construct. |
//! | `config` | `AppConfig::from_env` and `ConfigError` are how a deployment is configured. |
//! | `hash_validator` | `HashValidator` and `ValidationError` are the contract for callers accepting document hashes. |
//! | `metrics` | `MetricsRegistry` is named in `AppState` and manipulated by integration tests. |
//! | `rate_limit` | `build_rate_limiter` is called from `main.rs` and from test harnesses. |
//! | `stellar` | `StellarClient` is the Stellar integration seam; tests inject mock Horizon URLs. |
//! | `types` | Request/response types (`SubmitResponse`, `VerifyResponse`, `TransferRequest`, …) are the wire contract. |
//!
//! ## Public but not intended for external consumption
//!
//! `health`, `error`, `event`, `handlers`, `module`, `retry`, `routes`
//! and `webhook` are not meant to be consumed directly. They are `pub` today
//! because narrowing them is not a free refactor:
//!
//! - A public item somewhere names a type from one of them, so narrowing the
//!   module would be a breaking change to the public API rather than an internal
//!   cleanup.
//!   (`health` carries the `/v1/health/live` and `/v1/health/ready` probes
//!   wired in `routes.rs`.)
//!
//! Until then the rule is: **do not add new `pub` items to these modules**, and
//! prefer `pub(crate)` for anything new that does not have to be reachable.

pub mod cache;
pub mod config;
pub mod error;
pub mod event;
pub mod handlers;
pub mod health;
pub mod hash_validator;
pub mod metrics;
pub mod module;
pub mod rate_limit;
pub mod retry;
pub mod routes;
pub mod stellar;
pub mod types;
pub mod webhook;
pub mod smalda_helpers;

#[cfg(test)]
mod tests;

use axum::{
    body::Body,
    extract::{Path, State},
    http::{Request, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json, Router,
};
use chrono::{NaiveDate, Utc};
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use tracing::{info, warn};

use cache::CacheBackend;
use event::Event;
use hash_validator::{HashValidator, ValidationError as HashValidationError};
use metrics::MetricsRegistry;
use stellar::{derive_account_id, StellarClient, TransactionRecord};

/// Header used to correlate a single logical operation across the NestJS
/// backend and this verifier service (see BE-136). Must match the header
/// name used by the backend.
pub const REQUEST_ID_HEADER: &str = "x-request-id";

/// Reject requests once the configured rate-limit quota is exhausted (CT-37).
///
/// Returns `429 Too Many Requests` with a short JSON body so callers know
/// to back off, plus a `Retry-After` header carrying the number of seconds the
/// bucket needs before the next token appears (RFC 9110 §10.2.3).
async fn enforce_rate_limit(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let path = req.uri().path();
    // Probes and scrapes must never be throttled (issue #1441).
    if matches!(
        path,
        "/health"
            | "/v1/health"
            | "/health/live"
            | "/v1/health/live"
            | "/health/ready"
            | "/v1/health/ready"
            | "/metrics"
            | "/v1/metrics"
    ) {
        return next.run(req).await;
    }
    // Writes have their own tier so public verify traffic cannot block them (#1675).
    let limiter = if matches!(
        path.strip_prefix("/v1").unwrap_or(path),
        "/submit" | "/revoke" | "/transfer"
    ) {
        &state.submit_rate_limiter
    } else {
        &state.rate_limiter
    };
    let remote = req
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|info| info.0.ip());
    // Only a token that matches the configured credential gets its own bucket;
    // otherwise a caller could dodge the quota by sending a new token each time.
    let token = req
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|token| {
            state
                .write_api_token
                .as_deref()
                .is_some_and(|expected| constant_time_eq(token.as_bytes(), expected.as_bytes()))
        });
    let client_key = rate_limit::client_key_from_headers(req.headers(), remote, token);
    if let Err(retry_after_secs) = limiter.check_key(&client_key) {
        // Without this header a client has to guess: fixed sleeps either waste
        // the quota or retry straight into another rejection.
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(axum::http::header::RETRY_AFTER, retry_after_secs.to_string())],
            Json(ValidationErrorResponse {
                error: format!(
                    "rate limit exceeded, retry after {} second(s)",
                    retry_after_secs
                ),
            }),
        )
            .into_response();
    }
    next.run(req).await
}

/// Compare two byte slices without short-circuiting on the first mismatch.
///
/// Used for the `/metrics` bearer token check so an attacker cannot recover the
/// secret one byte at a time from response timing.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (left, right) in a.iter().zip(b.iter()) {
        diff |= left ^ right;
    }
    diff == 0
}

/// Gate `/metrics` behind a bearer token when one is configured (#1380).
///
/// Without this the Prometheus endpoint is readable by anyone who finds the
/// URL, leaking internal request-pattern data. When `metrics_token` is `None`
/// the request is allowed through unchanged so local development and the test
/// suite keep working; production startup requires the token to be set.
async fn require_metrics_auth(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let Some(expected) = state.metrics_token.as_deref() else {
        return next.run(req).await;
    };

    let presented = req
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));

    let authorized = presented
        .map(|token| constant_time_eq(token.as_bytes(), expected.as_bytes()))
        .unwrap_or(false);

    if !authorized {
        warn!("Rejected unauthenticated request to a protected operational route");
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "metrics endpoint requires a valid bearer token",
            })),
        )
            .into_response();
    }

    next.run(req).await
}

/// Require the service credential on the write routes (`/submit`, `/revoke`,
/// `/transfer`), which sign Stellar transactions with the anchor key.
///
/// Mirrors [`require_metrics_auth`]: when `write_api_token` is `None` the
/// request is let through so local development and the existing test suite
/// keep working; production startup requires the token to be set
/// (`VERIFIER_API_TOKEN`). The comparison is constant-time.
async fn require_write_auth(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    if state.read_only {
        return (
            StatusCode::FORBIDDEN,
            Json(ValidationErrorResponse {
                error: "service is running in read-only mode".to_string(),
            }),
        )
            .into_response();
    }
    let Some(expected) = state.write_api_token.as_deref() else {
        return next.run(req).await;
    };

    let authorized = req
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(|token| constant_time_eq(token.as_bytes(), expected.as_bytes()))
        .unwrap_or(false);

    if !authorized {
        warn!("Rejected unauthenticated request to a write route");
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "this endpoint requires a valid bearer token",
            })),
        )
            .into_response();
    }

    next.run(req).await
}

// Application state
#[derive(Clone)]
pub struct AppState {
    pub stellar: Arc<StellarClient>,
    pub cache: Arc<CacheBackend>,
    pub metrics: Arc<MetricsRegistry>,
    pub stellar_secret_key: String,
    /// Per-client limiter for verification and other non-write routes.
    pub rate_limiter: std::sync::Arc<rate_limit::RateLimitPolicy>,
    /// Lower independent per-client quota for `/submit`, `/revoke` and `/transfer`.
    pub submit_rate_limiter: std::sync::Arc<rate_limit::RateLimitPolicy>,
    /// Comma-separated webhook URLs parsed from `WEBHOOK_URLS` (CT-38).
    pub webhook_urls: Vec<String>,
    /// Shared secret used to sign webhook payloads (CT-38).
    pub webhook_secret: Option<String>,
    /// Bearer token guarding `/metrics` (#1380). `None` leaves the endpoint
    /// open, which is only intended for local development.
    pub metrics_token: Option<String>,
    /// Bearer token required on `/submit`, `/revoke` and `/transfer` when set.
    pub write_api_token: Option<String>,
    /// Bearer token guarding `/audit` (#1684). `None` leaves it open, which is
    /// only intended for local development.
    pub audit_token: Option<String>,
    /// Account anchors are read from in read-only mode (`STELLAR_ANCHOR_ACCOUNT`).
    pub stellar_anchor_account: Option<String>,
    /// When set, no signing key is needed and write routes are refused (#1679).
    pub read_only: bool,
    /// Seconds to cache positive verification results (`CACHE_VERIFICATION_TTL`).
    pub cache_verification_ttl: u64,
}

impl AppState {
    /// Account holding the anchors: the configured one in read-only mode,
    /// otherwise the one derived from the signing key.
    pub fn anchor_account_id(&self) -> anyhow::Result<String> {
        match &self.stellar_anchor_account {
            Some(account) if self.read_only => Ok(account.clone()),
            _ => derive_account_id(&self.stellar_secret_key),
        }
    }
}

// Request/Response types
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct VerifyRequest {
    pub document_hash: String,
    pub transaction_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct VerifyResponse {
    pub verified: bool,
    pub transaction_id: Option<String>,
    pub timestamp: Option<i64>,
    pub cached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<i64>,
}

/// Request type for submitting a document hash to Stellar blockchain
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct SubmitRequest {
    pub document_hash: String,
    pub document_id: String,
    pub submitter: String,
}

/// Response type for document hash submission
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct SubmitResponse {
    pub success: bool,
    pub transaction_id: Option<String>,
    pub anchored_at: Option<i64>,
    pub error: Option<String>,
    /// Set when this response was served from an existing on-chain anchor
    /// (cache miss, chain hit) rather than a fresh Stellar submission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub already_anchored: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct RevokeRequest {
    pub document_hash: String,
    pub reason: String,
    pub revoked_by: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct RevokeResponse {
    pub transaction_id: String,
    pub revoked_at: i64,
    pub revoked: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct HealthResponse {
    pub status: String,
    pub stellar_connected: bool,
    pub redis_connected: bool,
}

/// Response type for document verification history
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct HistoryResponse {
    pub document_hash: String,
    pub transactions: Vec<TransactionRecord>,
    pub count: usize,
    pub cached: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ValidationErrorResponse {
    pub error: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct BatchVerifyRequest {
    pub hashes: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct BatchVerifyResponse {
    pub results: Vec<BatchVerifyItem>,
    pub total: usize,
    pub verified_count: usize,
    pub failed_count: usize,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct BatchVerifyItem {
    pub hash: String,
    pub verified: bool,
    pub transaction_id: Option<String>,
    pub timestamp: Option<i64>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct TransferRequest {
    pub document_hash: String,
    pub from_owner: String,
    pub to_owner: String,
    pub transfer_date: String,
    pub transfer_reference: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct TransferRecord {
    pub document_hash: String,
    pub from_owner: String,
    pub to_owner: String,
    pub transfer_date: String,
    pub transfer_reference: String,
    pub transfer_hash: String,
    pub memo: String,
    pub anchored_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct TransferResponse {
    pub transfer_hash: String,
    pub memo: String,
}

fn map_validation_error(err: HashValidationError) -> (StatusCode, ValidationErrorResponse) {
    let message = match err {
        HashValidationError::EmptyHash => "hash must not be empty".to_string(),
        HashValidationError::WrongLength { expected, actual } => format!(
            "hash has wrong length: expected {} characters, got {}",
            expected, actual
        ),
        HashValidationError::InvalidCharacter {
            position,
            character,
        } => format!(
            "hash contains invalid character '{}' at position {}",
            character, position
        ),
        HashValidationError::InvalidUtf8 => "hash contains invalid UTF-8 bytes".to_string(),
    };

    (
        StatusCode::BAD_REQUEST,
        ValidationErrorResponse { error: message },
    )
}

/// Bounded audit list. Deliberately not `audit:events`: existing deployments hold
/// a plain string there, and `LPUSH` onto it would fail with `WRONGTYPE`.
const AUDIT_LIST_KEY: &str = "audit:events:list";
/// Pre-#1681 storage: one JSON array, oldest first. Read-only from here on.
const LEGACY_AUDIT_KEY: &str = "audit:events";

/// Persist an audit event for a document operation (CT-39).
///
/// Events are appended to a bounded list so concurrent
/// writers do not clobber each other and storage stays bounded.
async fn record_audit_event(
    state: &AppState,
    event_type: &str,
    aggregate_id: &str,
    actor: &str,
    data: serde_json::Value,
) {
    const AUDIT_MAX_EVENTS: usize = 10_000;

    let event = Event::new(
        aggregate_id.to_string(),
        event_type.to_string(),
        data,
        actor.to_string(),
    );

    let serialized = match serde_json::to_string(&event) {
        Ok(s) => s,
        Err(e) => {
            warn!("Failed to serialize audit event: {}", e);
            return;
        }
    };

    if let Err(e) = state
        .cache
        .push_bounded(AUDIT_LIST_KEY, &serialized, AUDIT_MAX_EVENTS)
        .await
    {
        warn!("Failed to persist audit event: {}", e);
    }
}

fn extract_bearer(headers: &axum::http::HeaderMap) -> Option<&str> {
    headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
}

/// GET /audit — read back emitted audit events, most recent first (CT-39).
pub async fn audit_log_handler(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
) -> Response {
    if let Some(expected) = state.audit_token.as_deref() {
        let supplied = extract_bearer(&headers).unwrap_or("");
        if !constant_time_eq(supplied.as_bytes(), expected.as_bytes()) {
            return (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({"error":"audit endpoint requires a valid bearer token"})),
            )
                .into_response();
        }
    }

    let limit = headers
        .get("x-audit-limit")
        .or_else(|| headers.get("x-limit"))
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(100)
        .clamp(1, 1000);

    // The list is pushed at the head, so it already reads newest first.
    let raw = state
        .cache
        .list_range(AUDIT_LIST_KEY, 0, limit as isize - 1)
        .await
        .unwrap_or_default();
    let mut events: Vec<Event> = raw
        .into_iter()
        .filter_map(|s| serde_json::from_str::<Event>(&s).ok())
        .collect();
    // Top up with events written before the move to a bounded list.
    if events.len() < limit {
        if let Ok(Some(legacy)) = state.cache.get::<Vec<Event>>(LEGACY_AUDIT_KEY).await {
            let missing = limit - events.len();
            events.extend(legacy.into_iter().rev().take(missing));
        }
    }
    Json(events).into_response()
}

pub fn app(state: AppState) -> Router {
    routes::app(state)
}

/// Races a running server against the shutdown-timeout countdown that starts
/// once `shutdown_notify` fires, logging which side won.
///
/// `main.rs` builds `axum::serve(listener, make_service).with_graceful_shutdown(..)`
/// and passes the resulting future here as `server`, together with the same
/// `Arc<Notify>` used to trigger that graceful shutdown. Previously this race
/// was inlined in `main.rs` and `tests/graceful_shutdown.rs` re-implemented an
/// equivalent race against a toy router, so a regression here went unnoticed
/// by the tests (issue #1829). Both now call this one function.
pub async fn serve_with_shutdown_timeout<F>(
    server: F,
    shutdown_notify: std::sync::Arc<tokio::sync::Notify>,
    shutdown_timeout: std::time::Duration,
) where
    F: std::future::Future<Output = std::io::Result<()>>,
{
    tokio::select! {
        result = server => {
            match result {
                Ok(()) => info!("All connections drained; shutdown complete"),
                Err(e) => warn!("Server error during shutdown: {}", e),
            }
        }
        _ = async {
            shutdown_notify.notified().await;
            info!(
                "Shutdown signal received; draining in-flight requests (timeout: {:?})",
                shutdown_timeout
            );
            tokio::time::sleep(shutdown_timeout).await;
        } => {
            warn!(
                "Graceful shutdown timeout of {:?} exceeded; forcing remaining connections closed",
                shutdown_timeout
            );
        }
    }
}

static HEALTH_CACHE: once_cell::sync::Lazy<std::sync::Mutex<Option<(std::time::Instant, bool, bool)>>> =
    once_cell::sync::Lazy::new(|| std::sync::Mutex::new(None));
const HEALTH_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(5);

// Health check endpoint
pub async fn health_check(State(state): State<AppState>) -> impl IntoResponse {
    let now = std::time::Instant::now();
    if let Some((at, stellar_ok, redis_ok)) = HEALTH_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
    {
        if now.duration_since(at) < HEALTH_CACHE_TTL {
            let status = if stellar_ok && redis_ok { "healthy" } else { "degraded" };
            let code = if stellar_ok && redis_ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
            return (
                code,
                Json(HealthResponse {
                    status: status.to_string(),
                    stellar_connected: stellar_ok,
                    redis_connected: redis_ok,
                }),
            );
        }
    }

    let stellar_ok = state.stellar.check_connection().await;
    let redis_ok = state.cache.check_connection().await;
    *HEALTH_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some((now, stellar_ok, redis_ok));

    let status = if stellar_ok && redis_ok { "healthy" } else { "degraded" };
    let code = if stellar_ok && redis_ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };

    (
        code,
        Json(HealthResponse {
            status: status.to_string(),
            stellar_connected: stellar_ok,
            redis_connected: redis_ok,
        }),
    )
}

// Metrics endpoint
pub async fn metrics_handler(State(state): State<AppState>) -> impl IntoResponse {
    // Reflect the live breaker state in the gauge on every scrape (issue #1447).
    state
        .metrics
        .set_circuit_state(state.stellar.circuit_state().as_u8());
    (
        [(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/plain; version=0.0.4"),
        )],
        state.metrics.render(),
    )
}

/// Hashes with a `/submit` currently in flight within this process.
///
/// `submit_document`'s cache-based idempotency check only rejects a second
/// submit once the first one has finished and cached its result. Two
/// concurrent submits of the *same* hash both see a cache miss and would
/// otherwise both anchor it on chain (issue #1828). This single-process
/// in-flight set lets the second one wait for the first instead.
fn submit_inflight() -> &'static tokio::sync::Mutex<std::collections::HashSet<String>> {
    static INFLIGHT: std::sync::OnceLock<tokio::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    INFLIGHT.get_or_init(|| tokio::sync::Mutex::new(std::collections::HashSet::new()))
}

/// Whether `hash` has been anchored, and if so the anchoring transaction id.
///
/// Checks the Redis record first, then falls back to the chain: Redis is a
/// cache (TTL, possible eviction or restart), and an anchor made by another
/// instance or the backend is only on-chain. `None` means not anchored.
async fn find_anchor(state: &AppState, hash: &str) -> Option<Option<String>> {
    let key = format!("stellar:verify:{}", hash);
    if let Ok(Some(existing)) = state.cache.get::<SubmitResponse>(&key).await {
        return Some(existing.transaction_id);
    }
    let account = state.anchor_account_id().ok()?;
    match state.stellar.verify_hash(hash, &account).await {
        Ok(record) if record.anchored => Some(record.transaction_id),
        _ => None,
    }
}

/// Compute deterministic transfer hash from core fields.
///
/// `v1` scheme (issues #1430, #1431): SHA-256 over `v1` followed by
/// `|len:value` for the normalised document hash, from_owner, to_owner and
/// transfer_date, so boundary-shifted field values cannot collide.
pub fn compute_transfer_hash(req: &TransferRequest) -> String {
    let doc = HashValidator::normalize(&req.document_hash);
    let mut hasher = Sha256::new();
    hasher.update(b"v1");
    for field in [&doc, &req.from_owner, &req.to_owner, &req.transfer_date] {
        hasher.update(format!("|{}:{}", field.len(), field).as_bytes());
    }
    hex::encode(hasher.finalize())
}

/// Validate transfer date: accept RFC3339 timestamps or YYYY-MM-DD.
fn is_valid_iso8601_date(date: &str) -> bool {
    if chrono::DateTime::parse_from_rfc3339(date).is_ok() {
        return true;
    }
    NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok()
}

fn is_future_transfer_date(date: &str) -> bool {
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(date) {
        return dt.with_timezone(&Utc) > Utc::now() + chrono::Duration::seconds(300);
    }
    if let Ok(d) = NaiveDate::parse_from_str(date, "%Y-%m-%d") {
        let today = Utc::now().date_naive();
        return d > today;
    }
    false
}

/// Audit-metadata fields must be short, non-empty and path-safe (issue #1438).
fn is_valid_actor(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_@:".contains(c))
}

/// Build a Stellar memo string for a transfer hash, respecting the 28-byte
/// text memo limit and using the required TRANSFER: prefix.
fn build_transfer_memo(transfer_hash: &str) -> String {
    const PREFIX: &str = "TRANSFER:";
    const MAX_MEMO_LEN: usize = 28;

    let remaining = MAX_MEMO_LEN.saturating_sub(PREFIX.len());
    let truncated = if transfer_hash.len() > remaining {
        &transfer_hash[..remaining]
    } else {
        transfer_hash
    };

    format!("{}{}", PREFIX, truncated)
}

/// POST /transfer — anchor an ownership transfer on Stellar and persist history in Redis.
pub async fn record_transfer(
    State(state): State<AppState>,
    Json(req): Json<TransferRequest>,
) -> Result<Json<TransferResponse>, (StatusCode, Json<ValidationErrorResponse>)> {
    state.metrics.increment_request_count();
    state.metrics.increment_route_count("transfer");

    // Reject empty/oversized owners and self-transfers (issue #1451).
    let owner_ok = |s: &str| !s.trim().is_empty() && s.len() <= 256;
    if !owner_ok(&req.from_owner)
        || !owner_ok(&req.to_owner)
        || req.from_owner == req.to_owner
        || req.transfer_reference.len() > 256
    {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ValidationErrorResponse {
                error: "owners must be non-empty, differ, and be at most 256 bytes".to_string(),
            }),
        ));
    }

    let normalized_hash = HashValidator::normalize(&req.document_hash);
    if let Err(err) = HashValidator::validate_sha256(&normalized_hash) {
        let (status, body) = map_validation_error(err);
        return Err((status, Json(body)));
    }

    if !is_valid_iso8601_date(&req.transfer_date) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ValidationErrorResponse {
                error: "transfer_date must be a valid ISO 8601 date".to_string(),
            }),
        ));
    }
    if is_future_transfer_date(&req.transfer_date) {
        return Err((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ValidationErrorResponse {
                error: "transfer_date must not be in the future".to_string(),
            }),
        ));
    }

    let verify_key = format!("stellar:verify:{}", normalized_hash);
    if let Ok(Some(verification)) = state.cache.get::<VerifyResponse>(&verify_key).await {
        if verification.revoked == Some(true) {
            return Err((
                StatusCode::CONFLICT,
                Json(ValidationErrorResponse {
                    error: "document hash has been revoked; cannot transfer".to_string(),
                }),
            ));
        }
    }

    // Only anchored documents can be transferred (issue #1670).
    if find_anchor(&state, &normalized_hash).await.is_none() {
        return Err((
            StatusCode::NOT_FOUND,
            Json(ValidationErrorResponse {
                error: "document hash has no anchor record; cannot transfer".to_string(),
            }),
        ));
    }

    let key = format!("transfer:{}", normalized_hash);

    // Read the history BEFORE touching the chain, so a Redis failure fails fast
    // with nothing written on-chain (issue #1669).
    let mut history: Vec<TransferRecord> = match state.cache.get(&key).await {
        Ok(Some(existing)) => existing,
        Ok(None) => Vec::new(),
        Err(e) => {
            warn!("Failed to read transfer history from cache: {}", e);
            state.metrics.increment_error_count();
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ValidationErrorResponse {
                    error: "failed to read transfer history".to_string(),
                }),
            ));
        }
    };

    // The sender must be the current owner, when there is one (issue #1670).
    if let Some(current) = history.last().map(|r| r.to_owner.clone()) {
        if current != req.from_owner {
            return Err((
                StatusCode::CONFLICT,
                Json(ValidationErrorResponse {
                    error: "from_owner is not the current owner of this document".to_string(),
                }),
            ));
        }
    }

    let transfer_hash = compute_transfer_hash(&req);
    let memo = build_transfer_memo(&transfer_hash);

    // Idempotent by transfer_hash: a retry of an already-recorded transfer
    // returns the original result without a second on-chain transaction.
    if history.iter().any(|r| r.transfer_hash == transfer_hash) {
        return Ok(Json(TransferResponse {
            transfer_hash,
            memo,
        }));
    }

    let anchor_account_id = state.anchor_account_id().map_err(|e| {
        warn!("Failed to derive anchor account id: {}", e);
        state.metrics.increment_error_count();
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ValidationErrorResponse {
                error: "failed to prepare transfer".to_string(),
            }),
        )
    })?;

    if let Err(e) = state
        .stellar
        .anchor_transfer(
            &normalized_hash,
            &transfer_hash,
            &anchor_account_id,
            &state.stellar_secret_key,
        )
        .await
    {
        warn!("Failed to anchor transfer on Stellar: {}", e);
        state.metrics.increment_error_count();
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ValidationErrorResponse {
                error: "failed to anchor transfer".to_string(),
            }),
        ));
    }

    let record = TransferRecord {
        document_hash: normalized_hash.clone(),
        from_owner: req.from_owner.clone(),
        to_owner: req.to_owner.clone(),
        transfer_date: req.transfer_date.clone(),
        transfer_reference: req.transfer_reference.clone(),
        transfer_hash: transfer_hash.clone(),
        memo: memo.clone(),
        anchored_at: Utc::now().to_rfc3339(),
    };

    history.push(record.clone());

    // Set a long but finite TTL (10 years) to keep an auditable history
    const TEN_YEARS_SECONDS: u64 = 60 * 60 * 24 * 365 * 10;
    if let Err(e) = state.cache.set(&key, &history, TEN_YEARS_SECONDS).await {
        warn!("Failed to persist transfer history: {}", e);
        state.metrics.increment_error_count();
        // The transfer IS on-chain; only the cache write failed. Report 202
        // rather than 500 so the client does not retry it as a new transfer.
        return Err((
            StatusCode::ACCEPTED,
            Json(ValidationErrorResponse {
                error: format!(
                    "transfer anchored on-chain (transfer_hash {}) but the history cache write failed; do not resubmit",
                    transfer_hash
                ),
            }),
        ));
    }

    let _ = state.cache.delete(&format!("history:{}", normalized_hash)).await;
    // Emit an audit event for the transfer (CT-39).
    record_audit_event(
        &state,
        "transfer",
        &record.document_hash,
        &req.from_owner,
        serde_json::json!({ "transfer_hash": transfer_hash.clone() }),
    )
    .await;

    // Fire webhooks so integrators can react to a completed transfer.
    webhook::dispatch(
        &state.webhook_urls,
        state.webhook_secret.as_deref(),
        "transfer",
        serde_json::json!({
            "document_hash": normalized_hash,
            "transfer_hash": transfer_hash.clone(),
        }),
    );

    Ok(Json(TransferResponse {
        transfer_hash,
        memo,
    }))
}

/// GET /transfer/:document_hash — retrieve transfer history for a document.
pub async fn get_transfer_history(
    State(state): State<AppState>,
    Path(document_hash): Path<String>,
) -> Result<Json<Vec<TransferRecord>>, StatusCode> {
    // Records are written under the normalized hash.
    let key = format!("transfer:{}", HashValidator::normalize(&document_hash));
    match state.cache.get::<Vec<TransferRecord>>(&key).await {
        Ok(Some(history)) => Ok(Json(history)),
        Ok(None) => Ok(Json(Vec::new())),
        Err(e) => {
            warn!("Failed to fetch transfer history from cache: {}", e);
            state.metrics.increment_error_count();
            Err(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}

// Verify document by POST
pub async fn verify_document(
    State(state): State<AppState>,
    Json(req): Json<VerifyRequest>,
) -> Response {
    let normalized_hash = HashValidator::normalize(&req.document_hash);
    if let Err(err) = HashValidator::validate_sha256(&normalized_hash) {
        let (status, body) = map_validation_error(err);
        return (status, Json(body)).into_response();
    }

    info!("Verifying document hash: {}", normalized_hash);
    state.metrics.increment_request_count();
    state.metrics.increment_route_count("verify");

    // Check cache first
    if let Ok(Some(cached)) = state.cache.get::<VerifyResponse>(&normalized_hash).await {
        info!("Cache hit for hash: {}", normalized_hash);
        state.metrics.increment_cache_hits();
        // A caller-supplied transaction_id must match the cached one too
        // (issue #1672), otherwise a hit would verify any transaction id.
        let tx_matches = match (&req.transaction_id, &cached.transaction_id) {
            (Some(want), Some(got)) => want == got,
            _ => true,
        };
        return Json(VerifyResponse {
            verified: cached.verified && tx_matches,
            cached: true,
            ..cached
        })
        .into_response();
    }

    state.metrics.increment_cache_misses();

    let anchor_account_id = match state.anchor_account_id() {
        Ok(id) => id,
        Err(e) => {
            warn!("Failed to derive anchor account id: {}", e);
            state.metrics.increment_error_count();
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    // Query Stellar blockchain
    let result = match state
        .stellar
        .verify_hash(&normalized_hash, &anchor_account_id)
        .await
    {
        Ok(verification) => verification,
        Err(e) => {
            warn!("Stellar query failed: {}", e);
            state.metrics.increment_error_count();
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    // A caller-supplied transaction_id must match the anchored one (issue #1436).
    let tx_matches = match (&req.transaction_id, &result.transaction_id) {
        (Some(want), Some(got)) => want == got,
        _ => true,
    };

    let response = VerifyResponse {
        verified: result.anchored && tx_matches,
        transaction_id: result.transaction_id,
        timestamp: result.timestamp,
        cached: false,
        revoked: Some(result.revoked),
        revoked_at: None,
    };

    // Cache positive results so repeat verifications skip Horizon (issue #1437).
    if response.verified {
        if let Err(e) = state.cache.set(&normalized_hash, &response, state.cache_verification_ttl).await {
            warn!("Failed to cache result for hash {}: {}", normalized_hash, e);
        }
    }

    Json(response).into_response()
}

// Verify document by GET with hash in path
pub async fn verify_document_by_hash(
    State(state): State<AppState>,
    Path(hash): Path<String>,
) -> Response {
    let req = VerifyRequest {
        document_hash: hash,
        transaction_id: None,
    };
    verify_document(State(state), Json(req)).await
}

// Verify document history by hash
pub async fn verify_document_history(
    State(state): State<AppState>,
    Path(hash): Path<String>,
) -> Response {
    let normalized_hash = HashValidator::normalize(&hash);
    if let Err(err) = HashValidator::validate_sha256(&normalized_hash) {
        let (status, body) = map_validation_error(err);
        return (status, Json(body)).into_response();
    }

    let cache_key = format!("history:{}", normalized_hash);
    let cached_transactions: Option<Vec<TransactionRecord>> = match state.cache.get(&cache_key).await {
        Ok(v) => v,
        Err(e) => {
            warn!("Failed to fetch history from cache: {}", e);
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
    };

    if let Some(transactions) = cached_transactions {
        let count = transactions.len();
        return Json(HistoryResponse {
            document_hash: normalized_hash,
            transactions,
            count,
            cached: true,
        })
        .into_response();
    }

    let account_id = match state.anchor_account_id() {
        Ok(id) => id,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let transactions = match state.stellar.get_hash_history(&normalized_hash, &account_id).await {
        Ok(entries) => entries
            .into_iter()
            .map(|e| TransactionRecord {
                transaction_id: e.transaction_hash,
                timestamp: chrono::DateTime::parse_from_rfc3339(&e.created_at)
                    .map(|dt| dt.timestamp())
                    .unwrap_or_default(),
                verified: true,
            })
            .collect::<Vec<_>>(),
        Err(_) => return StatusCode::BAD_GATEWAY.into_response(),
    };

    let ttl = if transactions.is_empty() { 60 } else { 300 };
    let _ = state.cache.set(&cache_key, &transactions, ttl).await;
    let count = transactions.len();

    Json(HistoryResponse {
        document_hash: normalized_hash,
        transactions,
        count,
        cached: false,
    })
    .into_response()
}

// Batch verify documents
pub async fn batch_verify_documents(
    State(state): State<AppState>,
    Json(req): Json<BatchVerifyRequest>,
) -> Response {
    // Validate batch size
    if req.hashes.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(ValidationErrorResponse {
                error: "hashes array cannot be empty".to_string(),
            }),
        )
            .into_response();
    }

    if req.hashes.len() > 50 {
        return (
            StatusCode::BAD_REQUEST,
            Json(ValidationErrorResponse {
                error: "batch size exceeds maximum of 50 hashes".to_string(),
            }),
        )
            .into_response();
    }

    info!("Batch verifying {} document hashes", req.hashes.len());
    state.metrics.increment_request_count();
    state.metrics.increment_route_count("verify_batch");

    // Process all hashes concurrently
    // De-duplicate so a repeated hash triggers one lookup (issue #1443).
    let mut seen = std::collections::HashSet::new();
    let verification_futures: Vec<_> = req
        .hashes
        .iter()
        .filter(|h| seen.insert(HashValidator::normalize(h.as_str())))
        .map(|hash| {
            let state = state.clone();
            let hash = hash.clone();

            async move { verify_single_hash(&state, hash).await }
        })
        .collect();

    let results = join_all(verification_futures).await;

    let verified_count = results.iter().filter(|item| item.verified).count();
    let failed_count = results.len() - verified_count;

    let response = BatchVerifyResponse {
        results,
        total: req.hashes.len(),
        verified_count,
        failed_count,
    };

    Json(response).into_response()
}

// Helper function to verify a single hash
async fn verify_single_hash(state: &AppState, hash: String) -> BatchVerifyItem {
    let normalized_hash = HashValidator::normalize(&hash);

    if let Err(err) = HashValidator::validate_sha256(&normalized_hash) {
        let error_msg = match err {
            HashValidationError::EmptyHash => "hash must not be empty".to_string(),
            HashValidationError::WrongLength { expected, actual } => format!(
                "hash has wrong length: expected {} characters, got {}",
                expected, actual
            ),
            HashValidationError::InvalidCharacter {
                position,
                character,
            } => format!(
                "hash contains invalid character '{}' at position {}",
                character, position
            ),
            HashValidationError::InvalidUtf8 => "hash contains invalid UTF-8 bytes".to_string(),
        };

        return BatchVerifyItem {
            hash,
            verified: false,
            transaction_id: None,
            timestamp: None,
            error: Some(error_msg),
        };
    }

    // Check cache first
    if let Ok(Some(cached)) = state.cache.get::<VerifyResponse>(&normalized_hash).await {
        info!("Cache hit for hash: {}", normalized_hash);
        state.metrics.increment_cache_hits();

        return BatchVerifyItem {
            hash,
            verified: cached.verified,
            transaction_id: cached.transaction_id,
            timestamp: cached.timestamp,
            error: None,
        };
    }

    state.metrics.increment_cache_misses();

    let anchor_account_id = match state.anchor_account_id() {
        Ok(id) => id,
        Err(e) => {
            warn!("Failed to derive anchor account id: {}", e);
            state.metrics.increment_error_count();

            return BatchVerifyItem {
                hash,
                verified: false,
                transaction_id: None,
                timestamp: None,
                error: Some("internal_error".to_string()),
            };
        }
    };

    // Query Stellar blockchain
    let result = match state
        .stellar
        .verify_hash(&normalized_hash, &anchor_account_id)
        .await
    {
        Ok(verification) => verification,
        Err(e) => {
            warn!("Stellar query failed for hash {}: {}", normalized_hash, e);
            state.metrics.increment_error_count();

            return BatchVerifyItem {
                hash,
                verified: false,
                transaction_id: None,
                timestamp: None,
                error: Some("upstream_unavailable".to_string()),
            };
        }
    };

    // Cache the result
    let cache_response = VerifyResponse {
        verified: result.anchored,
        transaction_id: result.transaction_id.clone(),
        timestamp: result.timestamp,
        cached: false,
        // Carry the revocation flag through the batch cache as well; this key
        // is the same one the single-hash verify path reads, so dropping it
        // here would let a batch verify erase the distinction (#1378).
        revoked: Some(result.revoked),
        revoked_at: None,
    };

    if let Err(e) = state
        .cache
        .set(&normalized_hash, &cache_response, state.cache_verification_ttl)
        .await
    {
        warn!("Failed to cache result for hash {}: {}", normalized_hash, e);
    }

    BatchVerifyItem {
        hash,
        verified: result.anchored,
        transaction_id: result.transaction_id,
        timestamp: result.timestamp,
        error: None,
    }
}

/// POST /submit — anchor a document hash to Stellar using a ManageData operation.
///
/// Request body: `{ document_hash, document_id, submitter }`
///
/// On success returns `{ success: true, transaction_id, anchored_at }`.
/// Duplicate submissions return the cached result with `200 OK` (idempotent).
pub async fn submit_document(
    State(state): State<AppState>,
    Json(req): Json<SubmitRequest>,
) -> Response {
    let normalized_hash = HashValidator::normalize(&req.document_hash);
    if let Err(err) = HashValidator::validate_sha256(&normalized_hash) {
        let (status, body) = map_validation_error(err);
        return (status, Json(body)).into_response();
    }

    if !is_valid_actor(&req.submitter) {
        return (
            StatusCode::BAD_REQUEST,
            Json(ValidationErrorResponse {
                error: "submitter must be 1-128 characters of [A-Za-z0-9-_@:]".to_string(),
            }),
        )
            .into_response();
    }

    let cache_key = format!("stellar:verify:{}", normalized_hash);

    // Idempotency check — return cached anchor result if it exists.
    if let Ok(Some(cached)) = state.cache.get::<SubmitResponse>(&cache_key).await {
        info!(
            "Cache hit for submit: returning existing anchor for {}",
            normalized_hash
        );
        return Json(cached).into_response();
    }

    // A revoked hash must never be re-anchored (issue #1427).
    if let Ok(Some(existing)) = state.cache.get::<VerifyResponse>(&cache_key).await {
        if existing.revoked == Some(true) {
            return (
                StatusCode::CONFLICT,
                Json(ValidationErrorResponse {
                    error: "document hash has been revoked; cannot submit".to_string(),
                }),
            )
                .into_response();
        }
    }

    // The cache entry above may be missing (eviction, flush, a new Redis)
    // for a hash that is already anchored on chain. Check the chain before
    // paying another fee and emitting another submit event/webhook for a
    // document that is already anchored (issue #1826).
    if let Ok(account) = state.anchor_account_id() {
        if let Ok(record) = state.stellar.verify_hash(&normalized_hash, &account).await {
            if record.anchored {
                let response = SubmitResponse {
                    success: true,
                    transaction_id: None,
                    anchored_at: None,
                    error: None,
                    already_anchored: Some(true),
                };
                const ANCHOR_CACHE_TTL: u64 = 60 * 60 * 24 * 365; // 1 year
                if let Err(e) = state.cache.set(&cache_key, &response, ANCHOR_CACHE_TTL).await {
                    warn!("Failed to re-cache existing anchor for {}: {}", normalized_hash, e);
                }
                info!(
                    "Chain already has an anchor for {} (cache miss) — skipping re-submit",
                    normalized_hash
                );
                return Json(response).into_response();
            }
        }
    }

    // Two concurrent submits of the SAME hash both pass the checks above as a
    // cache miss. Let only one actually anchor; the other waits for it to
    // finish and returns its cached result (issue #1828).
    {
        let mut inflight = submit_inflight().lock().await;
        if inflight.contains(&normalized_hash) {
            drop(inflight);
            for _ in 0..100 {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                if let Ok(Some(cached)) = state.cache.get::<SubmitResponse>(&cache_key).await {
                    return Json(cached).into_response();
                }
            }
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(SubmitResponse {
                    success: false,
                    transaction_id: None,
                    anchored_at: None,
                    error: Some(
                        "anchor already in progress for this hash; try again".to_string(),
                    ),
                    already_anchored: None,
                }),
            )
                .into_response();
        }
        inflight.insert(normalized_hash.clone());
    }

    info!(
        "Anchoring document hash {} submitted by {}",
        normalized_hash, req.submitter
    );
    state.metrics.increment_request_count();
    state.metrics.increment_route_count("submit");

    let anchor_result = state
        .stellar
        .anchor_hash(&normalized_hash, &req.submitter, &state.stellar_secret_key)
        .await;
    submit_inflight().lock().await.remove(&normalized_hash);

    match anchor_result {
        Ok(result) => {
            let response = SubmitResponse {
                success: true,
                transaction_id: Some(result.tx_hash.clone()),
                anchored_at: Some(result.anchored_at),
                error: None,
                already_anchored: None,
            };

            // Cache the result so duplicate submissions get a fast 200.
            const ANCHOR_CACHE_TTL: u64 = 60 * 60 * 24 * 365; // 1 year
            if let Err(e) = state
                .cache
                .set(&cache_key, &response, ANCHOR_CACHE_TTL)
                .await
            {
                warn!(
                    "Failed to cache anchor result for {}: {}",
                    normalized_hash, e
                );
            }

            info!(
                "Document hash {} anchored in ledger {} (tx: {})",
                normalized_hash, result.ledger, result.tx_hash
            );

            let _ = state.cache.delete(&format!("history:{}", normalized_hash)).await;
            // Emit an audit event for the submission (CT-39).
            record_audit_event(
                &state,
                "submit",
                &normalized_hash,
                &req.submitter,
                serde_json::json!({ "transaction_id": result.tx_hash.clone() }),
            )
            .await;

            // Fire webhooks so integrators can react to a successful anchor.
            webhook::dispatch(
                &state.webhook_urls,
                state.webhook_secret.as_deref(),
                "submit",
                serde_json::json!({
                    "document_hash": normalized_hash,
                    "transaction_id": result.tx_hash,
                }),
            );

            Json(response).into_response()
        }
        Err(e) => {
            warn!("Stellar anchor failed for {}: {}", normalized_hash, e);
            state.metrics.increment_error_count();
            (
                StatusCode::BAD_GATEWAY,
                Json(SubmitResponse {
                    success: false,
                    transaction_id: None,
                    anchored_at: None,
                    error: Some("failed to anchor document".to_string()),
                    already_anchored: None,
                }),
            )
                .into_response()
        }
    }
}

/// POST /revoke — record a document revocation on Stellar.
///
/// Writes a `ManageData` entry with key `"revoked_" + hash[:56]` and
/// value `{ revokedAt, reason }` as bytes.  The original `doc_` entry is
/// preserved so audit history remains intact.
///
/// After a successful on-chain revocation the Redis cache entry for
/// `stellar:verify:{hash}` is updated so that subsequent `GET /verify/:hash`
/// calls return `{ verified: true, revoked: true, revokedAt }`.
///
/// Returns `404` if the hash has no prior anchor record.
pub async fn revoke_document(
    State(state): State<AppState>,
    Json(req): Json<RevokeRequest>,
) -> Response {
    let normalized_hash = HashValidator::normalize(&req.document_hash);
    if let Err(err) = HashValidator::validate_sha256(&normalized_hash) {
        let (status, body) = map_validation_error(err);
        return (status, Json(body)).into_response();
    }

    if !is_valid_actor(&req.revoked_by) {
        return (
            StatusCode::BAD_REQUEST,
            Json(ValidationErrorResponse {
                error: "revoked_by must be 1-128 characters of [A-Za-z0-9-_@:]".to_string(),
            }),
        )
            .into_response();
    }

    let reason = req.reason.trim();
    if reason.is_empty() || reason.len() > 256 || !reason.chars().all(|c| !c.is_control()) {
        return (
            StatusCode::BAD_REQUEST,
            Json(ValidationErrorResponse {
                error: "reason must be 1-256 printable characters".to_string(),
            }),
        )
            .into_response();
    }

    let anchor_key = format!("stellar:verify:{}", normalized_hash);

    if let Ok(Some(verification)) = state.cache.get::<VerifyResponse>(&anchor_key).await {
        if verification.revoked == Some(true) {
            return (
                StatusCode::CONFLICT,
                Json(ValidationErrorResponse {
                    error: "document hash is already revoked; cannot revoke again".to_string(),
                }),
            )
                .into_response();
        }
    }

    // Ensure the document was previously anchored before revoking. Redis is
    // only a cache, so fall back to the chain (issue #1671).
    let Some(anchored_tx) = find_anchor(&state, &normalized_hash).await else {
        return (
            StatusCode::NOT_FOUND,
            Json(ValidationErrorResponse {
                error: "document hash has no prior anchor record; cannot revoke".to_string(),
            }),
        )
            .into_response();
    };

    info!(
        "Revoking document hash {} (revoked_by: {})",
        normalized_hash, req.revoked_by
    );
    state.metrics.increment_request_count();
    state.metrics.increment_route_count("revoke");

    let revoked_at = Utc::now().timestamp();

    // Build the revocation payload stored as ManageData value.
    let revocation_record = serde_json::json!({
        "revokedAt": Utc::now().to_rfc3339(),
        "reason": reason,
        "revokedBy": req.revoked_by,
    })
    .to_string();
    // ManageData values are capped at 64 bytes, so only a compact digest goes
    // on-chain; the full record is kept in the audit event below (issue #1665).
    let revocation_value = stellar::build_revocation_value(revoked_at, &revocation_record);

    // Use stellar.rs anchor_hash logic directly — we build a new ManageData tx
    // with the revocation key.
    match state
        .stellar
        .anchor_revocation(
            &normalized_hash,
            &revocation_value,
            &req.revoked_by,
            &state.stellar_secret_key,
        )
        .await
    {
        Ok(result) => {
            // Update the cached verify entry to reflect revocation.
            let updated_verify = VerifyResponse {
                verified: true,
                transaction_id: anchored_tx,
                timestamp: Some(revoked_at),
                cached: false,
                revoked: Some(true),
                revoked_at: Some(revoked_at),
            };
            const REVOKE_CACHE_TTL: u64 = 60 * 60 * 24 * 365;
            if let Err(e) = state
                .cache
                .set(&anchor_key, &updated_verify, REVOKE_CACHE_TTL)
                .await
            {
                warn!("Failed to update cache after revocation: {}", e);
            }

            // Drop the plain-hash verify entry so it cannot serve a stale "verified".
            let _ = state.cache.delete(&normalized_hash).await;

            info!(
                "Document {} revoked in ledger {} (tx: {})",
                normalized_hash, result.ledger, result.tx_hash
            );

            let _ = state.cache.delete(&format!("history:{}", normalized_hash)).await;
            // Emit an audit event for the revocation (CT-39).
            record_audit_event(
                &state,
                "revoke",
                &normalized_hash,
                &req.revoked_by,
                serde_json::json!({
                    "transaction_id": result.tx_hash.clone(),
                    "revocation": revocation_record,
                }),
            )
            .await;

            // Fire webhooks so integrators can react to a revocation.
            webhook::dispatch(
                &state.webhook_urls,
                state.webhook_secret.as_deref(),
                "revoke",
                serde_json::json!({
                    "document_hash": normalized_hash,
                    "transaction_id": result.tx_hash.clone(),
                }),
            );

            Json(RevokeResponse {
                transaction_id: result.tx_hash,
                revoked_at,
                revoked: true,
            })
            .into_response()
        }
        Err(e) => {
            warn!("Revocation failed for {}: {}", normalized_hash, e);
            state.metrics.increment_error_count();
            (
                StatusCode::BAD_GATEWAY,
                Json(ValidationErrorResponse {
                    error: "failed to record revocation".to_string(),
                }),
            )
                .into_response()
        }
    }
}

/// Calculates Levenshtein distance between two strings
pub fn levenshtein_distance(s1: &str, s2: &str) -> usize {
    let len1 = s1.len();
    let len2 = s2.len();
    let mut matrix = vec![vec![0; len2 + 1]; len1 + 1];

    for (i, row) in matrix.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, cell) in matrix[0].iter_mut().enumerate() {
        *cell = j;
    }

    for (i, c1) in s1.chars().enumerate() {
        for (j, c2) in s2.chars().enumerate() {
            let cost = if c1 == c2 { 0 } else { 1 };
            matrix[i + 1][j + 1] = std::cmp::min(
                std::cmp::min(matrix[i][j + 1] + 1, matrix[i + 1][j] + 1),
                matrix[i][j] + cost,
            );
        }
    }

    matrix[len1][len2]
}

/// Normalizes Levenshtein distance to similarity score (0-1)
pub fn levenshtein_similarity(s1: &str, s2: &str) -> f64 {
    let distance = levenshtein_distance(s1, s2) as f64;
    let max_len = s1.len().max(s2.len()) as f64;
    if max_len == 0.0 {
        return 1.0;
    }
    1.0 - (distance / max_len)
}

/// Tokenizes text and calculates term frequencies
fn tokenize(text: &str) -> HashMap<String, usize> {
    let mut frequencies = HashMap::new();
    let lowercased = text.to_lowercase();
    let words: Vec<&str> = lowercased
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();

    for word in words {
        *frequencies.entry(word.to_string()).or_insert(0) += 1;
    }
    frequencies
}

/// Calculates cosine similarity between two documents
pub fn cosine_similarity(doc1: &str, doc2: &str) -> f64 {
    let freq1 = tokenize(doc1);
    let freq2 = tokenize(doc2);

    if freq1.is_empty() || freq2.is_empty() {
        return 0.0;
    }

    let mut dot_product = 0.0;
    for (word, count1) in &freq1 {
        if let Some(&count2) = freq2.get(word) {
            dot_product += (*count1 as f64) * (count2 as f64);
        }
    }

    let magnitude1: f64 = freq1
        .values()
        .map(|c| (*c as f64).powi(2))
        .sum::<f64>()
        .sqrt();
    let magnitude2: f64 = freq2
        .values()
        .map(|c| (*c as f64).powi(2))
        .sum::<f64>()
        .sqrt();

    if magnitude1 == 0.0 || magnitude2 == 0.0 {
        return 0.0;
    }

    dot_product / (magnitude1 * magnitude2)
}

/// Document similarity result
#[derive(Debug, Clone)]
pub struct SimilarityResult {
    pub doc1: String,
    pub doc2: String,
    pub cosine: f64,
    pub levenshtein: f64,
    pub combined: f64,
}

/// Compares two documents and returns similarity scores
pub fn compare_documents(doc1: &str, doc2: &str) -> SimilarityResult {
    let cosine = cosine_similarity(doc1, doc2);
    let levenshtein = levenshtein_similarity(doc1, doc2);
    let combined = (cosine + levenshtein) / 2.0;

    SimilarityResult {
        doc1: doc1.to_string(),
        doc2: doc2.to_string(),
        cosine,
        levenshtein,
        combined,
    }
}

/// Batch comparison of documents against a reference
pub fn batch_compare(reference: &str, documents: &[&str]) -> Vec<SimilarityResult> {
    documents
        .iter()
        .map(|doc| compare_documents(reference, doc))
        .collect()
}

/// Finds duplicate documents above threshold
pub fn find_duplicates(documents: &[&str], threshold: f64) -> Vec<(usize, usize, f64)> {
    let mut duplicates = Vec::new();
    for i in 0..documents.len() {
        for j in (i + 1)..documents.len() {
            let similarity = compare_documents(documents[i], documents[j]).combined;
            if similarity >= threshold {
                duplicates.push((i, j, similarity));
            }
        }
    }
    duplicates.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap());
    duplicates
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn test_levenshtein_identical() {
        assert_eq!(levenshtein_distance("hello", "hello"), 0);
    }

    #[test]
    fn test_levenshtein_different() {
        assert_eq!(levenshtein_distance("kitten", "sitting"), 3);
    }

    #[test]
    fn test_levenshtein_similarity() {
        let sim = levenshtein_similarity("hello", "hello");
        assert!(sim >= 0.99);
    }

    #[test]
    fn test_cosine_identical() {
        let sim = cosine_similarity("hello world", "hello world");
        assert!((sim - 1.0).abs() < 0.001);
    }

    #[test]
    fn test_cosine_different() {
        let sim = cosine_similarity("hello world", "goodbye world");
        assert!(sim > 0.0 && sim < 1.0);
    }

    #[test]
    fn test_compare_documents() {
        let result = compare_documents("the quick brown fox", "the quick brown fox");
        assert!(result.combined >= 0.99);
    }

    #[test]
    fn test_batch_compare() {
        let ref_doc = "hello world";
        let docs = vec!["hello world", "hello there", "goodbye"];
        let results = batch_compare(ref_doc, &docs);
        assert_eq!(results.len(), 3);
        assert!(results[0].combined > results[2].combined);
    }

    #[test]
    fn test_find_duplicates() {
        let docs = vec![
            "the quick brown fox jumps",
            "the quick brown fox jumps",
            "completely different text",
        ];
        let duplicates = find_duplicates(&docs, 0.8);
        assert!(!duplicates.is_empty());
        assert_eq!(duplicates[0].0, 0);
        assert_eq!(duplicates[0].1, 1);
    }

    #[test]
    fn test_transfer_hash_deterministic() {
        let req = TransferRequest {
            document_hash: "doc123".to_string(),
            from_owner: "Alice".to_string(),
            to_owner: "Bob".to_string(),
            transfer_date: "2025-01-01".to_string(),
            transfer_reference: "REF-1".to_string(),
        };

        let h1 = compute_transfer_hash(&req);
        let h2 = compute_transfer_hash(&req);

        assert_eq!(h1, h2);
    }

    #[test]
    fn test_transfer_hash_changes_with_input() {
        let base = TransferRequest {
            document_hash: "doc123".to_string(),
            from_owner: "Alice".to_string(),
            to_owner: "Bob".to_string(),
            transfer_date: "2025-01-01".to_string(),
            transfer_reference: "REF-1".to_string(),
        };

        let mut modified = base.clone();
        modified.to_owner = "Charlie".to_string();

        let h1 = compute_transfer_hash(&base);
        let h2 = compute_transfer_hash(&modified);

        assert_ne!(h1, h2);
    }

    #[test]
    fn test_iso8601_date_validation() {
        assert!(is_valid_iso8601_date("2025-12-31"));
        assert!(!is_valid_iso8601_date("2025-13-01"));
        assert!(!is_valid_iso8601_date("not-a-date"));
    }

    #[test]
    fn test_batch_verify_request_validation() {
        // Test empty batch
        let empty_request = BatchVerifyRequest { hashes: vec![] };
        assert!(empty_request.hashes.is_empty());

        // Test valid batch size
        let mut valid_hashes = Vec::new();
        for i in 0..10 {
            valid_hashes.push(format!("{:064x}", i));
        }
        let valid_request = BatchVerifyRequest {
            hashes: valid_hashes,
        };
        assert!(!valid_request.hashes.is_empty());
        assert!(valid_request.hashes.len() <= 50);

        // Test batch size exceeding limit
        let mut too_many_hashes = Vec::new();
        for i in 0..51 {
            too_many_hashes.push(format!("{:064x}", i));
        }
        let oversized_request = BatchVerifyRequest {
            hashes: too_many_hashes,
        };
        assert!(oversized_request.hashes.len() > 50);
    }

    #[test]
    fn test_batch_verify_response_structure() {
        let results = vec![
            BatchVerifyItem {
                hash: "hash1".to_string(),
                verified: true,
                transaction_id: Some("tx1".to_string()),
                timestamp: Some(1234567890),
                error: None,
            },
            BatchVerifyItem {
                hash: "hash2".to_string(),
                verified: false,
                transaction_id: None,
                timestamp: None,
                error: Some("verification failed".to_string()),
            },
        ];

        let response = BatchVerifyResponse {
            total: results.len(),
            verified_count: 1,
            failed_count: 1,
            results,
        };

        assert_eq!(response.total, 2);
        assert_eq!(response.verified_count, 1);
        assert_eq!(response.failed_count, 1);
        assert_eq!(response.results.len(), 2);

        // Verify first item
        assert_eq!(response.results[0].hash, "hash1");
        assert!(response.results[0].verified);
        assert_eq!(response.results[0].transaction_id, Some("tx1".to_string()));
        assert_eq!(response.results[0].timestamp, Some(1234567890));
        assert_eq!(response.results[0].error, None);

        // Verify second item
        assert_eq!(response.results[1].hash, "hash2");
        assert!(!response.results[1].verified);
        assert_eq!(response.results[1].transaction_id, None);
        assert_eq!(response.results[1].timestamp, None);
        assert_eq!(
            response.results[1].error,
            Some("verification failed".to_string())
        );
    }

    #[test]
    fn test_batch_verify_item_creation() {
        let item = BatchVerifyItem {
            hash: "test_hash".to_string(),
            verified: true,
            transaction_id: Some("transaction_123".to_string()),
            timestamp: Some(1640995200), // 2022-01-01 00:00:00 UTC
            error: None,
        };

        assert_eq!(item.hash, "test_hash");
        assert!(item.verified);
        assert_eq!(item.transaction_id, Some("transaction_123".to_string()));
        assert_eq!(item.timestamp, Some(1640995200));
        assert_eq!(item.error, None);
    }

    #[test]
    fn test_batch_verify_item_with_error() {
        let item = BatchVerifyItem {
            hash: "invalid_hash".to_string(),
            verified: false,
            transaction_id: None,
            timestamp: None,
            error: Some("invalid hash format".to_string()),
        };

        assert_eq!(item.hash, "invalid_hash");
        assert!(!item.verified);
        assert_eq!(item.transaction_id, None);
        assert_eq!(item.timestamp, None);
        assert_eq!(item.error, Some("invalid hash format".to_string()));
    }
}

#[cfg(test)]
mod metrics_auth_tests {
    use super::constant_time_eq;

    #[test]
    fn equal_slices_match() {
        assert!(constant_time_eq(b"super-secret", b"super-secret"));
    }

    #[test]
    fn different_values_do_not_match() {
        assert!(!constant_time_eq(b"super-secret", b"super-secrez"));
        assert!(!constant_time_eq(b"super-secret", b"different"));
    }

    #[test]
    fn different_lengths_do_not_match() {
        assert!(!constant_time_eq(b"short", b"short-and-longer"));
        assert!(!constant_time_eq(b"", b"non-empty"));
    }
}
