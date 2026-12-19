//! HTTP route composition for the verifier service.
//!
//! This module maps URL paths and HTTP methods to handlers. Handler behavior
//! lives in `handlers/`, shared state in `lib.rs`, and service-level metrics
//! in `metrics.rs`. Liveness and readiness probes (`/v1/health/live`,
//! `/v1/health/ready`) live in `health.rs`.
//! `/v1` is the canonical API prefix; unprefixed routes remain compatibility
//! aliases for existing clients.

use axum::{
    extract::DefaultBodyLimit,
    routing::{get, post},
    Router,
};
use tower::ServiceBuilder;
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::trace::TraceLayer;

use crate::{
    audit_log_handler, batch_verify_documents, enforce_rate_limit, get_transfer_history, health_check, metrics_handler,
    record_transfer, require_metrics_auth, require_write_auth, revoke_document, submit_document, verify_document,
    verify_document_by_hash, verify_document_history, AppState, REQUEST_ID_HEADER,
};
use crate::module::ownership_chain::{chain_handler, current_owner_handler};

/// Largest accepted `POST /submit` body (#1377).
///
/// A submit payload is three short strings, so 64 KiB is already generous.
/// Capping it makes the limit explicit and guarantees axum rejects an oversized
/// body with `413 Payload Too Large` before it is buffered into memory, rather
/// than letting an unbounded request exhaust the process.
pub const MAX_SUBMIT_BODY_BYTES: usize = 64 * 1024;

pub fn app(state: AppState) -> Router {
    let request_id_header = axum::http::HeaderName::from_static(REQUEST_ID_HEADER);
    let span_header = request_id_header.clone();

    Router::new()
        .nest(
            "/v1",
            Router::new()
                .route("/health", get(health_check))
                .route("/health/live", get(crate::health::health_live))
                .route("/health/ready", get(crate::health::health_ready))
                .route(
                    "/metrics",
                    get(metrics_handler).layer(axum::middleware::from_fn_with_state(
                        state.clone(),
                        require_metrics_auth,
                    )),
                )
                .route("/audit", get(audit_log_handler))
                .route("/verify", post(verify_document).layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)))
                .route("/verify/batch", post(batch_verify_documents).layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)))
                .route("/verify/:hash", get(verify_document_by_hash))
                .route("/verify/:hash/history", get(verify_document_history))
                .route(
                    "/submit",
                    post(submit_document)
                        .layer::<_, std::convert::Infallible>(axum::middleware::from_fn_with_state(
                            state.clone(),
                            require_write_auth,
                        ))
                        .layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)),
                )
                .route(
                    "/revoke",
                    post(revoke_document)
                        .layer::<_, std::convert::Infallible>(axum::middleware::from_fn_with_state(
                            state.clone(),
                            require_write_auth,
                        ))
                        .layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)),
                )
                .route(
                    "/transfer",
                    post(record_transfer)
                        .layer::<_, std::convert::Infallible>(axum::middleware::from_fn_with_state(
                            state.clone(),
                            require_write_auth,
                        ))
                        .layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)),
                )
                .route("/transfer/:document_hash", get(get_transfer_history))
                .route("/module/network", get(crate::module::network::network_handler))
                .route("/module/chain/:document_hash", get(chain_handler))
                .route("/module/owner/:document_hash", get(current_owner_handler)),
        )
        .route("/health", get(health_check))
        .route("/health/live", get(crate::health::health_live))
        .route("/health/ready", get(crate::health::health_ready))
        .route(
            "/metrics",
            get(metrics_handler).layer(axum::middleware::from_fn_with_state(
                state.clone(),
                require_metrics_auth,
            )),
        )
        .route("/audit", get(audit_log_handler))
        .route("/verify", post(verify_document).layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)))
        .route("/verify/batch", post(batch_verify_documents).layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)))
        .route("/verify/:hash", get(verify_document_by_hash))
        .route("/verify/:hash/history", get(verify_document_history))
        .route(
            "/submit",
            post(submit_document)
                .layer::<_, std::convert::Infallible>(axum::middleware::from_fn_with_state(
                    state.clone(),
                    require_write_auth,
                ))
                .layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)),
        )
        .route(
            "/revoke",
            post(revoke_document)
                .layer::<_, std::convert::Infallible>(axum::middleware::from_fn_with_state(
                    state.clone(),
                    require_write_auth,
                ))
                .layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)),
        )
        .route(
            "/transfer",
            post(record_transfer)
                .layer::<_, std::convert::Infallible>(axum::middleware::from_fn_with_state(
                    state.clone(),
                    require_write_auth,
                ))
                .layer(DefaultBodyLimit::max(MAX_SUBMIT_BODY_BYTES)),
        )
        .route("/transfer/:document_hash", get(get_transfer_history))
        .route("/module/network", get(crate::module::network::network_handler))
        .route("/module/chain/:document_hash", get(chain_handler))
        .route("/module/owner/:document_hash", get(current_owner_handler))
        .layer(
            ServiceBuilder::new()
                // Honor an inbound X-Request-Id; generate one only when absent.
                .layer(SetRequestIdLayer::new(
                    request_id_header.clone(),
                    MakeRequestUuid,
                ))
                .layer(
                    TraceLayer::new_for_http().make_span_with(
                        move |request: &axum::http::Request<_>| {
                            let request_id = request
                                .headers()
                                .get(&span_header)
                                .and_then(|value| value.to_str().ok())
                                .unwrap_or("unknown");

                            tracing::info_span!(
                                "http_request",
                                method = %request.method(),
                                path = %request.uri().path(),
                                request_id = %request_id,
                            )
                        },
                    ),
                )
                .layer(PropagateRequestIdLayer::new(request_id_header)),
        )
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            enforce_rate_limit,
        ))
        .with_state(state)
}
