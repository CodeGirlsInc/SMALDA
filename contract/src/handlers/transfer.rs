use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use chrono::{NaiveDate, Utc};
use sha2::{Digest, Sha256};
use tracing::warn;

use crate::hash_validator::HashValidator;
use crate::{
    AppState, TransferRecord, TransferRequest, TransferResponse, ValidationErrorResponse,
    VerifyResponse,
};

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
pub(crate) fn is_valid_iso8601_date(date: &str) -> bool {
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
        let (status, body) = crate::map_validation_error(err);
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
    if crate::find_anchor(&state, &normalized_hash).await.is_none() {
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

    let _ = state
        .cache
        .delete(&format!("history:{}", normalized_hash))
        .await;
    // Emit an audit event for the transfer (CT-39).
    crate::record_audit_event(
        &state,
        "transfer",
        &record.document_hash,
        &req.from_owner,
        serde_json::json!({ "transfer_hash": transfer_hash.clone() }),
    )
    .await;

    // Fire webhooks so integrators can react to a completed transfer.
    crate::webhook::dispatch(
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
