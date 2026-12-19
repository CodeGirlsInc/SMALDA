//! Concurrent submits of the same document hash (#1389, #1828).
//!
//! The previous version of this test defined its own `submit(store, hash)`
//! toy model and never imported `stellar_doc_verifier`, so it passed
//! regardless of what the real `/submit` handler did. This fires two real
//! concurrent `POST /submit` requests at the actual router (axum-test) with
//! Horizon stubbed via httpmock, and asserts the handler submits to Stellar
//! exactly once.

use axum_test::TestServer;
use httpmock::prelude::*;
use std::sync::Arc;
use stellar_doc_verifier::app;
use stellar_doc_verifier::cache::{CacheBackend, InMemoryCache};
use stellar_doc_verifier::metrics::MetricsRegistry;
use stellar_doc_verifier::rate_limit::build_rate_limiter;
use stellar_doc_verifier::stellar::StellarClient;
use stellar_doc_verifier::AppState;

const SECRET: &str = "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

fn valid_hash() -> String {
    "c".repeat(64)
}

fn test_state(horizon_url: &str) -> AppState {
    AppState {
        stellar: Arc::new(StellarClient::new(horizon_url)),
        cache: Arc::new(CacheBackend::InMemory(InMemoryCache::new())),
        metrics: Arc::new(MetricsRegistry::new()),
        stellar_secret_key: SECRET.to_string(),
        rate_limiter: build_rate_limiter(1000, 1000),
        submit_rate_limiter: build_rate_limiter(1000, 1000),
        webhook_urls: Vec::new(),
        webhook_secret: None,
        metrics_token: None,
        write_api_token: None,
        audit_token: None,
        stellar_anchor_account: None,
        read_only: false,
        cache_verification_ttl: 3600,
    }
}

fn submit_body(hash: &str) -> serde_json::Value {
    serde_json::json!({
        "document_hash": hash,
        "document_id": "doc-concurrent-1",
        "submitter": "submitter1",
    })
}

#[tokio::test]
async fn concurrent_submits_of_the_same_hash_only_anchor_once() {
    let mock_server = MockServer::start();

    mock_server.mock(|when, then| {
        when.method(GET).path("/accounts/submitter1");
        then.status(200).json_body(serde_json::json!({
            "sequence": "1",
            "data": {}
        }));
    });
    let submit_mock = mock_server.mock(|when, then| {
        when.method(POST).path("/transactions");
        then.status(200).json_body(serde_json::json!({
            "hash": "txhash-concurrent-1",
            "ledger": 1,
            "created_at": "2025-01-01T00:00:00Z"
        }));
    });

    let state = test_state(&mock_server.url("/"));
    let hash = valid_hash();

    // Same AppState (shared cache + shared StellarClient) behind two
    // in-process servers, so this exercises the real handler's concurrency
    // guard rather than two independent processes.
    let server_a = TestServer::new(app(state.clone())).unwrap();
    let server_b = TestServer::new(app(state.clone())).unwrap();

    let hash_a = hash.clone();
    let hash_b = hash.clone();
    let (resp_a, resp_b) = tokio::join!(
        async move { server_a.post("/submit").json(&submit_body(&hash_a)).await },
        async move { server_b.post("/submit").json(&submit_body(&hash_b)).await },
    );

    assert!(resp_a.status_code().is_success(), "first submit should succeed");
    assert!(resp_b.status_code().is_success(), "second submit should succeed (served from cache)");

    // The real fix: exactly one Stellar submission for two concurrent
    // submits of the same hash. This fails against the unfixed handler,
    // which would race and submit twice.
    submit_mock.assert_hits(1);
}
