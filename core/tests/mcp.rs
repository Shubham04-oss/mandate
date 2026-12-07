//! MCP server over the in-process router. Live tests need DATABASE_URL (a superuser), `--ignored`.
mod common;
use async_trait::async_trait;
use axum::body::Body;
use common::{admin_pool, app_store};
use ed25519_dalek::SigningKey;
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use mandate::assertion::{self, Assertion};
use mandate::ids::{AgentId, MemberId, TenantId};
use mandate::mcp::{AppState, router};
use mandate::policy::Policy;
use mandate::store::Store;
use mandate::tools::browser::{BrowserBackend, Page, ReadPage, SubmitForm};
use mandate::tools::{Catalog, ToolError};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

/// Counts every backend call, so a test can prove a refused call never reached it.
#[derive(Default)]
struct Recorder(AtomicUsize);

#[async_trait]
impl BrowserBackend for Recorder {
    async fn read_page(&self, _: &Url, _: &[String]) -> Result<Page, ToolError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Page {
            title: "read".into(),
            text: String::new(),
            live_view_url: None,
        })
    }
    async fn fill_and_submit(
        &self,
        _: &Url,
        _: &BTreeMap<String, String>,
        _: &[String],
    ) -> Result<Page, ToolError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(Page {
            title: "submitted".into(),
            text: String::new(),
            live_view_url: None,
        })
    }
}

/// Fails every call with a detail the agent must never see.
struct Failing;

#[async_trait]
impl BrowserBackend for Failing {
    async fn read_page(&self, _: &Url, _: &[String]) -> Result<Page, ToolError> {
        Err(ToolError::Backend(
            "SECRET https://x.test/?token=abc".into(),
        ))
    }
    async fn fill_and_submit(
        &self,
        _: &Url,
        _: &BTreeMap<String, String>,
        _: &[String],
    ) -> Result<Page, ToolError> {
        Err(ToolError::Backend(
            "SECRET https://x.test/?token=abc".into(),
        ))
    }
}

fn key() -> SigningKey {
    SigningKey::from_bytes(&[7; 32])
}

fn policy() -> Policy {
    Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap()
}

fn token(t: &TenantId, expires_at: i64) -> String {
    let a = Assertion {
        tenant: t.clone(),
        member: Some(MemberId::parse("ann").unwrap()),
        agent: AgentId::parse("bot").unwrap(),
        space: None,
        principal: None,
        run: None,
        conversation: None,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at,
    };
    assertion::sign(&a, &key())
}

fn live_token(t: &TenantId) -> String {
    token(t, OffsetDateTime::now_utc().unix_timestamp() + 300)
}

fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}

fn app(store: Store, backend: Arc<dyn BrowserBackend>) -> axum::Router {
    let catalog = Catalog::new(vec![
        Arc::new(ReadPage::new(backend.clone(), vec!["docs.test".into()])),
        Arc::new(SubmitForm::new(backend)),
    ]);
    router(Arc::new(AppState {
        store,
        policy: policy(),
        catalog,
        assertion_key: key().verifying_key(),
        assertion_signing_key: key(),
        workos: None,
    }))
}

