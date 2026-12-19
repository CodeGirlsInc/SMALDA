use axum::{routing::get, Router};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use stellar_doc_verifier::serve_with_shutdown_timeout;
use tokio::net::TcpListener;
use tokio::sync::Notify;

/// Exercises the actual drain/timeout race `main.rs` runs (`serve_with_shutdown_timeout`,
/// issue #1829) instead of re-implementing an equivalent one against a toy
/// router: fires the shutdown signal mid-request and asserts the in-flight
/// request still completes, because the timeout clock only starts once the
/// signal arrives.
///
/// Two `Notify`s mirror what `main.rs` does: `shutdown_trigger` stands in for
/// the OS signal (ctrl_c/SIGTERM) that `with_graceful_shutdown`'s future
/// awaits directly, and that future then fires `timeout_clock` — the signal
/// `serve_with_shutdown_timeout` races its timeout against. A single
/// `Notify::notify_one` only wakes one waiter, so these must stay separate.
#[tokio::test]
async fn in_flight_request_completes_during_graceful_shutdown() {
    let app = Router::new().route(
        "/slow",
        get(|| async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            "done"
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();

    let shutdown_trigger = Arc::new(Notify::new());
    let shutdown_trigger_for_server = shutdown_trigger.clone();
    let timeout_clock = Arc::new(Notify::new());
    let timeout_clock_for_server = timeout_clock.clone();

    let server = tokio::spawn(async move {
        let inner = axum::serve(listener, app).with_graceful_shutdown(async move {
            shutdown_trigger_for_server.notified().await;
            timeout_clock_for_server.notify_one();
        });
        serve_with_shutdown_timeout(inner, timeout_clock, Duration::from_secs(5)).await;
    });

    tokio::time::sleep(Duration::from_millis(50)).await;

    let client = reqwest::Client::new();
    let request = client.get(format!("http://{}/slow", addr)).send();
    let request_handle = tokio::spawn(request);

    tokio::time::sleep(Duration::from_millis(100)).await;
    shutdown_trigger.notify_one();

    let response = request_handle
        .await
        .expect("request task panicked")
        .expect("request failed");
    assert_eq!(response.status(), 200);
    assert_eq!(response.text().await.unwrap(), "done");

    server.await.expect("server task panicked");
}

/// Confirms that when the drain exceeds the timeout, `serve_with_shutdown_timeout`
/// still resolves (forcing remaining connections closed) rather than hanging
/// forever. The handler explicitly signals once it has started, so the
/// shutdown trigger fires only once the request is genuinely in flight --
/// avoids flakiness from guessing a "long enough" sleep on slower machines.
#[tokio::test]
async fn shutdown_timeout_forces_completion_even_if_drain_is_still_pending() {
    let request_started = Arc::new(Notify::new());
    let request_started_for_handler = request_started.clone();

    let app = Router::new().route(
        "/very-slow",
        get(move || {
            let request_started = request_started_for_handler.clone();
            async move {
                request_started.notify_one();
                tokio::time::sleep(Duration::from_secs(10)).await;
                "done"
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();

    let shutdown_trigger = Arc::new(Notify::new());
    let shutdown_trigger_for_server = shutdown_trigger.clone();
    let timeout_clock = Arc::new(Notify::new());
    let timeout_clock_for_server = timeout_clock.clone();

    // Spawn so the server is actively polled and accepting connections
    // while the rest of the test proceeds -- an un-spawned future here
    // never gets driven, so the request would never actually reach it.
    let server_handle = tokio::spawn(async move {
        let inner = axum::serve(listener, app).with_graceful_shutdown(async move {
            shutdown_trigger_for_server.notified().await;
            timeout_clock_for_server.notify_one();
        });
        // A short timeout so the test doesn't wait out the handler's 10s
        // sleep: the drain should lose the race to the timeout, proving the
        // timeout path in `serve_with_shutdown_timeout` actually terminates
        // things rather than waiting for a full drain.
        serve_with_shutdown_timeout(inner, timeout_clock, Duration::from_millis(200)).await;
    });

    let client = reqwest::Client::new();
    tokio::spawn(async move {
        let _ = client
            .get(format!("http://{}/very-slow", addr))
            .send()
            .await;
    });

    // Wait for confirmation the handler actually started (i.e. the
    // connection is genuinely in flight) before firing shutdown --
    // removes the timing guess that made this flaky.
    request_started.notified().await;
    shutdown_trigger.notify_one();

    let timed_out = tokio::select! {
        _ = server_handle => true,
        _ = tokio::time::sleep(Duration::from_secs(2)) => false,
    };
    assert!(
        timed_out,
        "serve_with_shutdown_timeout should have returned once its timeout elapsed"
    );
}
