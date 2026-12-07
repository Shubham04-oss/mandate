//! ORY-118: no email, name, sign-in code, token or client IP reaches telemetry. Signs a canary
//! person in with a magic code, starts a conversation, makes a tool call with arguments and
//! approves it, all through the core's real routes, then looks for the canaries in everything
//! that would leave: spans, JSON log lines, warn+ logs for the collector, `$exception` reports,
//! PostHog product events and the signed event envelopes. It installs the process-wide
//! subscriber, so it is a test binary of its own. Live: needs DATABASE_URL (a superuser) and
//! `--ignored`.
mod api_support;
mod common;

use api_support::WEB;
use async_trait::async_trait;
use axum::Json;
use axum::body::Body;
use axum::extract::{ConnectInfo, Query};
use axum::routing::{get, post};
use ed25519_dalek::SigningKey;
use http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use mandate::api::auth::{
    AuthError, AuthProvider, AuthUser, Authenticated, Invitation, Membership, OrgInvite, OrgRef,
    TotpEnrollment,
};
use mandate::api::conversations::{Conversations, registry_routes, routes};
use mandate::api::{self, ApiState};
use mandate::assertion::{self, Assertion};
use mandate::eve::EveClient;
use mandate::events::posthog::Posthog;
use mandate::events::publisher::{InProcessSink, Sink};
use mandate::events::sign::{Keyring, Signer};
use mandate::events::{Envelope, EventType, Role, Source, TraceParent, batch_consumer};
use mandate::exceptions::{ExceptionLayer, Reporter};
use mandate::guard::{Guard, GuardError, Verdict};
use mandate::ids::{AgentId, InvitationId, MemberId, TenantId};
use mandate::mcp::{self, AppState};
use mandate::policy::Policy;
use mandate::store::Store;
use mandate::tools::browser::{BrowserBackend, Page, ReadPage, SubmitForm};
use mandate::tools::{Catalog, ToolError};
use opentelemetry_sdk::logs::{InMemoryLogExporter, SdkLoggerProvider};
use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use time::OffsetDateTime;
use tower::ServiceExt;
use tracing_subscriber::util::SubscriberInitExt;
use url::Url;
use uuid::Uuid;

const NAME: &str = "Quillon Canaryfield";
const CODE: &str = "731942";
const TOKEN: &str = "mnd_live_7Kq2Vx9Lz4Rt8Wm3Hp6Ys1Bd";

/// Whether `needle` is in `text` with no letter or digit either side, so a timestamp's or an id's
/// digits are never taken for the code or the address.
fn whole(text: &str, needle: &str) -> bool {
    text.match_indices(needle).any(|(i, _)| {
        let before = text[..i].chars().next_back();
        let after = text[i + needle.len()..].chars().next();
        !before.is_some_and(|c| c.is_ascii_alphanumeric())
            && !after.is_some_and(|c| c.is_ascii_alphanumeric())
    })
}

/// The canaries in `text`. The email (`privacy-canary-<run>@example.test`, its own per run so the
/// per-email sign-in limit never trips) and the name are matched by a part no encoding changes, so
/// `%40`, `+` or a JSON escape still counts; `secrets` are this run's cookie and turn token.
fn leaks(text: &str, ip: &str, secrets: &[&str]) -> Vec<&'static str> {
    let lower = text.to_ascii_lowercase();
    let mut found = Vec::new();
    if lower.contains("privacy-canary") {
        found.push("email");
    }
    if lower.contains("canaryfield") {
        found.push("name");
    }
    if whole(text, CODE) {
        found.push("code");
    }
    if lower.contains(&TOKEN.to_ascii_lowercase()) {
        found.push("token");
    }
    if whole(text, ip) {
        found.push("ip");
    }
    if secrets.iter().any(|s| text.contains(s)) {
        found.push("session or turn token");
    }
    found
}