/// One JSON-RPC request; returns the HTTP status and the parsed body (Null if not JSON).
async fn rpc(
    app: &axum::Router,
    bearer: Option<&str>,
    method: &str,
    params: Value,
) -> (StatusCode, Value) {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let mut req = Request::post("/mcp")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("host", "localhost");
    if let Some(b) = bearer {
        req = req.header("authorization", format!("Bearer {b}"));
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn call(app: &axum::Router, t: &TenantId, name: &str, args: Value) -> Value {
    let (status, body) = rpc(
        app,
        Some(&live_token(t)),
        "tools/call",
        json!({ "name": name, "arguments": args }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

/// Seeds agent `bot` owned by `ann`, with a live non-standing grant on each given tool.
async fn seed(t: &TenantId, grants: &[&str]) {
    let mut tx = admin_pool().await.begin().await.unwrap();
    sqlx::query("insert into agents (tenant_id, id, kind, owner_member) values ($1, 'bot', 'personal', 'ann')")
        .bind(t.as_str())
        .execute(&mut *tx)
        .await
        .unwrap();
    for g in grants {
        sqlx::query(
            "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
             values ($1, 'agent', 'bot', $2, false, $3, 'admin')",
        )
        .bind(t.as_str())
        .bind(g)
        .bind(OffsetDateTime::now_utc() + Duration::hours(1))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

async fn audit_count(s: &Store, t: &TenantId) -> i64 {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_scalar("select count(*) from audit")
        .fetch_one(&mut *tx)
        .await
        .unwrap()
}

#[tokio::test]
async fn missing_or_bad_assertion_is_401() {
    // Lazy pool on a closed port: the bearer check must answer before any database work.
    let pool = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(std::time::Duration::from_secs(1))
        .connect_lazy("postgres://x:y@127.0.0.1:1/none")
        .unwrap();
    let backend = Arc::new(Recorder::default());
    let app = app(Store::from_pool(pool), backend.clone());
    let t = tenant();
    let other_key = assertion::sign(
        &Assertion {
            tenant: t.clone(),
            member: Some(MemberId::parse("ann").unwrap()),
            agent: AgentId::parse("bot").unwrap(),
            space: None,
            principal: None,
            run: None,
            conversation: None,
            thread: None,
            body: None,
            purpose: None,
            source: None,
            turn: None,
            expires_at: i64::MAX,
        },
        &SigningKey::from_bytes(&[8; 32]),
    );
    let expired = token(&t, 1);
    for bad in [
        None,
        Some("garbage"),
        Some(expired.as_str()),
        Some(other_key.as_str()),
    ] {
        let (status, _) = rpc(&app, bad, "tools/list", json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{bad:?}");
    }
    // A valid assertion gets through to MCP (an empty list: the database is down, fail closed).
    let (status, body) = rpc(&app, Some(&live_token(&t)), "tools/list", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["result"]["tools"], json!([]));
    assert_eq!(backend.0.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn assertion_exchange_is_503_without_workos() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://x:y@127.0.0.1:1/none")
        .unwrap();
    let app = app(Store::from_pool(pool), Arc::new(Recorder::default()));
    let req = Request::post("/v1/assertions")
        .header("content-type", "application/json")
        .header("authorization", "Bearer anything")
        .body(Body::from(json!({ "agent": "bot" }).to_string()))
        .unwrap();
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
#[ignore]
async fn list_shows_only_granted_tools() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.read_page"]).await;
    let backend = Arc::new(Recorder::default());
    let app = app(s.clone(), backend.clone());

    let (status, body) = rpc(&app, Some(&live_token(&t)), "tools/list", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let tools = body["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 1, "{body}");
    assert_eq!(tools[0]["name"], "web.read_page");
    // Listed without args, so classified External: granted but not standing asks. The decision
    // is in `_meta` only; the description stays the tool's own.
    assert_eq!(tools[0]["_meta"]["mandate/decision"], "ask", "{body}");
    assert!(
        !tools[0]["description"]
            .as_str()
            .unwrap()
            .contains("approval"),
        "{body}"
    );
    assert_eq!(tools[0]["annotations"]["readOnlyHint"], false, "{body}");
    assert_eq!(tools[0]["annotations"]["openWorldHint"], true, "{body}");
    assert_eq!(tools[0]["inputSchema"]["required"], json!(["url"]));
    // Depends on the caller's grants: private and never fresh in a cache.
    assert_eq!(body["result"]["cacheScope"], "private", "{body}");
    assert_eq!(body["result"]["ttlMs"], 0, "{body}");

    // The gate uses this call's effect: a read-allowlisted URL is Read and runs.
    let out = call(
        &app,
        &t,
        "web.read_page",
        json!({ "url": "https://docs.test/a" }),
    )
    .await;
    assert_eq!(out["result"]["isError"], false, "{out}");
    assert_eq!(out["result"]["structuredContent"]["title"], "read");
    assert_eq!(backend.0.load(Ordering::SeqCst), 1);

    // Not granted: a tool result marked as an error, carrying the reason, still audited, and the
    // backend is untouched.
    let before = audit_count(&s, &t).await;
    let args = json!({ "url": "https://example.com", "fields": {} });
    let out = call(&app, &t, "web.submit_form", args).await;
    assert!(out["error"].is_null(), "{out}");
    assert_eq!(out["result"]["isError"], true, "{out}");
    assert!(
        out["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("no_grant"),
        "{out}"
    );
    assert_eq!(audit_count(&s, &t).await, before + 1);
    assert_eq!(backend.0.load(Ordering::SeqCst), 1);
}

#[tokio::test]
#[ignore]
async fn the_listing_is_ordered_and_tags_each_decision() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.read_page", "web.submit_form"]).await;
    let app = app(s, Arc::new(Recorder::default()));
    let mut seen = Vec::new();
    for _ in 0..5 {
        let (status, body) = rpc(&app, Some(&live_token(&t)), "tools/list", json!({})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let tools = body["result"]["tools"].as_array().unwrap().clone();
        let names: Vec<_> = tools.iter().map(|t| t["name"].clone()).collect();
        assert_eq!(
            names,
            json!(["web.read_page", "web.submit_form"])
                .as_array()
                .unwrap()
                .clone()
        );
        for tool in &tools {
            assert!(
                matches!(
                    tool["_meta"]["mandate/decision"].as_str(),
                    Some("run" | "ask")
                ),
                "{tool}"
            );
        }
        seen.push(body["result"].clone());
    }
    // The same answer every time.
    assert!(seen.windows(2).all(|w| w[0] == w[1]));
}

/// Only `turn` tokens reach `/mcp`: `forward`, `answer` and `relay` tokens are 401 before any
/// tool work.
#[tokio::test]
async fn mcp_refuses_forward_answer_and_relay_tokens() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(std::time::Duration::from_secs(1))
        .connect_lazy("postgres://x:y@127.0.0.1:1/none")
        .unwrap();
    let backend = Arc::new(Recorder::default());
    let app = app(Store::from_pool(pool), backend.clone());
    let t = tenant();
    let base = Assertion {
        tenant: t.clone(),
        member: Some(MemberId::parse("ann").unwrap()),
        agent: AgentId::parse("bot").unwrap(),
        space: None,
        principal: None,
        run: None,
        conversation: Some(Uuid::new_v4()),
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: OffsetDateTime::now_utc().unix_timestamp() + 300,
    };
    let forward = Assertion {
        purpose: Some(assertion::Purpose::Forward),
        thread: Some(Uuid::new_v4()),
        body: Some(assertion::BodyHash::of(b"{}")),
        ..base.clone()
    };
    let answer = Assertion {
        purpose: Some(assertion::Purpose::Answer),
        ..base.clone()
    };
    let relay = Assertion {
        purpose: Some(assertion::Purpose::Relay),
        ..base.clone()
    };
    for a in [forward, answer, relay] {
        let tok = assertion::sign(&a, &key());
        for method in ["tools/list", "tools/call"] {
            let (status, _) =
                rpc(&app, Some(&tok), method, json!({ "name": "web.read_page" })).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {:?}", a.purpose);
        }
    }
    assert_eq!(backend.0.load(Ordering::SeqCst), 0);
}

#[tokio::test]
#[ignore]
async fn unknown_tool_and_huge_args_are_refused() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.read_page", "web.submit_form"]).await;
    let backend = Arc::new(Recorder::default());
    let app = app(s.clone(), backend.clone());

    for name in ["web.nope", "NOT A TOOL"] {
        let out = call(&app, &t, name, json!({})).await;
        assert!(out["error"].is_object(), "{out}");
    }
    let huge = "x".repeat(65 * 1024);
    let out = call(
        &app,
        &t,
        "web.read_page",
        json!({ "url": "https://docs.test/", "pad": huge }),
    )
    .await;
    assert!(out["error"].is_object(), "{out}");

    assert_eq!(backend.0.load(Ordering::SeqCst), 0);
    // Neither reached the gate: nothing was audited.
    assert_eq!(audit_count(&s, &t).await, 0);
}

#[tokio::test]
#[ignore]
async fn submit_form_returns_needs_approval_then_runs_after_approve() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.submit_form"]).await;
    let backend = Arc::new(Recorder::default());
    let app = app(s.clone(), backend.clone());
    let args = json!({ "url": "https://example.com/f", "fields": { "q": "x" } });

    let out = call(&app, &t, "web.submit_form", args.clone()).await;
    let result = &out["result"];
    assert_eq!(result["isError"], false, "{out}");
    assert_eq!(result["structuredContent"]["status"], "needs_approval");
    let approval: Uuid = result["structuredContent"]["approval"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(backend.0.load(Ordering::SeqCst), 0);

    let mut tx = s.begin(&t).await.unwrap();
    assert!(
        common::approve(&mut tx, approval, &MemberId::parse("ann").unwrap())
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();

    let out = call(&app, &t, "web.submit_form", args).await;
    assert_eq!(out["result"]["isError"], false, "{out}");
    assert_eq!(out["result"]["structuredContent"]["title"], "submitted");
    assert_eq!(backend.0.load(Ordering::SeqCst), 1);
}

/// The `data` of each `tool.called.v1` in the tenant's outbox, oldest first.
async fn tool_called(t: &TenantId) -> Vec<Value> {
    outbox(t, "tool.called.v1").await
}

/// The `data` of each event of one type in the tenant's outbox, oldest first.
async fn outbox(t: &TenantId, kind: &str) -> Vec<Value> {
    sqlx::query_scalar("select data from outbox where tenant_id = $1 and type = $2 order by seq")
        .bind(t.as_str())
        .bind(kind)
        .fetch_all(&admin_pool().await)
        .await
        .unwrap()
}

/// The tools of the `run` audit rows marked failed.
async fn failed_runs(t: &TenantId) -> Vec<String> {
    sqlx::query_scalar(
        "select u.tool from tool_failures f join audit u \
         on u.tenant_id = f.tenant_id and u.id = f.audit_id \
         where f.tenant_id = $1 and u.decision = 'run' order by u.id",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn each_call_publishes_one_tool_called_and_a_spent_approval_links_its_run() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.submit_form"]).await;
    let app = app(s.clone(), Arc::new(Recorder::default()));
    let form = json!({ "url": "https://example.com/f", "fields": { "email": "a@b.test" } });

    // No grant: refused by the gate.
    let page = json!({ "url": "https://docs.test/a?q=secret" });
    call(&app, &t, "web.read_page", page.clone()).await;
    // Asked, then approved and run: the run names the approval it spent.
    let out = call(&app, &t, "web.submit_form", form.clone()).await;
    let approval = out["result"]["structuredContent"]["approval"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut tx = s.begin(&t).await.unwrap();
    let id: Uuid = approval.parse().unwrap();
    assert!(
        common::approve(&mut tx, id, &MemberId::parse("ann").unwrap())
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    call(&app, &t, "web.submit_form", form).await;
    // Granted and a read: run unattended.
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'bot', 'web.read_page', false, now() + interval '1 hour', 'admin')",
    )
    .bind(t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    call(&app, &t, "web.read_page", page).await;

    let base = json!({ "agent": "bot", "principal": "member", "member": "ann" });
    let with = |extra: Value| {
        let mut v = base.clone();
        v.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        v
    };
    assert_eq!(
        tool_called(&t).await,
        vec![
            with(
                json!({ "tool": "web.read_page", "effect": "read", "outcome": "refused", "refusal": "no_grant" })
            ),
            with(
                json!({ "tool": "web.submit_form", "effect": "external", "outcome": "asked", "approval": approval })
            ),
            with(
                json!({ "tool": "web.submit_form", "effect": "external", "outcome": "ran", "approval": approval })
            ),
            with(json!({ "tool": "web.read_page", "effect": "read", "outcome": "ran" })),
        ],
        "one event per call, and none from the approval's decision"
    );
    assert!(outbox(&t, "tool.failed.v1").await.is_empty());
    assert!(failed_runs(&t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_backend_failure_publishes_ran_then_failed() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.read_page"]).await;
    let app = app(s, Arc::new(Failing));
    call(
        &app,
        &t,
        "web.read_page",
        json!({ "url": "https://docs.test/a" }),
    )
    .await;
    // The gate's `ran` is committed with its audit row; the failure follows on its own.
    assert_eq!(
        tool_called(&t).await,
        vec![json!({
            "tool": "web.read_page", "effect": "read", "outcome": "ran",
            "agent": "bot", "principal": "member", "member": "ann",
        })]
    );
    assert_eq!(
        outbox(&t, "tool.failed.v1").await,
        vec![json!({
            "tool": "web.read_page", "reason": "backend",
            "agent": "bot", "principal": "member", "member": "ann",
        })]
    );
    // Marked on the run's own audit row, so Activity reads it as tried, not done (ORY-282).
    assert_eq!(failed_runs(&t).await, vec!["web.read_page".to_owned()]);
}

#[tokio::test]
#[ignore]
async fn backend_error_detail_does_not_reach_the_agent() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.read_page"]).await;
    let app = app(s, Arc::new(Failing));

    let out = call(
        &app,
        &t,
        "web.read_page",
        json!({ "url": "https://docs.test/a" }),
    )
    .await;
    assert_eq!(out["result"]["isError"], true, "{out}");
    assert_eq!(out["result"]["content"][0]["text"], "the tool failed");
    assert!(!out.to_string().contains("SECRET"), "{out}");
}

#[tokio::test]
#[ignore]
async fn invalid_args_are_refused_before_the_gate() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.read_page", "web.submit_form"]).await;
    let backend = Arc::new(Recorder::default());
    let app = app(s.clone(), backend.clone());

    for (name, args) in [
        ("web.read_page", json!({ "url": "http://docs.test/" })),
        ("web.read_page", json!({})),
        (
            "web.submit_form",
            json!({ "url": "https://example.com/f", "fields": { "q": 1 } }),
        ),
        ("web.submit_form", json!({ "url": "https://example.com/f" })),
        (
            "web.submit_form",
            json!({ "url": "https://127.0.0.1/", "fields": {} }),
        ),
    ] {
        let out = call(&app, &t, name, args.clone()).await;
        assert!(out["error"].is_object(), "{name} {args}: {out}");
    }

    assert_eq!(backend.0.load(Ordering::SeqCst), 0);
    // No gate call: nothing audited, no approval asked for.
    assert_eq!(audit_count(&s, &t).await, 0);
    let mut tx = s.begin(&t).await.unwrap();
    let n: i64 = sqlx::query_scalar("select count(*) from approvals")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
#[ignore]
async fn nul_in_args_is_invalid() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["web.read_page", "web.submit_form"]).await;
    let backend = Arc::new(Recorder::default());
    let app = app(s.clone(), backend.clone());

    for (name, args) in [
        (
            "web.read_page",
            json!({ "url": "https://docs.test/a\u{0}b" }),
        ),
        (
            "web.submit_form",
            json!({ "url": "https://example.com/f", "fields": { "q": "a\u{0}" } }),
        ),
        (
            "web.submit_form",
            json!({ "url": "https://example.com/f", "fields": { "q\u{0}": "a" } }),
        ),
    ] {
        let out = call(&app, &t, name, args.clone()).await;
        assert_eq!(out["error"]["code"], -32602, "{name} {args}: {out}");
    }

    assert_eq!(backend.0.load(Ordering::SeqCst), 0);
    // No gate call: nothing audited.
    assert_eq!(audit_count(&s, &t).await, 0);
}

// ---- renewal (docs/channels.md, section 6.3) ----

/// ann's open turn in a live conversation on eve session `sess_1`; returns the conversation.
async fn open_turn(t: &TenantId) -> Uuid {
    seed(t, &[]).await;
    let id = Uuid::new_v4();
    let pool = admin_pool().await;
    // Renewal needs ann to still be a member.
    sqlx::query("insert into members (tenant_id, id, name) values ($1, 'ann', 'Ann')")
        .bind(t.as_str())
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, channel) \
         values ($1, $2, 'ann', 'bot', 'sess_1', 't', 'working', 'slack')",
    )
    .bind(t.as_str())
    .bind(id)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "insert into conversation_turns (tenant_id, conversation, turn_id, principal_kind, member) \
         values ($1, $2, 'turn_1', 'member', 'ann')",
    )
    .bind(t.as_str())
    .bind(id)
    .execute(&pool)
    .await
    .unwrap();
    id
}

fn turn_token(t: &TenantId, member: &str, conversation: Option<Uuid>, expires_at: i64) -> String {
    let a = Assertion {
        tenant: t.clone(),
        member: Some(MemberId::parse(member).unwrap()),
        agent: AgentId::parse("bot").unwrap(),
        space: Some(mandate::ids::SpaceId::parse("sp-1").unwrap()),
        principal: None,
        run: None,
        conversation,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at,
    };
    assertion::sign(&a, &key())
}

async fn renew(
    app: &axum::Router,
    bearer: &str,
    session: &str,
    peer: Option<&str>,
) -> (StatusCode, Value) {
    let mut req = Request::post("/private/v1/assertions/renew")
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {bearer}"))
        .body(Body::from(json!({ "session_id": session }).to_string()))
        .unwrap();
    if let Some(p) = peer {
        req.extensions_mut().insert(axum::extract::ConnectInfo(
            p.parse::<std::net::SocketAddr>().unwrap(),
        ));
    }
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

const EVE: Option<&str> = Some("10.0.3.7:41000");

#[tokio::test]
#[ignore]
async fn renewal_gives_a_fresh_turn_token_for_an_open_turn_even_past_expiry() {
    let s = app_store().await;
    let t = tenant();
    let conv = open_turn(&t).await;
    let app = app(s, Arc::new(Recorder::default()));
    let now = OffsetDateTime::now_utc().unix_timestamp();
    // Expired an hour ago (a turn that waited on an approval), within the 2 h grace.
    let old = turn_token(&t, "ann", Some(conv), now - 3600);
    let (status, body) = renew(&app, &old, "sess_1", EVE).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let fresh = assertion::verify(
        body["assertion"].as_str().unwrap(),
        &key().verifying_key(),
        now,
    )
    .unwrap();
    assert_eq!(fresh.purpose(), assertion::Purpose::Turn);
    assert_eq!(fresh.speaker().unwrap().as_str(), "ann");
    assert_eq!(fresh.conversation, Some(conv));
    assert_eq!(fresh.space.as_ref().map(|s| s.as_str()), Some("sp-1"));
    assert_eq!(body["expires_at"], fresh.expires_at);
    assert!(fresh.expires_at > now);
    // The fresh token works on `/mcp`; the old one does not.
    let (status, _) = rpc(
        &app,
        Some(body["assertion"].as_str().unwrap()),
        "tools/list",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = rpc(&app, Some(&old), "tools/list", json!({})).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
#[ignore]
async fn renewal_is_refused_beyond_its_turn() {
    let s = app_store().await;
    let t = tenant();
    let conv = open_turn(&t).await;
    let app = app(s, Arc::new(Recorder::default()));
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let live = turn_token(&t, "ann", Some(conv), now + 60);
    let grace = mandate::assertion::RENEW_GRACE;

    // Past the grace, or for the wrong purpose: 401.
    let stale = turn_token(&t, "ann", Some(conv), now - grace - 1);
    assert_eq!(
        renew(&app, &stale, "sess_1", EVE).await.0,
        StatusCode::UNAUTHORIZED
    );
    let base = assertion::verify(&live, &key().verifying_key(), now).unwrap();
    let forward = Assertion {
        purpose: Some(assertion::Purpose::Forward),
        thread: Some(Uuid::new_v4()),
        body: Some(assertion::BodyHash::of(b"{}")),
        ..base.clone()
    };
    let answer = Assertion {
        purpose: Some(assertion::Purpose::Answer),
        ..base.clone()
    };
    let relay = Assertion {
        purpose: Some(assertion::Purpose::Relay),
        ..base.clone()
    };
    for a in [forward, answer, relay] {
        let tok = assertion::sign(&a, &key());
        assert_eq!(
            renew(&app, &tok, "sess_1", EVE).await.0,
            StatusCode::UNAUTHORIZED,
            "{:?}",
            a.purpose
        );
    }
    // Through the tunnel (a loopback peer), or with no known peer: refused before anything else.
    for peer in [Some("127.0.0.1:5000"), None] {
        assert_eq!(
            renew(&app, &live, "sess_1", peer).await.0,
            StatusCode::FORBIDDEN,
            "{peer:?}"
        );
    }
    // Another eve session: 409.
    assert_eq!(
        renew(&app, &live, "sess_other", EVE).await.0,
        StatusCode::CONFLICT
    );
    // Another member, with no open turn of their own: 403.
    let bob = turn_token(&t, "bob", Some(conv), now + 60);
    assert_eq!(
        renew(&app, &bob, "sess_1", EVE).await.0,
        StatusCode::FORBIDDEN
    );
    // A token bound to no conversation, or to an unknown one: 403.
    let none = turn_token(&t, "ann", None, now + 60);
    assert_eq!(
        renew(&app, &none, "sess_1", EVE).await.0,
        StatusCode::FORBIDDEN
    );
    let unknown = turn_token(&t, "ann", Some(Uuid::new_v4()), now + 60);
    assert_eq!(
        renew(&app, &unknown, "sess_1", EVE).await.0,
        StatusCode::FORBIDDEN
    );
    // Still fine here...
    assert_eq!(renew(&app, &live, "sess_1", EVE).await.0, StatusCode::OK);
    let pool = admin_pool().await;
    // ...until the turn is 2 h old, so an eve that never reports it settled cannot renew it
    // forever (ORY-290),
    sqlx::query(
        "update conversation_turns set started_at = now() - interval '2 hours 1 minute' \
         where tenant_id = $1",
    )
    .bind(t.as_str())
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        renew(&app, &live, "sess_1", EVE).await.0,
        StatusCode::FORBIDDEN
    );
    sqlx::query("update conversation_turns set started_at = now() where tenant_id = $1")
        .bind(t.as_str())
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(renew(&app, &live, "sess_1", EVE).await.0, StatusCode::OK);
    // or the turn settles,
    sqlx::query("update conversation_turns set settled_at = now() where tenant_id = $1")
        .bind(t.as_str())
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        renew(&app, &live, "sess_1", EVE).await.0,
        StatusCode::FORBIDDEN
    );
    // or the conversation finishes.
    sqlx::query("update conversation_turns set settled_at = null where tenant_id = $1")
        .bind(t.as_str())
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(renew(&app, &live, "sess_1", EVE).await.0, StatusCode::OK);
    sqlx::query("update conversations set finished_at = now() where tenant_id = $1")
        .bind(t.as_str())
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        renew(&app, &live, "sess_1", EVE).await.0,
        StatusCode::FORBIDDEN
    );
}

/// ORY-91: an approval decided after the turn token expired. The held token is refused on `/mcp`,
/// renewal for the turn still waiting on the approval succeeds, and the approved call runs.
#[tokio::test]
#[ignore]
async fn an_approval_decided_after_the_token_expired_runs_once_renewed() {
    let s = app_store().await;
    let t = tenant();
    let conv = open_turn(&t).await;
    let pool = admin_pool().await;
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'bot', 'web.submit_form', false, $2, 'admin')",
    )
    .bind(t.as_str())
    .bind(OffsetDateTime::now_utc() + Duration::hours(1))
    .execute(&pool)
    .await
    .unwrap();
    let backend = Arc::new(Recorder::default());
    let app = app(s.clone(), backend.clone());
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let params = json!({
        "name": "web.submit_form",
        "arguments": { "url": "https://example.com/f", "fields": { "q": "x" } },
    });

    // Asked with a live token; the turn now pauses on the approval.
    let asked = turn_token(&t, "ann", Some(conv), now + 300);
    let (status, out) = rpc(&app, Some(&asked), "tools/call", params.clone()).await;
    assert_eq!(status, StatusCode::OK, "{out}");
    assert_eq!(
        out["result"]["structuredContent"]["status"],
        "needs_approval"
    );
    let approval: Uuid = out["result"]["structuredContent"]["approval"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();

    // Decided 11 minutes later: the same token, now expired.
    let mut tx = s.begin(&t).await.unwrap();
    assert!(
        common::approve(&mut tx, approval, &MemberId::parse("ann").unwrap())
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    let held = turn_token(&t, "ann", Some(conv), now - 360);
    let (status, _) = rpc(&app, Some(&held), "tools/call", params.clone()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(backend.0.load(Ordering::SeqCst), 0);

    // eve renews before the call, and the approved call runs once.
    let (status, body) = renew(&app, &held, "sess_1", EVE).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let fresh = body["assertion"].as_str().unwrap();
    let (status, out) = rpc(&app, Some(fresh), "tools/call", params).await;
    assert_eq!(status, StatusCode::OK, "{out}");
    assert_eq!(out["result"]["isError"], false, "{out}");
    assert_eq!(out["result"]["structuredContent"]["title"], "submitted");
    assert_eq!(backend.0.load(Ordering::SeqCst), 1);

    // Fail closed: a member removed while the approval waited renews nothing.
    sqlx::query("delete from members where tenant_id = $1 and id = 'ann'")
        .bind(t.as_str())
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        renew(&app, &held, "sess_1", EVE).await.0,
        StatusCode::FORBIDDEN
    );
}
