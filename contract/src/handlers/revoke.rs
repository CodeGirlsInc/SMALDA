use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use chrono::Utc;
use tracing::{info, warn};

use crate::hash_validator::HashValidator;
use crate::{AppState, RevokeRequest, RevokeResponse, ValidationErrorResponse, VerifyResponse};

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
        let (status, body) = crate::map_validation_error(err);
        return (status, Json(body)).into_response();
    }

    if !crate::is_valid_actor(&req.revoked_by) {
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
    let Some(anchored_tx) = crate::find_anchor(&state, &normalized_hash).await else {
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
    let revocation_value = crate::stellar::build_revocation_value(revoked_at, &revocation_record);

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

            let _ = state
                .cache
                .delete(&format!("history:{}", normalized_hash))
                .await;
            // Emit an audit event for the revocation (CT-39).
            crate::record_audit_event(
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
            crate::webhook::dispatch(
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
