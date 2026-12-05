//! `EveClient::start` speaks `POST /mandate/v1/sessions` exactly as eve's mandate channel reads it
//! (docs/channels.md 6.4, agents/agent/channels/mandate.ts).
use axum::extract::Request;
use mandate::eve::{EveClient, HistoryEntry, Role, StartTarget};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use url::Url;

#[tokio::test]
async fn start_posts_the_target_history_and_key_with_the_forward_token() {
    let seen: Arc<Mutex<Vec<(String, String, Value)>>> = Arc::default();
    let log = seen.clone();
    let app = axum::Router::new().fallback(move |req: Request| {
        let log = log.clone();
        async move {
            let path = req.uri().path().to_owned();
            let auth = req.headers()["authorization"].to_str().unwrap().to_owned();
            let body = axum::body::to_bytes(req.into_body(), 1 << 16)
                .await
                .unwrap();
            log.lock()
                .unwrap()
                .push((path, auth, serde_json::from_slice(&body).unwrap()));
            (
                http::StatusCode::ACCEPTED,
                axum::Json(json!({ "sessionId": "sess_1" })),
            )
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    let eve = EveClient::new(Url::parse(&format!("http://{addr}")).unwrap()).unwrap();
    let target = StartTarget::Slack {
        team_id: "T1".into(),
        channel_id: "D1".into(),
        thread_ts: None,
    };
    let history = [
        HistoryEntry {
            role: Role::User,
            text: "find the invoice".into(),
        },
        HistoryEntry {
            role: Role::Assistant,
            text: "Found it.".into(),
        },
    ];
    let session = eve
        .start(
            "fwd-token",
            &target,
            Some("carry on"),
            &history,
            "handoff:1",
        )
        .await
        .unwrap();
    assert_eq!(session.unwrap().as_str(), "sess_1");
    let (path, auth, body) = seen.lock().unwrap().remove(0);
    assert_eq!(path, "/mandate/v1/sessions");
    assert_eq!(auth, "Bearer fwd-token");
    assert_eq!(
        body,
        json!({
            "target": { "kind": "slack", "teamId": "T1", "channelId": "D1" },
            "message": "carry on",
            "history": [
                { "role": "user", "text": "find the invoice" },
                { "role": "assistant", "text": "Found it." },
            ],
            "idempotencyKey": "handoff:1",
        })
    );
    let web = serde_json::to_value(StartTarget::Web).unwrap();
    assert_eq!(web, json!({ "kind": "web" }));
}

#[tokio::test]
async fn an_oversized_answer_from_eve_is_refused_unread() {
    // A streamed body with no length, so only the running count can stop it.
    let app = axum::Router::new().fallback(|| async {
        let chunk = format!("\"{}", "x".repeat(16 * 1024));
        let parts = std::iter::once("{\"sessionId\":".to_owned())
            .chain(std::iter::repeat_n(chunk, 64))
            .map(Ok::<_, std::io::Error>);
        (
            http::StatusCode::ACCEPTED,
            axum::body::Body::from_stream(futures::stream::iter(parts)),
        )
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    let eve = EveClient::new(Url::parse(&format!("http://{addr}")).unwrap()).unwrap();
    let r = eve.create("token", "op-1").await;
    assert!(matches!(r, Err(mandate::eve::EveError::Malformed)), "{r:?}");
}
