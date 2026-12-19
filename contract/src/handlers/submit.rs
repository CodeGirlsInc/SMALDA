use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use tracing::{info, warn};

use crate::hash_validator::HashValidator;
use crate::{AppState, SubmitRequest, SubmitResponse, ValidationErrorResponse, VerifyResponse};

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
        let (status, body) = crate::map_validation_error(err);
        return (status, Json(body)).into_response();
    }

    if !crate::is_valid_actor(&req.submitter) {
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
                if let Err(e) = state
                    .cache
                    .set(&cache_key, &response, ANCHOR_CACHE_TTL)
                    .await
                {
                    warn!(
                        "Failed to re-cache existing anchor for {}: {}",
                        normalized_hash, e
                    );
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
        let mut inflight = crate::submit_inflight().lock().await;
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
                    error: Some("anchor already in progress for this hash; try again".to_string()),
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
    crate::submit_inflight()
        .lock()
        .await
        .remove(&normalized_hash);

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

            let _ = state
                .cache
                .delete(&format!("history:{}", normalized_hash))
                .await;
            // Emit an audit event for the submission (CT-39).
            crate::record_audit_event(
                &state,
                "submit",
                &normalized_hash,
                &req.submitter,
                serde_json::json!({ "transaction_id": result.tx_hash.clone() }),
            )
            .await;

            // Fire webhooks so integrators can react to a successful anchor.
            crate::webhook::dispatch(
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