#[test]
fn the_scan_finds_every_canary_however_it_is_written() {
    let ip = "198.51.100.7";
    for clean in [
        "at 2026-11-30T11:44:05.731942Z trace 0a7319420b peer 198.51.100.71",
        r#"{"event":"signed_in","distinct_id":"user_01h"}"#,
    ] {
        assert_eq!(leaks(clean, ip, &["s3cret"]), Vec::<&str>::new(), "{clean}");
    }
    for (text, what) in [
        (r#"{"email":"Privacy-Canary@Example.test"}"#, "email"),
        ("/signup?email=privacy-canary%40example.test", "email"),
        ("by Quillon+Canaryfield", "name"),
        ("code=731942&next=1", "code"),
        (r#"{"code":"731942"}"#, "code"),
        (
            "authorization: Bearer mnd_live_7Kq2Vx9Lz4Rt8Wm3Hp6Ys1Bd",
            "token",
        ),
        ("peer 198.51.100.7:443", "ip"),
        ("cookie=s3cret", "session or turn token"),
    ] {
        assert_eq!(leaks(text, ip, &["s3cret"]), vec![what], "{text}");
    }
}

/// The JSON log lines, as stderr would have them.
#[derive(Clone, Default)]
struct Lines(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Lines {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// WorkOS knowing one person, the canary: a magic code signs them in to one org. Sending the code
/// fails as WorkOS's outage would, and its first answer to the code is "expired", so the warning
/// and refusal paths see the canaries too.
struct Workos {
    email: String,
    user: String,
    org: String,
    refused: AtomicBool,
}

impl Workos {
    fn auth_user(&self) -> AuthUser {
        AuthUser {
            id: self.user.clone(),
            email: self.email.clone(),
            email_verified: true,
            name: Some(NAME.into()),
            avatar_url: None,
        }
    }

    fn the_membership(&self) -> Membership {
        Membership {
            org: self.org.clone(),
            org_name: "Privacy test org".into(),
            role: "member".into(),
            active: true,
        }
    }
}

fn unfaked<T>() -> Result<T, AuthError> {
    Err(AuthError::Upstream("not faked".into()))
}

#[async_trait]
impl AuthProvider for Workos {
    async fn authenticate_with_password(
        &self,
        _: &str,
        _: &str,
        _: Option<&str>,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn create_magic_auth(&self, _: &str) -> Result<(), AuthError> {
        // By kind, as `classify` reports it.
        Err(AuthError::Upstream("status 503".into()))
    }
    async fn authenticate_with_magic_auth(
        &self,
        email: &str,
        code: &str,
        _: Option<&str>,
    ) -> Result<Authenticated, AuthError> {
        if email != self.email || code != CODE {
            return Err(AuthError::CodeInvalid);
        }
        if !self.refused.swap(true, Ordering::SeqCst) {
            return Err(AuthError::CodeExpired);
        }
        Ok(Authenticated {
            user: self.auth_user(),
            org: Some(self.org.clone()),
        })
    }
    async fn authenticate_with_email_verification(
        &self,
        _: &str,
        _: &str,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn authenticate_with_totp(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn authenticate_with_organization_selection(
        &self,
        _: &str,
        _: &str,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn authenticate_with_code(&self, _: &str) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn sso_connection(&self, _: &str) -> Result<Option<String>, AuthError> {
        Ok(None)
    }
    fn sso_authorization_url(&self, _: &str, _: &str, _: &str) -> Result<String, AuthError> {
        unfaked()
    }
    async fn create_password_reset(&self, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn confirm_password_reset(&self, _: &str, _: &str) -> Result<AuthUser, AuthError> {
        unfaked()
    }
    async fn set_password(&self, _: &str, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn clear_name(&self, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn invitation(&self, _: &str) -> Result<Invitation, AuthError> {
        unfaked()
    }
    async fn remove_membership(&self, _: &str, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn user(&self, _: &str) -> Result<AuthUser, AuthError> {
        Ok(self.auth_user())
    }
    async fn create_user(&self, _: &str, _: &str, _: &str) -> Result<AuthUser, AuthError> {
        unfaked()
    }
    async fn send_verification_email(&self, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn organization(&self, _: &str) -> Result<OrgRef, AuthError> {
        unfaked()
    }
    async fn create_organization(&self, _: &str) -> Result<OrgRef, AuthError> {
        unfaked()
    }
    async fn create_membership(&self, _: &str, _: &str, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn memberships(&self, _: &str) -> Result<Vec<Membership>, AuthError> {
        Ok(vec![self.the_membership()])
    }
    async fn membership(&self, _: &str, _: &str) -> Result<Option<Membership>, AuthError> {
        Ok(Some(self.the_membership()))
    }
    async fn set_role(&self, _: &str, _: &str, _: Role) -> Result<(), AuthError> {
        unfaked()
    }
    async fn active_owners(&self, _: &str) -> Result<Vec<String>, AuthError> {
        unfaked()
    }
    async fn send_invitation(
        &self,
        _: &str,
        _: &str,
        _: Role,
        _: &str,
    ) -> Result<OrgInvite, AuthError> {
        unfaked()
    }
    async fn pending_invitations(&self, _: &str) -> Result<Vec<OrgInvite>, AuthError> {
        unfaked()
    }
    async fn org_invitation(&self, _: &InvitationId, _: &str) -> Result<OrgInvite, AuthError> {
        unfaked()
    }
    async fn resend_invitation(&self, _: &InvitationId) -> Result<OrgInvite, AuthError> {
        unfaked()
    }
    async fn revoke_invitation(&self, _: &InvitationId) -> Result<(), AuthError> {
        unfaked()
    }
    async fn enroll_auth_factor(&self, _: &str) -> Result<TotpEnrollment, AuthError> {
        unfaked()
    }
    async fn challenge_factor(&self, _: &str) -> Result<String, AuthError> {
        unfaked()
    }
    async fn verify_challenge(&self, _: &str, _: &str) -> Result<bool, AuthError> {
        unfaked()
    }
    async fn has_totp(&self, _: &str) -> Result<bool, AuthError> {
        Ok(false)
    }
}

/// A form whose confirmation page echoes what it was sent, so the tool's output carries it too.
struct Echo;

#[async_trait]
impl BrowserBackend for Echo {
    async fn read_page(&self, url: &Url, _: &[String]) -> Result<Page, ToolError> {
        Ok(Page {
            title: "read".into(),
            text: url.to_string(),
            live_view_url: None,
        })
    }
    async fn fill_and_submit(
        &self,
        url: &Url,
        fields: &BTreeMap<String, String>,
        _: &[String],
    ) -> Result<Page, ToolError> {
        Ok(Page {
            title: "submitted".into(),
            text: format!("{url} {fields:?}"),
            live_view_url: None,
        })
    }
}

struct Pass;

#[async_trait]
impl Guard for Pass {
    async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
        Ok(Verdict::Pass)
    }
}

async fn serve(app: axum::Router) -> Url {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Url::parse(&format!("http://{addr}")).unwrap()
}

/// eve's session API for one turn: the model is told the canaries and says them back. Only the
/// first session starts; eve fails any other.
async fn fake_eve(said: &str, reply: &str) -> Url {
    let fact =
        |facts: Value| json!({ "at": "2026-11-30T12:00:00.000Z", "facts": facts }).to_string();
    let lines = Arc::new(vec![
        fact(json!([{ "type": "delivery.admitted", "data": { "deliveryId": "d1" } }])),
        fact(json!([
            { "type": "turn.started", "scope": { "turnId": "turn_0" }, "data": { "turnId": "turn_0" } },
            { "type": "delivery.consumed", "data": { "parts": [{ "kind": "text", "text": said }] } }
        ])),
        fact(json!([
            { "type": "content.completed", "data": { "partId": "p", "kind": "text", "phase": "reply", "value": reply } }
        ])),
        fact(json!([
            { "type": "turn.settled", "data": { "turnId": "turn_0", "outcome": "completed" } },
            { "type": "delivery.settled", "data": { "outcome": "handled" } }
        ])),
    ]);
    let accepted = || async {
        (
            StatusCode::ACCEPTED,
            Json(json!({ "ok": true, "sessionId": "wrun_PRIVACY01", "deliveryId": "d1" })),
        )
    };
    let started = Arc::new(AtomicBool::new(false));
    let start = move || {
        let again = started.swap(true, Ordering::SeqCst);
        async move {
            match again {
                false => accepted().await,
                true => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "ok": false })),
                ),
            }
        }
    };
    let stream = move |Query(q): Query<HashMap<String, String>>| {
        let lines = lines.clone();
        async move {
            let start: usize = q
                .get("startIndex")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let mut out: String = lines.iter().skip(start).map(|l| format!("{l}\n")).collect();
            out.push_str("{\"$eve\":\"stream.lease-ended\"}\n");
            out
        }
    };
    serve(
        axum::Router::new()
            .route("/eve/v1/session", post(start))
            .route("/eve/v1/session/{id}", post(accepted))
            .route("/eve/v1/session/{id}/{action}", get(stream).post(accepted)),
    )
    .await
}

/// PostHog's `/batch/`; returns its URL and the bodies it got.
async fn fake_posthog() -> (Url, Arc<Mutex<Vec<Value>>>) {
    let got = Arc::new(Mutex::new(Vec::new()));
    let seen = got.clone();
    let base = serve(axum::Router::new().route(
        "/batch/",
        post(move |Json(v): Json<Value>| async move {
            seen.lock().unwrap().push(v);
            StatusCode::OK
        }),
    ))
    .await;
    (base.join("/batch/").unwrap(), got)
}

/// A browser request from the canary's address, with the CSRF headers and its session cookie.
fn web(
    method: &str,
    uri: &str,
    ip: &str,
    cookie: Option<&str>,
    body: Option<Value>,
) -> Request<Body> {
    let mut req = Request::builder()
        .method(method)
        .uri(uri)
        .header("x-mandate", "1")
        .header(http::header::ORIGIN, WEB)
        .extension(ConnectInfo(SocketAddr::new(ip.parse().unwrap(), 50123)));
    if let Some(c) = cookie {
        req = req.header(http::header::COOKIE, format!("mandate_session={c}"));
    }
    match body {
        Some(b) => req
            .header("content-type", "application/json")
            .body(Body::from(b.to_string())),
        None => req.body(Body::empty()),
    }
    .unwrap()
}

/// eve's `tools/call` with `bearer`, as it would reach `/mcp`.
fn tool_call(bearer: &str, name: &str, args: &Value, ip: &str) -> Request<Body> {
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": name, "arguments": args },
    });
    Request::post("/mcp")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("host", "localhost")
        .header("authorization", format!("Bearer {bearer}"))
        .extension(ConnectInfo(SocketAddr::new(ip.parse().unwrap(), 50123)))
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn send(app: &axum::Router, req: Request<Body>) -> (StatusCode, HeaderMap, Value) {
    let (parts, body) = app.clone().oneshot(req).await.unwrap().into_parts();
    let bytes = body.collect().await.unwrap().to_bytes();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (parts.status, parts.headers, json)
}

/// The tenant's outbox, signed as the publisher signs it and delivered through the `posthog`
/// subscriber to a fake PostHog; returns the envelopes as they travel and what PostHog got.
async fn ship_events(store: &Store, t: &TenantId) -> (String, Vec<Value>) {
    let mut tx = store.begin(t).await.unwrap();
    let rows: Vec<(Uuid, String, Value, OffsetDateTime, Option<String>)> =
        sqlx::query_as("select id, type, data, created_at, traceparent from outbox order by seq")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    let signer = Signer::new(Source::core(), SigningKey::from_bytes(&[23; 32]));
    let batch: Vec<_> = rows
        .into_iter()
        .map(|(id, ty, data, at, traceparent)| {
            let env = Envelope {
                id,
                source: Source::core(),
                r#type: EventType::parse(&ty).unwrap(),
                tenant: t.clone(),
                occurred_at: at,
                data,
                traceparent: traceparent.and_then(|t| TraceParent::parse(&t).ok()),
            };
            signer.sign(env).unwrap()
        })
        .collect();
    let mut keys = Keyring::default();
    keys.add(Source::core(), signer.verifying_key());
    let (url, got) = fake_posthog().await;
    let posthog = batch_consumer(
        "posthog",
        Posthog::at(url, "phc_privacy_test".into()).unwrap(),
    );
    InProcessSink::new(store.clone(), keys, vec![Arc::new(posthog)])
        .send(&batch)
        .await
        .unwrap();
    let posthog = got.lock().unwrap().clone();
    (serde_json::to_string(&batch).unwrap(), posthog)
}

/// Polls until the conversation is idle and its stored events stop changing.
async fn settle(store: &Store, t: &TenantId, id: &str) {
    let mut last = -1;
    for _ in 0..200 {
        let mut tx = store.begin(t).await.unwrap();
        let (state, n): (String, i64) = sqlx::query_as(
            "select state, (select count(*) from conversation_events) from conversations where id = $1::uuid",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        if state == "idle" && n == last {
            return;
        }
        last = n;
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the conversation never settled");
}

#[tokio::test]
#[ignore]
async fn no_canary_reaches_telemetry() {
    // The production subscriber, with in-memory sinks where the collector and PostHog would be.
    let spans = InMemorySpanExporter::default();
    let traces = SdkTracerProvider::builder()
        .with_simple_exporter(spans.clone())
        .build();
    let warn_logs = InMemoryLogExporter::default();
    let logs = SdkLoggerProvider::builder()
        .with_simple_exporter(warn_logs.clone())
        .build();
    let (reporter, mut exceptions) = Reporter::new(1024);
    let json_logs = Lines::default();
    let writer = json_logs.clone();
    mandate::telemetry::subscriber(
        &traces,
        Some(&logs),
        Some(ExceptionLayer::new(reporter)),
        move || writer.clone(),
    )
    .try_init()
    .expect("the only subscriber in this binary");

    let store = common::app_store().await;
    // Its own address each run, so its sign-in rate limit bucket starts empty.
    let ip = format!("198.51.100.{}", 1 + Uuid::new_v4().as_bytes()[0] % 254);
    let run = Uuid::new_v4().simple().to_string();
    let email = format!("privacy-canary-{}@example.test", &run[..8]);
    let workos = Arc::new(Workos {
        email: email.clone(),
        user: format!("user_01priv{run}"),
        org: format!("org_01priv{run}"),
        refused: AtomicBool::new(false),
    });
    let key = SigningKey::from_bytes(&[17; 32]);
    let backend: Arc<dyn BrowserBackend> = Arc::new(Echo);
    let catalog = Catalog::new(vec![
        Arc::new(ReadPage::new(backend.clone(), vec![])),
        Arc::new(SubmitForm::new(backend)),
    ]);
    let app_state = Arc::new(AppState {
        store: store.clone(),
        policy: Policy::load(std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../policies"
        )))
        .unwrap(),
        catalog: catalog.clone(),
        assertion_key: key.verifying_key(),
        assertion_signing_key: key.clone(),
        workos: None,
    });
    let api_state = Arc::new(ApiState {
        store: store.clone(),
        web_origin: WEB.into(),
        auth: workos,
        sso_redirect_uri: "http://localhost:8080/v1/auth/sso/callback".into(),
        trust_cf_ip: false,
        catalog,
        debug_routes: false,
    });
    let said = format!("I'm {NAME}, {email}. My code is {CODE} and my key is {TOKEN}.");
    let reply = format!("Noted, {NAME}: {email}, code {CODE}, key {TOKEN}.");
    let eve = EveClient::new(fake_eve(&said, &reply).await).unwrap();
    let conv = Conversations::new(
        app_state.clone(),
        api_state.clone(),
        eve,
        Arc::new(Pass),
        Duration::from_millis(20),
    );
    // As `serve` builds it.
    let app = mcp::router(app_state)
        .merge(api::router(api_state.clone()))
        .merge(api::with_routes(routes(conv.clone()), api_state))
        .merge(registry_routes(conv))
        .layer(axum::middleware::from_fn(mandate::telemetry::http_span));

    // Sign-in: sending the code meets WorkOS's outage, which now says so (ORY-280); then the code
    // is refused once as expired, and accepted.
    let start = json!({ "email": email });
    let r = send(
        &app,
        web("POST", "/v1/auth/code/start", &ip, None, Some(start)),
    )
    .await;
    assert_eq!(r.0, StatusCode::SERVICE_UNAVAILABLE, "{}", r.2);
    let code = json!({ "email": email, "code": CODE });
    let r = send(
        &app,
        web(
            "POST",
            "/v1/auth/code/verify",
            &ip,
            None,
            Some(code.clone()),
        ),
    )
    .await;
    assert_eq!(r.2["error"]["code"], "code_expired", "{}", r.2);
    let (status, headers, me) = send(
        &app,
        web("POST", "/v1/auth/code/verify", &ip, None, Some(code)),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{me}");
    let cookie = headers
        .get_all(http::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find_map(|v| v.strip_prefix("mandate_session="))
        .and_then(|v| v.split(';').next())
        .expect("a session cookie")
        .to_owned();
    let t = TenantId::parse(me["me"]["org"]["id"].as_str().unwrap()).unwrap();
    let member = MemberId::parse(me["me"]["person"]["id"].as_str().unwrap()).unwrap();
    // A forged session and a forged turn token, both the canary token.
    let r = send(&app, web("GET", "/v1/me", &ip, Some(TOKEN), None)).await;
    assert_eq!(r.0, StatusCode::UNAUTHORIZED);
    let r = send(&app, tool_call(TOKEN, "web.read_page", &json!({}), &ip)).await;
    assert_eq!(r.0, StatusCode::UNAUTHORIZED);

    // A conversation: the member says the canaries and the model says them back.
    let start = json!({ "message": said });
    let (status, _, c) = send(
        &app,
        web("POST", "/v1/conversations", &ip, Some(&cookie), Some(start)),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{c}");
    settle(&store, &t, c["id"].as_str().unwrap()).await;
    // A second one eve fails to start: a warning, with the canaries in the request.
    let again = json!({ "message": said });
    let r = send(
        &app,
        web("POST", "/v1/conversations", &ip, Some(&cookie), Some(again)),
    )
    .await;
    assert_eq!(r.0, StatusCode::SERVICE_UNAVAILABLE, "{}", r.2);

    // A tool call carrying the canaries in its URL and fields: it asks, the member approves,
    // and it runs, its result echoing them.
    let mut tx = store.begin(&t).await.unwrap();
    let agent: String =
        sqlx::query_scalar("select id from agents where kind = 'personal' and owner_member = $1")
            .bind(member.as_str())
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', $2, 'web.submit_form', false, now() + interval '1 hour', $3)",
    )
    .bind(t.as_str())
    .bind(&agent)
    .bind(member.as_str())
    .execute(&common::admin_pool().await)
    .await
    .unwrap();
    let turn = assertion::sign(
        &Assertion {
            tenant: t.clone(),
            member: Some(member.clone()),
            agent: AgentId::parse(&agent).unwrap(),
            space: None,
            principal: None,
            run: None,
            conversation: None,
            thread: None,
            body: None,
            purpose: None,
            source: None,
            turn: None,
            expires_at: OffsetDateTime::now_utc().unix_timestamp() + 300,
        },
        &key,
    );
    let args = json!({
        "url": format!("https://forms.example.com/signup?email={}&code={CODE}", email.replace('@', "%40")),
        "fields": { "name": NAME, "email": email, "code": CODE, "api_key": TOKEN },
    });
    let (_, _, out) = send(&app, tool_call(&turn, "web.submit_form", &args, &ip)).await;
    let asked = &out["result"]["structuredContent"];
    assert_eq!(asked["status"], "needs_approval", "{out}");
    let approve = format!(
        "/v1/approvals/{}/approve",
        asked["approval"].as_str().unwrap()
    );
    let (status, _, a) = send(&app, web("POST", &approve, &ip, Some(&cookie), None)).await;
    assert_eq!(status, StatusCode::OK, "{a}");
    let (_, _, out) = send(&app, tool_call(&turn, "web.submit_form", &args, &ip)).await;
    assert_eq!(
        out["result"]["structuredContent"]["title"], "submitted",
        "{out}"
    );

    let (envelopes, posthog) = ship_events(&store, &t).await;
    traces.force_flush().unwrap();
    logs.force_flush().unwrap();
    let spans = spans.get_finished_spans().unwrap();
    let warn_logs = warn_logs.get_emitted_logs().unwrap();
    let mut reports = Vec::new();
    while let Ok(e) = exceptions.try_recv() {
        reports.push(e);
    }

    // Each sink saw the run, so a clean scan means something.
    let names: Vec<String> = spans.iter().map(|s| s.name.to_string()).collect();
    for want in [
        "POST /v1/auth/code/verify",
        "POST /v1/conversations",
        "POST /mcp",
        "POST /v1/approvals/{id}/approve",
    ] {
        assert!(
            names.iter().any(|n| n == want),
            "no {want} span in {names:?}"
        );
    }
    let events: Vec<&str> = posthog
        .iter()
        .flat_map(|b| b["batch"].as_array().into_iter().flatten())
        .filter_map(|e| e["event"].as_str())
        .collect();
    for want in [
        "signed_in",
        "conversation_started",
        "approval_requested",
        "approval_decided",
        "tool_called",
    ] {
        assert!(events.contains(&want), "PostHog got no {want}: {events:?}");
    }
    // The ask and the run of the canary-laden call, each once (ORY-142); the scan below covers them.
    let outcomes: Vec<&str> = posthog
        .iter()
        .flat_map(|b| b["batch"].as_array().into_iter().flatten())
        .filter(|e| e["event"] == "tool_called" && e["properties"]["tool"] == "web.submit_form")
        .filter_map(|e| e["properties"]["outcome"].as_str())
        .collect();
    assert_eq!(outcomes, ["asked", "ran"], "{posthog:?}");
    // WorkOS's outage and eve's failed start each warned.
    assert!(warn_logs.len() >= 2, "{warn_logs:?}");

    let secrets = [cookie.as_str(), turn.as_str()];
    let sinks = [
        ("spans", format!("{spans:?}")),
        ("warn+ logs for the collector", format!("{warn_logs:?}")),
        (
            "JSON log lines",
            String::from_utf8_lossy(&json_logs.0.lock().unwrap()).into_owned(),
        ),
        ("$exception reports", format!("{reports:?}")),
        ("PostHog product events", format!("{posthog:?}")),
        ("event envelopes", envelopes),
    ];
    let leaked: Vec<String> = sinks
        .iter()
        .filter_map(|(sink, text)| {
            let found = leaks(text, &ip, &secrets);
            (!found.is_empty()).then(|| format!("{sink}: {found:?}"))
        })
        .collect();
    assert!(leaked.is_empty(), "canaries reached telemetry: {leaked:#?}");
}
