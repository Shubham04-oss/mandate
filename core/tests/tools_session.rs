//! Browser sessions (docs/tools.md 3.2, 7 and 12). Live tests: need DATABASE_URL (a superuser),
//! run with `--ignored`. AgentCore is a fake; nothing leaves the machine.
mod api_support;
mod common;
use api_support::{WEB, add_member, sign_in, state, team_agent};
use async_trait::async_trait;
use axum::body::Body;
use common::{admin_pool, app_store};
use http::StatusCode;
use http_body_util::BodyExt;
use mandate::assertion::Assertion;
use mandate::documents;
use mandate::gate::{Outcome, authorize};
use mandate::identity::{EventSource, IdentityError, UserLookup, sync_directory};
use mandate::ids::{AgentId, MemberId, TenantId, ToolId};
use mandate::policy::{Effect, Policy};
use mandate::store::Store;
use mandate::tools::session::{
    Action, SessionBackend, SessionPage, Sessions, Started, close_for_member, sweep, tools,
};
use mandate::tools::{Tool, ToolError};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

const LIVE: &str = "https://live.example/presigned?X-Amz-Signature=planted-live-secret";

#[derive(Default)]
struct FakeBrowser {
    calls: Mutex<Vec<String>>,
    stopped: Mutex<Vec<String>>,
    fail_visit: bool,
    /// How long `start` takes (a slow AgentCore).
    start_delay: std::time::Duration,
    /// `visit` never returns.
    hang_visit: bool,
    /// Notified as `start` returns.
    started: tokio::sync::Notify,
    /// `read` returns a title Postgres can't store (a NUL byte).
    unstorable_read: bool,
    /// `read` waits for `release_read` once it has notified `reading` (a slow page).
    block_read: bool,
    reading: tokio::sync::Notify,
    release_read: tokio::sync::Notify,
}

impl FakeBrowser {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
    fn log(&self, s: String) {
        self.calls.lock().unwrap().push(s);
    }
}

fn page(host: &str) -> SessionPage {
    SessionPage {
        title: "Title".into(),
        text: "Text".into(),
        host: host.into(),
    }
}

#[async_trait]
impl SessionBackend for FakeBrowser {
    async fn start(&self, id: Uuid) -> Result<Started, ToolError> {
        self.log(format!("start {id}"));
        tokio::time::sleep(self.start_delay).await;
        self.started.notify_one();
        Ok(Started {
            session: format!("be-{id}"),
            page_target: "target-1".into(),
        })
    }
    async fn visit(
        &self,
        s: &Started,
        url: &Url,
        hosts: &[String],
    ) -> Result<SessionPage, ToolError> {
        self.log(format!("visit {} {}", s.session, hosts.join(",")));
        if self.fail_visit {
            return Err(ToolError::Backend("redirected to a disallowed url".into()));
        }
        if self.hang_visit {
            std::future::pending::<()>().await;
        }
        Ok(page(url.host_str().unwrap()))
    }
    async fn read(&self, s: &Started, hosts: &[String]) -> Result<SessionPage, ToolError> {
        self.log(format!("read {}", s.session));
        if self.block_read {
            self.reading.notify_one();
            self.release_read.notified().await;
        }
        let mut p = page(&hosts[0]);
        if self.unstorable_read {
            p.title = "Ti\0tle".into();
        }
        Ok(p)
    }
    async fn act(
        &self,
        s: &Started,
        actions: &[Action],
        hosts: &[String],
    ) -> Result<SessionPage, ToolError> {
        self.log(format!("act {} {}", s.session, actions.len()));
        Ok(page(&hosts[0]))
    }
    async fn stop(&self, session: &str) -> Result<(), ToolError> {
        self.stopped.lock().unwrap().push(session.to_owned());
        Ok(())
    }
    async fn set_automation(&self, session: &str, enabled: bool) -> Result<(), ToolError> {
        self.log(format!("automation {session} {enabled}"));
        Ok(())
    }
    async fn live_url(&self, _: &str, lifetime: std::time::Duration) -> Result<String, ToolError> {
        self.log(format!("live {}", lifetime.as_secs()));
        Ok(LIVE.into())
    }
}

struct World {
    store: Store,
    backend: Arc<FakeBrowser>,
    sessions: Arc<Sessions>,
    tools: Vec<Arc<dyn Tool>>,
}

impl World {
    async fn new() -> World {
        Self::with(FakeBrowser::default()).await
    }

    async fn with(fake: FakeBrowser) -> World {
        let store = app_store().await;
        let backend = Arc::new(fake);
        let sessions = Arc::new(Sessions {
            store: store.clone(),
            backend: backend.clone(),
            read_hosts: vec!["docs.example.com".into(), "wiki.example.com".into()],
            web_origin: "https://app.example.com".into(),
            driving: Default::default(),
        });
        World {
            tools: tools(sessions.clone()),
            store,
            backend,
            sessions,
        }
    }

    fn tool(&self, id: &str) -> Arc<dyn Tool> {
        self.tools
            .iter()
            .find(|t| t.id().as_str() == id)
            .unwrap()
            .clone()
    }

    async fn call(&self, id: &str, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        self.tool(id).call(who, args).await
    }

    async fn open(&self, who: &Assertion, url: &str) -> String {
        let out = self
            .call("web.session.open", who, json!({ "url": url }))
            .await
            .unwrap();
        out["session"].as_str().unwrap().to_owned()
    }
}

fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}

fn who(t: &TenantId, member: &str, agent: &str, conversation: Option<Uuid>) -> Assertion {
    Assertion {
        tenant: t.clone(),
        member: Some(MemberId::parse(member).unwrap()),
        agent: AgentId::parse(agent).unwrap(),
        space: None,
        principal: None,
        run: None,
        conversation,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: 0,
    }
}

async fn seed(s: &Store, t: &TenantId) {
    for m in ["ann", "bob"] {
        add_member(s, t, m, m, false).await;
        api_support::personal_agent(s, t, &format!("{m}-bot"), m).await;
    }
}

fn refused(r: Result<Value, ToolError>) -> &'static str {
    match r {
        Err(ToolError::Refused(reason)) => reason,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

async fn state_of(t: &TenantId, id: &str) -> (String, Option<String>, bool) {
    sqlx::query_as(
        "select state, closed_reason, stopped_at is not null from browser_sessions \
         where tenant_id = $1 and id = $2::uuid",
    )
    .bind(t.as_str())
    .bind(id)
    .fetch_one(&admin_pool().await)
    .await
    .unwrap()
}

/// `state_of` once a sweep has stopped the session, waiting up to 5 s: a parallel test's sweep
/// walks every tenant, so it may still hold or be stopping this one's rows.
async fn swept(t: &TenantId, id: &str) -> (String, Option<String>, bool) {
    for _ in 0..50 {
        let row = state_of(t, id).await;
        if row.2 {
            return row;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    state_of(t, id).await
}

#[tokio::test]
#[ignore]
async fn open_splits_read_hosts_from_one_external_host_and_returns_the_host_only() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let open = w.tool("web.session.open");
    assert_eq!(
        open.effect(&json!({ "url": "https://docs.example.com/a" })),
        Effect::Read
    );
    assert_eq!(
        open.effect(&json!({ "url": "https://shop.example.com/a" })),
        Effect::External
    );
    let out = w
        .call(
            "web.session.open",
            &ann,
            json!({ "url": "https://docs.example.com/a?token=x" }),
        )
        .await
        .unwrap();
    assert_eq!(out["host"], "docs.example.com");
    assert!(!out.to_string().contains("token=x"));
    assert!(out["expires_at"].is_string());
    w.open(&ann, "https://shop.example.com/cart").await;
    let calls = w.backend.calls();
    assert!(
        calls[1].ends_with(" docs.example.com,wiki.example.com"),
        "{calls:?}"
    );
    // An external open reaches its own host and that host's www twin, nothing else.
    assert!(
        calls[3].ends_with(" shop.example.com,www.shop.example.com"),
        "{calls:?}"
    );
    // Neither the AgentCore session id nor a live view URL reaches the agent.
    assert!(out.get("live_view_url").is_none());
    // the backend's id is a JSON string starting "be-"; a bare "be-" can occur inside any uuid
    assert!(!out.to_string().contains("\"be-"));
}

#[tokio::test]
#[ignore]
async fn another_tenant_agent_conversation_or_speaker_finds_nothing() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let conv = Uuid::new_v4();
    let ann = who(&t, "ann", "ann-bot", Some(conv));
    let id = w.open(&ann, "https://docs.example.com/").await;
    let args = json!({ "session": id });
    let t2 = tenant();
    seed(&w.store, &t2).await;
    let mut other_agent = ann.clone();
    other_agent.agent = AgentId::parse("bob-bot").unwrap();
    for stranger in [
        who(&t2, "ann", "ann-bot", Some(conv)),
        other_agent,
        who(&t, "ann", "ann-bot", Some(Uuid::new_v4())),
        who(&t, "ann", "ann-bot", None),
        who(&t, "bob", "ann-bot", Some(conv)),
    ] {
        for tool in [
            "web.session.read",
            "web.session.close",
            "web.session.handoff",
        ] {
            let mut a = args.clone();
            if tool == "web.session.handoff" {
                a["reason"] = json!("log in");
            }
            assert_eq!(
                refused(w.call(tool, &stranger, a).await),
                "not_found",
                "{tool}"
            );
        }
        let act = json!({ "session": id, "actions": [{ "type": "press", "key": "Enter" }] });
        assert_eq!(
            refused(w.call("web.session.act", &stranger, act).await),
            "not_found"
        );
    }
    // The opener still has it.
    w.call("web.session.read", &ann, args).await.unwrap();
}

/// A read in a member's conversation is kept for them under the arguments eve sent, so the relay
/// links its card even when the session id came in another form (ORY-158).
#[tokio::test]
#[ignore]
async fn a_session_read_in_a_conversation_is_kept_under_the_arguments_eve_sent() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let conv = Uuid::new_v4();
    let ann = who(&t, "ann", "ann-bot", Some(conv));
    let id = w.open(&ann, "https://docs.example.com/a?token=x").await;
    // The same id in upper case: the tool accepts it, and it hashes unlike the canonical form.
    let args = json!({ "session": id.to_uppercase() });
    let out = w
        .call("web.session.read", &ann, args.clone())
        .await
        .unwrap();
    assert_eq!(out["title"], "Title");
    let tool = ToolId::parse("web.session.read").unwrap();
    let mut tx = w.store.begin(&t).await.unwrap();
    let card = documents::settle(&mut tx, conv, "call_1", &tool, &args)
        .await
        .unwrap()
        .expect("the read's document, linked by eve's own arguments");
    assert_eq!(card["title"], "Title");
    // the host only, as the result has it
    assert_eq!(card["url"], "docs.example.com");
    assert_eq!(card["member"], "ann");
    tx.commit().await.unwrap();
}

/// As with `web.read_page`, a page that can't be recorded still reaches the agent (ORY-158).
#[tokio::test]
#[ignore]
async fn a_failed_record_never_fails_a_session_read() {
    let w = World::with(FakeBrowser {
        unstorable_read: true,
        ..Default::default()
    })
    .await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://docs.example.com/").await;
    let out = w
        .call("web.session.read", &ann, json!({ "session": id }))
        .await
        .unwrap();
    assert_eq!(out["text"], "Text");
    let mut tx = w.store.begin(&t).await.unwrap();
    let n: i64 = sqlx::query_scalar("select count(*) from documents")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
#[ignore]
async fn act_stays_on_the_sessions_hosts() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://shop.example.com/").await;
    let off = json!({ "session": id, "actions": [
        { "type": "click", "selector": "#buy" },
        { "type": "navigate", "url": "https://evil.example.net/?d=secret" }
    ] });
    let r = w.call("web.session.act", &ann, off).await;
    assert!(matches!(r, Err(ToolError::InvalidArgs(_))), "{r:?}");
    assert!(!w.backend.calls().iter().any(|c| c.starts_with("act")));
    let on = json!({ "session": id, "actions": [
        { "type": "navigate", "url": "https://shop.example.com/checkout" }
    ] });
    w.call("web.session.act", &ann, on).await.unwrap();
}

#[tokio::test]
#[ignore]
async fn while_a_person_drives_every_agent_call_but_close_is_refused() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://shop.example.com/").await;
    sqlx::query(
        "update browser_sessions set state = 'human' where tenant_id = $1 and id = $2::uuid",
    )
    .bind(t.as_str())
    .bind(&id)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let s = json!({ "session": id });
    assert_eq!(
        refused(w.call("web.session.read", &ann, s.clone()).await),
        "human_in_control"
    );
    let act = json!({ "session": id, "actions": [{ "type": "click", "selector": "a" }] });
    assert_eq!(
        refused(w.call("web.session.act", &ann, act).await),
        "human_in_control"
    );
    let h = json!({ "session": id, "reason": "sign in" });
    assert_eq!(
        refused(w.call("web.session.handoff", &ann, h).await),
        "human_in_control"
    );
    // Close ends it (and would cancel a handoff); closing again is done.
    assert_eq!(
        w.call("web.session.close", &ann, s.clone()).await.unwrap()["closed"],
        true
    );
    assert_eq!(
        state_of(&t, &id).await,
        ("closed".into(), Some("agent".into()), true)
    );
    assert_eq!(
        w.call("web.session.close", &ann, s.clone()).await.unwrap()["closed"],
        true
    );
    assert_eq!(
        refused(w.call("web.session.read", &ann, s).await),
        "not_found"
    );
    assert_eq!(*w.backend.stopped.lock().unwrap(), vec![format!("be-{id}")]);
}

#[tokio::test]
#[ignore]
async fn a_handoff_waits_as_a_tool_task_that_release_completes() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://shop.example.com/").await;
    let h = json!({ "session": id, "reason": "sign in" });
    let out = w
        .call("web.session.handoff", &ann, h.clone())
        .await
        .unwrap();
    assert_eq!(
        (out["status"].as_str(), out["kind"].as_str()),
        (Some("pending"), Some("tool_task"))
    );
    assert_eq!(
        out["takeover_url"],
        format!("https://app.example.com/browser/{id}")
    );
    let task = out["pending"].as_str().unwrap().to_owned();
    assert_eq!(state_of(&t, &id).await.0, "human");
    assert!(
        w.backend
            .calls()
            .contains(&format!("automation be-{id} false"))
    );
    // While the person drives, the agent waits.
    assert_eq!(
        refused(w.call("web.session.handoff", &ann, h).await),
        "human_in_control"
    );
    let created = task_events(&t, "tool_task.created.v1").await;
    assert_eq!(
        created,
        vec![json!({ "task": task, "kind": "browser_handoff", "agent": "ann-bot" })]
    );
    let release = format!("/v1/browser/sessions/{id}/release");
    assert_eq!(
        web(&w, "POST", &release, &t, Some("ann")).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(task_state(&t, &task).await, "done");
    assert_eq!(
        task_events(&t, "tool_task.completed.v1").await,
        vec![json!({ "task": task, "outcome": "done" })]
    );
}

async fn task_state(t: &TenantId, id: &str) -> String {
    sqlx::query_scalar("select state from pending_items where tenant_id = $1 and id = $2::uuid")
        .bind(t.as_str())
        .bind(id)
        .fetch_one(&admin_pool().await)
        .await
        .unwrap()
}

async fn task_events(t: &TenantId, ty: &str) -> Vec<Value> {
    sqlx::query_scalar::<_, sqlx::types::Json<Value>>(
        "select data from outbox where tenant_id = $1 and type = $2 order by seq",
    )
    .bind(t.as_str())
    .bind(ty)
    .fetch_all(&admin_pool().await)
    .await
    .unwrap()
    .into_iter()
    .map(|j| j.0)
    .collect()
}

#[tokio::test]
#[ignore]
async fn closing_or_outliving_a_handed_off_session_ends_its_task() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let h = |id: &str| json!({ "session": id, "reason": "sign in" });
    // Closed by the agent: cancelled.
    let closed = w.open(&ann, "https://shop.example.com/").await;
    let out = w
        .call("web.session.handoff", &ann, h(&closed))
        .await
        .unwrap();
    let first = out["pending"].as_str().unwrap().to_owned();
    w.call("web.session.close", &ann, json!({ "session": closed }))
        .await
        .unwrap();
    assert_eq!(task_state(&t, &first).await, "cancelled");
    // Past its TTL: the sweep ends it `expired`.
    let lapsed = w.open(&ann, "https://shop.example.com/").await;
    let out = w
        .call("web.session.handoff", &ann, h(&lapsed))
        .await
        .unwrap();
    let second = out["pending"].as_str().unwrap().to_owned();
    // The sweep visits every tenant row.
    sqlx::query("insert into tenants (id, workos_org_id) values ($1, $1)")
        .bind(t.as_str())
        .execute(&admin_pool().await)
        .await
        .unwrap();
    sqlx::query(
        "update browser_sessions set expires_at = now() - interval '1 minute' \
         where tenant_id = $1 and id = $2::uuid",
    )
    .bind(t.as_str())
    .bind(&lapsed)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    sweep(&w.store, w.backend.as_ref(), OffsetDateTime::now_utc())
        .await
        .unwrap();
    // A parallel test's sweep may be the one ending it; it stops the session after that commits.
    assert_eq!(
        swept(&t, &lapsed).await,
        ("closed".into(), Some("expired".into()), true)
    );
    assert_eq!(task_state(&t, &second).await, "expired");
    assert_eq!(
        task_events(&t, "tool_task.completed.v1").await,
        vec![
            json!({ "task": first, "outcome": "cancelled" }),
            json!({ "task": second, "outcome": "expired" }),
        ]
    );
    // A release after the task ended changes nothing more.
    let release = format!("/v1/browser/sessions/{lapsed}/release");
    assert_eq!(
        web(&w, "POST", &release, &t, Some("ann")).await.0,
        StatusCode::CONFLICT
    );
}

#[tokio::test]
#[ignore]
async fn two_open_sessions_per_conversation() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    w.open(&ann, "https://a.example.com/").await;
    let second = w.open(&ann, "https://b.example.com/").await;
    let r = w
        .call(
            "web.session.open",
            &ann,
            json!({ "url": "https://c.example.com/" }),
        )
        .await;
    assert_eq!(refused(r), "limit");
    w.call("web.session.close", &ann, json!({ "session": second }))
        .await
        .unwrap();
    w.open(&ann, "https://c.example.com/").await;
}

#[tokio::test]
#[ignore]
async fn a_failed_open_closes_and_stops_its_session() {
    let w = World::with(FakeBrowser {
        fail_visit: true,
        ..FakeBrowser::default()
    })
    .await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let r = w
        .call(
            "web.session.open",
            &ann,
            json!({ "url": "https://a.example.com/" }),
        )
        .await;
    assert!(matches!(r, Err(ToolError::Backend(_))));
    let (state, reason, stopped): (String, Option<String>, bool) = sqlx::query_as(
        "select state, closed_reason, stopped_at is not null from browser_sessions where tenant_id = $1",
    )
    .bind(t.as_str())
    .fetch_one(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(
        (state.as_str(), reason.as_deref(), stopped),
        ("closed", Some("error"), true)
    );
}

/// The conversation's rows that still count against its open limit.
async fn unclosed(t: &TenantId) -> i64 {
    sqlx::query_scalar(
        "select count(*) from browser_sessions where tenant_id = $1 and state <> 'closed'",
    )
    .bind(t.as_str())
    .fetch_one(&admin_pool().await)
    .await
    .unwrap()
}

/// Waits (up to 5 s) for the cleanup a dropped open spawns.
async fn stopped_soon(w: &World, session: &str) -> bool {
    for _ in 0..50 {
        if w.backend
            .stopped
            .lock()
            .unwrap()
            .iter()
            .any(|s| s == session)
        {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    false
}

/// The backend session `start` made in this world (the only one).
fn started_session(w: &World) -> String {
    let calls = w.backend.calls();
    let id = calls[0].strip_prefix("start ").unwrap();
    format!("be-{id}")
}

#[tokio::test]
#[ignore]
async fn an_open_dropped_right_after_start_stops_its_session() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let tool = w.tool("web.session.open");
    let open = tool.call(&ann, json!({ "url": "https://a.example.com/" }));
    // The caller goes away (the MCP timeout) as soon as AgentCore has started the session.
    tokio::select! {
        biased;
        r = open => panic!("the open finished first: {r:?}"),
        () = w.backend.started.notified() => {}
    }
    let session = started_session(&w);
    assert!(stopped_soon(&w, &session).await, "{session} still runs");
    assert_eq!(unclosed(&t).await, 0);
}

#[tokio::test]
#[ignore]
async fn an_open_dropped_during_its_visit_closes_and_stops_its_session() {
    let w = World::with(FakeBrowser {
        hang_visit: true,
        ..FakeBrowser::default()
    })
    .await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let open = w.call(
        "web.session.open",
        &ann,
        json!({ "url": "https://a.example.com/" }),
    );
    let dropped = tokio::time::timeout(std::time::Duration::from_secs(2), open).await;
    assert!(dropped.is_err(), "{dropped:?}");
    let session = started_session(&w);
    assert!(stopped_soon(&w, &session).await, "{session} still runs");
    // Closed, so it no longer counts against the conversation's two.
    assert_eq!(unclosed(&t).await, 0);
}

#[tokio::test]
#[ignore]
async fn a_slow_open_ends_before_the_mcp_timeout_and_cleans_up() {
    // Start takes 30 s and the visit never returns: one 50 s deadline covers both.
    let w = World::with(FakeBrowser {
        start_delay: std::time::Duration::from_secs(30),
        hang_visit: true,
        ..FakeBrowser::default()
    })
    .await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let open = w.call(
        "web.session.open",
        &ann,
        json!({ "url": "https://a.example.com/" }),
    );
    // Under the 60 s MCP handler timeout.
    let r = tokio::time::timeout(std::time::Duration::from_secs(58), open)
        .await
        .expect("the open outlived the MCP timeout");
    assert!(matches!(r, Err(ToolError::Backend(_))), "{r:?}");
    let session = started_session(&w);
    assert!(w.backend.stopped.lock().unwrap().contains(&session));
    let (state, reason, stopped): (String, Option<String>, bool) = sqlx::query_as(
        "select state, closed_reason, stopped_at is not null from browser_sessions where tenant_id = $1",
    )
    .bind(t.as_str())
    .fetch_one(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(
        (state.as_str(), reason.as_deref(), stopped),
        ("closed", Some("error"), true)
    );
}

#[tokio::test]
#[ignore]
async fn a_failed_handoff_write_leaves_the_agent_driving() {
    let w = World::new().await;
    // Fails the handoff's task event for tenants named `thofail-…`.
    sqlx::raw_sql(
        // the grants lock of common::app_store: concurrent DDL on outbox fails one side
        "begin; select pg_advisory_xact_lock(4242); \
         create or replace function test_fail_handoff_publish() returns trigger language plpgsql as $$ \
         begin if new.tenant_id like 'thofail-%' and new.type = 'tool_task.created.v1' \
         then raise exception 'publish failed (test)'; end if; return new; end $$; \
         create or replace trigger test_fail_handoff_publish before insert on outbox \
         for each row execute function test_fail_handoff_publish(); commit;",
    )
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let t = TenantId::parse(&format!("thofail-{}", Uuid::new_v4().simple())).unwrap();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://shop.example.com/").await;
    let h = json!({ "session": id, "reason": "sign in" });
    let r = w.call("web.session.handoff", &ann, h).await;
    assert!(matches!(r, Err(ToolError::Backend(_))), "{r:?}");
    assert_eq!(state_of(&t, &id).await.0, "open");
    // AgentCore's automation is still on: the agent can keep driving.
    let last = w
        .backend
        .calls()
        .into_iter()
        .rfind(|c| c.starts_with("automation "));
    assert!(
        last.as_deref().is_none_or(|c| c.ends_with(" true")),
        "automation left off: {last:?}"
    );
    w.call("web.session.read", &ann, json!({ "session": id }))
        .await
        .unwrap();
}

#[tokio::test]
#[ignore]
async fn a_handoff_whose_commit_fails_turns_automation_back_on() {
    let w = World::new().await;
    // Fails at commit, after AgentCore was told, for tenants named `thocommit-…`.
    sqlx::raw_sql(
        // the grants lock of common::app_store: concurrent DDL on outbox fails one side
        "begin; select pg_advisory_xact_lock(4242); \
         create or replace function test_fail_handoff_commit() returns trigger language plpgsql as $$ \
         begin if new.tenant_id like 'thocommit-%' \
         then raise exception 'commit failed (test)'; end if; return new; end $$; \
         drop trigger if exists test_fail_handoff_commit on tool_tasks; \
         create constraint trigger test_fail_handoff_commit after insert on tool_tasks \
         deferrable initially deferred for each row execute function test_fail_handoff_commit(); commit;",
    )
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let t = TenantId::parse(&format!("thocommit-{}", Uuid::new_v4().simple())).unwrap();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://shop.example.com/").await;
    let h = json!({ "session": id, "reason": "sign in" });
    let r = w.call("web.session.handoff", &ann, h).await;
    assert!(matches!(r, Err(ToolError::Backend(_))), "{r:?}");
    assert_eq!(state_of(&t, &id).await.0, "open");
    let automation: Vec<String> = w
        .backend
        .calls()
        .into_iter()
        .filter(|c| c.starts_with("automation "))
        .collect();
    assert_eq!(
        automation,
        vec![
            format!("automation be-{id} false"),
            format!("automation be-{id} true")
        ]
    );
}

#[tokio::test]
#[ignore]
async fn the_web_shows_the_host_a_read_session_opened() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    // The second read host: the view must not show the first.
    let id = w.open(&ann, "https://wiki.example.com/page").await;
    let (st, _, view) = web(
        &w,
        "GET",
        &format!("/v1/browser/sessions/{id}"),
        &t,
        Some("ann"),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(view["host"], "wiki.example.com");
    // The session may still reach every read host.
    let calls = w.backend.calls();
    assert!(calls[1].contains("docs.example.com"), "{calls:?}");
}

fn policy() -> Policy {
    Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn an_approval_for_act_on_one_session_cannot_be_spent_on_another() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'ann-bot', 'web.session.act', true, now() + interval '1 hour', 'admin')",
    )
    .bind(t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let tool = ToolId::parse("web.session.act").unwrap();
    let act = |session: &str| json!({ "session": session, "actions": [{ "type": "click", "selector": "#pay" }] });
    let (a, b) = (Uuid::new_v4().to_string(), Uuid::new_v4().to_string());
    let now = OffsetDateTime::now_utc();
    let ask = |args: Value| {
        let (s, who) = (w.store.clone(), ann.clone());
        let tool = tool.clone();
        async move { authorize(&s, &policy(), &who, &tool, Effect::External, &args, now).await }
    };
    let Outcome::Ask { approval } = ask(act(&a)).await else {
        panic!("act must ask");
    };
    let mut tx = w.store.begin(&t).await.unwrap();
    assert!(
        common::approve(&mut tx, approval, &MemberId::parse("ann").unwrap())
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    // Session B asks anew; the approval for A is still there for A.
    let Outcome::Ask { approval: other } = ask(act(&b)).await else {
        panic!("B must ask");
    };
    assert_ne!(other, approval);
    assert_eq!(ask(act(&a)).await, Outcome::Run);
}

async fn conversation(t: &TenantId, id: Uuid, finished: bool) {
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, finished_at) \
         values ($1, $2, 'ann', 'ann-bot', 'eve-1', 'x', 'idle', case when $3 then now() end)",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(finished)
    .execute(&admin_pool().await)
    .await
    .unwrap();
}

#[tokio::test]
#[ignore]
async fn the_sweep_stops_expired_idle_and_finished_sessions_and_a_removed_members() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    // The sweep walks the tenants table.
    sqlx::query("insert into tenants (id, workos_org_id) values ($1, $1)")
        .bind(t.as_str())
        .execute(&admin_pool().await)
        .await
        .unwrap();
    let (live, done) = (Uuid::new_v4(), Uuid::new_v4());
    conversation(&t, live, false).await;
    conversation(&t, done, true).await;
    let ann = who(&t, "ann", "ann-bot", Some(live));
    let expired = w.open(&ann, "https://a.example.com/").await;
    let idle = w.open(&ann, "https://b.example.com/").await;
    let finished = w
        .open(
            &who(&t, "ann", "ann-bot", Some(done)),
            "https://c.example.com/",
        )
        .await;
    let kept = w
        .open(&who(&t, "ann", "ann-bot", None), "https://d.example.com/")
        .await;
    let bobs = w
        .open(&who(&t, "bob", "bob-bot", None), "https://e.example.com/")
        .await;
    let pool = admin_pool().await;
    sqlx::query(
        "update browser_sessions set expires_at = now() - interval '1 second' where id = $1::uuid",
    )
    .bind(&expired)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("update browser_sessions set last_used_at = now() - interval '11 minutes' where id = $1::uuid")
        .bind(&idle)
        .execute(&pool)
        .await
        .unwrap();
    // Bob leaves: his sessions close in the removal transaction; the sweep stops them.
    let mut tx = w.store.begin(&t).await.unwrap();
    close_for_member(&mut tx, &MemberId::parse("bob").unwrap())
        .await
        .unwrap();
    tx.commit().await.unwrap();
    // Stopping it is the sweep's (a parallel test's may already have).
    let (state, reason, _) = state_of(&t, &bobs).await;
    assert_eq!(
        (state.as_str(), reason.as_deref()),
        ("closed", Some("member_removed"))
    );
    // Another sweep (another core task's, or a parallel test's) may get there first, so check the
    // rows, not which backend stopped them.
    let rival = FakeBrowser::default();
    sweep(&w.store, &rival, OffsetDateTime::now_utc())
        .await
        .unwrap();
    sweep(&w.store, w.backend.as_ref(), OffsetDateTime::now_utc())
        .await
        .unwrap();
    for (id, reason) in [
        (&expired, "expired"),
        (&idle, "idle"),
        (&finished, "conversation_finished"),
        (&bobs, "member_removed"),
    ] {
        assert_eq!(
            swept(&t, id).await,
            ("closed".into(), Some(reason.into()), true),
            "{reason}"
        );
    }
    assert_eq!(state_of(&t, &kept).await, ("open".into(), None, false));
    // A later pass, by either sweep, stops none of this test's sessions again.
    let mine = [&expired, &idle, &finished, &bobs, &kept].map(|id| format!("be-{id}"));
    let stopped_here = |b: &FakeBrowser| {
        b.stopped
            .lock()
            .unwrap()
            .iter()
            .filter(|s| mine.contains(s))
            .count()
    };
    let before = (stopped_here(&rival), stopped_here(w.backend.as_ref()));
    sweep(&w.store, &rival, OffsetDateTime::now_utc())
        .await
        .unwrap();
    sweep(&w.store, w.backend.as_ref(), OffsetDateTime::now_utc())
        .await
        .unwrap();
    assert_eq!(
        (stopped_here(&rival), stopped_here(w.backend.as_ref())),
        before
    );
}

/// One request to the browser routes as `member` (`None`: signed out).
async fn web(
    w: &World,
    method: &str,
    uri: &str,
    t: &TenantId,
    member: Option<&str>,
) -> (StatusCode, http::HeaderMap, Value) {
    let router = mandate::api::with_routes(
        mandate::api::browser::routes(w.sessions.clone()),
        state(w.store.clone()),
    );
    let mut req = http::Request::builder()
        .method(method)
        .uri(uri)
        .header("x-mandate", "1")
        .header(http::header::ORIGIN, WEB);
    if let Some(m) = member {
        let token = sign_in(&w.store, t, m).await;
        req = req.header(http::header::COOKIE, format!("mandate_session={token}"));
    }
    let res = router
        .oneshot(req.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let (status, headers) = (res.status(), res.headers().clone());
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        headers,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
#[ignore]
async fn the_live_view_goes_only_to_the_opener_or_a_decider_and_is_not_stored() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    add_member(&w.store, &t, "cat", "cat", false).await;
    add_member(&w.store, &t, "dan", "dan", false).await;
    // A team bot Ann and Cat may use; Dan is outside the team.
    team_agent(&w.store, &t, "team-bot", "ops", &["ann", "cat"]).await;
    let ann = who(&t, "ann", "team-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://shop.example.com/").await;
    let live = format!("/v1/browser/sessions/{id}/live");
    let (s, h, body) = web(&w, "POST", &live, &t, Some("ann")).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(body["url"], LIVE);
    assert_eq!(h.get(http::header::CACHE_CONTROL).unwrap(), "no-store");
    // Cat may decide Ann's approvals on the team bot, but none names this session yet.
    for m in ["cat", "dan"] {
        assert_eq!(
            web(&w, "POST", &live, &t, Some(m)).await.0,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        web(&w, "POST", &live, &t, None).await.0,
        StatusCode::UNAUTHORIZED
    );
    // A pending act approval naming the session lets its deciders watch, and only them.
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'team-bot', 'web.session.act', false, now() + interval '1 hour', 'admin')",
    )
    .bind(t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let args = json!({ "session": id, "actions": [{ "type": "click", "selector": "#pay" }] });
    let out = authorize(
        &w.store,
        &policy(),
        &ann,
        &ToolId::parse("web.session.act").unwrap(),
        Effect::External,
        &args,
        OffsetDateTime::now_utc(),
    )
    .await;
    assert!(matches!(out, Outcome::Ask { .. }));
    assert_eq!(
        web(&w, "POST", &live, &t, Some("cat")).await.0,
        StatusCode::OK
    );
    assert_eq!(
        web(&w, "POST", &live, &t, Some("dan")).await.0,
        StatusCode::NOT_FOUND
    );
    // Only the opener takes over, and the agent is then refused until release.
    let take = format!("/v1/browser/sessions/{id}/takeover");
    assert_eq!(
        web(&w, "POST", &take, &t, Some("cat")).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        web(&w, "POST", &take, &t, Some("ann")).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        web(&w, "POST", &take, &t, Some("ann")).await.0,
        StatusCode::CONFLICT
    );
    // While Ann drives, only she sees the live view (docs/tools.md 3.2).
    assert_eq!(
        web(&w, "POST", &live, &t, Some("cat")).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        web(&w, "POST", &live, &t, Some("ann")).await.0,
        StatusCode::OK
    );
    let s = json!({ "session": id });
    assert_eq!(
        refused(w.call("web.session.read", &ann, s.clone()).await),
        "human_in_control"
    );
    let (st, _, view) = web(
        &w,
        "GET",
        &format!("/v1/browser/sessions/{id}"),
        &t,
        Some("ann"),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(view["state"], "human");
    assert_eq!(view["host"], "shop.example.com");
    let release = format!("/v1/browser/sessions/{id}/release");
    assert_eq!(
        web(&w, "POST", &release, &t, Some("ann")).await.0,
        StatusCode::NO_CONTENT
    );
    w.call("web.session.read", &ann, s.clone()).await.unwrap();
    let audited: Vec<String> = sqlx::query_scalar(
        "select tool from audit where tenant_id = $1 and tool like 'browser.%' order by id",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(audited, vec!["browser.takeover", "browser.release"]);
    // Closed: no live view.
    w.call("web.session.close", &ann, s).await.unwrap();
    assert_eq!(
        web(&w, "POST", &live, &t, Some("ann")).await.0,
        StatusCode::CONFLICT
    );
    // The live URL is in no event, no audit row and no tool result.
    let leaked: i64 = sqlx::query_scalar(
        "select (select count(*) from outbox where tenant_id = $1 and data::text like '%planted-live-secret%') \
              + (select count(*) from audit where tenant_id = $1 and coalesce(reason, '') like '%planted-live-secret%')",
    )
    .bind(t.as_str())
    .fetch_one(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(leaked, 0);
}

#[tokio::test]
#[ignore]
async fn another_members_or_conversations_act_approval_naming_the_session_gives_no_live_view() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    add_member(&w.store, &t, "cat", "cat", false).await;
    // Ann, Bob and Cat share the team bot: each decides the others' approvals.
    team_agent(&w.store, &t, "team-bot", "ops", &["ann", "bob", "cat"]).await;
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'team-bot', 'web.session.act', false, now() + interval '1 hour', 'admin')",
    )
    .bind(t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let conv = Uuid::new_v4();
    let id = w
        .open(
            &who(&t, "ann", "team-bot", Some(conv)),
            "https://shop.example.com/",
        )
        .await;
    let live = format!("/v1/browser/sessions/{id}/live");
    let ask = |asker: Assertion| {
        let s = w.store.clone();
        let args = json!({ "session": id, "actions": [{ "type": "click", "selector": "#pay" }] });
        async move {
            let tool = ToolId::parse("web.session.act").unwrap();
            let now = OffsetDateTime::now_utc();
            let out = authorize(&s, &policy(), &asker, &tool, Effect::External, &args, now).await;
            assert!(matches!(out, Outcome::Ask { .. }), "{out:?}");
        }
    };
    // Cat names Ann's session from her own conversation: Bob decides it, but sees nothing.
    ask(who(&t, "cat", "team-bot", Some(Uuid::new_v4()))).await;
    // Ann's own approval, but from another conversation: still nothing.
    ask(who(&t, "ann", "team-bot", Some(Uuid::new_v4()))).await;
    for m in ["bob", "cat"] {
        assert_eq!(
            web(&w, "POST", &live, &t, Some(m)).await.0,
            StatusCode::NOT_FOUND,
            "{m}"
        );
    }
    // The opener's own approval from the session's conversation lets its deciders watch.
    ask(who(&t, "ann", "team-bot", Some(conv))).await;
    assert_eq!(
        web(&w, "POST", &live, &t, Some("bob")).await.0,
        StatusCode::OK
    );
}

/// Serves one fixed batch of WorkOS events.
struct Events(Vec<workos::EventSchema>);

impl EventSource for Events {
    fn events_after(
        &self,
        _: Option<String>,
    ) -> futures::stream::BoxStream<'_, Result<workos::EventSchema, IdentityError>> {
        use futures::StreamExt;
        futures::stream::iter(self.0.clone().into_iter().map(Ok)).boxed()
    }
}

struct NoUsers;

#[async_trait]
impl UserLookup for NoUsers {
    async fn user_by_email(&self, _: &str, _: &str) -> Result<Option<String>, IdentityError> {
        Ok(None)
    }
    async fn verified_email(&self, _: &str) -> Result<Option<String>, IdentityError> {
        Ok(None)
    }
    async fn membership_active(&self, _: &str, _: &str) -> Result<bool, IdentityError> {
        Ok(false)
    }
}

/// A recorded `dsync.user.*` event's shape (trimmed); ids sort in the order they are made, as the cursor needs.
fn dsync(kind: &str, org: &str, state: &str) -> workos::EventSchema {
    serde_json::from_value(json!({
        "object": "event", "id": format!("event_{:020}", time::OffsetDateTime::now_utc().unix_timestamp_nanos()), "event": kind,
        "created_at": "2026-11-21T00:00:00.000Z",
        "data": {
            "object": "directory_user", "id": "directory_user_CARL", "directory_id": "directory_01",
            "organization_id": org, "idp_id": "idp-carl", "email": "carl@example.com",
            "first_name": "C", "last_name": "D", "state": state, "raw_attributes": {},
            "custom_attributes": {}, "role": { "slug": "member" },
            "created_at": "2026-11-01T00:00:00.000Z", "updated_at": "2026-11-01T00:00:00.000Z"
        }
    }))
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn a_members_removal_closes_their_sessions_and_hides_their_memory_in_the_removal_transaction()
{
    let w = World::new().await;
    let org = format!("org_{}", Uuid::new_v4().simple().to_string().to_uppercase());
    // The directory cursor is global: start this sync from the beginning.
    sqlx::query("delete from directory_cursor")
        .execute(&admin_pool().await)
        .await
        .unwrap();
    let created = Events(vec![dsync("dsync.user.created", &org, "active")]);
    sync_directory(&w.store, &created, &NoUsers).await.unwrap();
    let t = w.store.tenant_for_org(&org).await.unwrap().unwrap();
    api_support::personal_agent(&w.store, &t, "carl-bot", "directory_user_carl").await;
    let carl = who(&t, "directory_user_carl", "carl-bot", None);
    let id = w.open(&carl, "https://a.example.com/").await;
    sqlx::query(
        "insert into memory_records (tenant_id, id, scope, member, visibility, backend_record, \
         content_hash, written_by, agent) values ($1, $2, 'member', 'directory_user_carl', \
         array['m:directory_user_carl'], $3, '\\x00', 'directory_user_carl', 'carl-bot')",
    )
    .bind(t.as_str())
    .bind(Uuid::new_v4())
    .bind(Uuid::new_v4().to_string())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let gone = Events(vec![dsync("dsync.user.deleted", &org, "inactive")]);
    sync_directory(&w.store, &gone, &NoUsers).await.unwrap();
    // Their memory is hidden at commit too; `memory-purge` deletes what this marked.
    let hidden: bool = sqlx::query_scalar(
        "select bool_and(removed_at is not null) from memory_records where tenant_id = $1",
    )
    .bind(t.as_str())
    .fetch_one(&admin_pool().await)
    .await
    .unwrap();
    assert!(hidden);
    // Stopping it is the sweep's (a parallel test's sweep may already have).
    let (state, reason, _) = state_of(&t, &id).await;
    assert_eq!(
        (state.as_str(), reason.as_deref()),
        ("closed", Some("member_removed"))
    );
    let r = w
        .call("web.session.read", &carl, json!({ "session": id }))
        .await;
    assert_eq!(refused(r), "not_found");
}

#[tokio::test]
#[ignore]
async fn a_slow_browser_call_holds_no_database_lock_or_connection() {
    let w = World::with(FakeBrowser {
        block_read: true,
        ..Default::default()
    })
    .await;
    let t = tenant();
    seed(&w.store, &t).await;
    let ann = who(&t, "ann", "ann-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://shop.example.com/").await;
    let tool = w.tool("web.session.read");
    let call = tokio::spawn({
        let (ann, s) = (ann.clone(), json!({ "session": id }));
        async move { tool.call(&ann, s).await }
    });
    w.backend.reading.notified().await;
    // While AgentCore is slow, the row is not locked: anyone may take it at once.
    let pool = admin_pool().await;
    let taken = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("select 1 from browser_sessions where tenant_id = $1 and id = $2::uuid for update nowait")
            .bind(t.as_str())
            .bind(&id)
            .execute(&mut *tx)
            .await
    })
    .await;
    assert!(
        matches!(taken, Ok(Ok(_))),
        "row locked during a browser call: {taken:?}"
    );
    // The web view answers its opener, and refuses anyone else, without waiting for the call.
    let view = format!("/v1/browser/sessions/{id}");
    for (m, want) in [("ann", StatusCode::OK), ("bob", StatusCode::NOT_FOUND)] {
        let got = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            web(&w, "GET", &view, &t, Some(m)),
        )
        .await;
        assert_eq!(got.map(|r| r.0).ok(), Some(want), "{m}");
    }
    w.backend.release_read.notify_one();
    call.await.unwrap().unwrap();
}

#[tokio::test]
#[ignore]
async fn a_decider_loses_the_view_when_the_opener_takes_control() {
    let w = World::new().await;
    let t = tenant();
    seed(&w.store, &t).await;
    add_member(&w.store, &t, "cat", "cat", false).await;
    team_agent(&w.store, &t, "team-bot", "ops", &["ann", "cat"]).await;
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'team-bot', 'web.session.act', false, now() + interval '1 hour', 'admin')",
    )
    .bind(t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let ann = who(&t, "ann", "team-bot", Some(Uuid::new_v4()));
    let id = w.open(&ann, "https://shop.example.com/").await;
    let args = json!({ "session": id, "actions": [{ "type": "click", "selector": "#pay" }] });
    let tool = ToolId::parse("web.session.act").unwrap();
    let now = OffsetDateTime::now_utc();
    let out = authorize(
        &w.store,
        &policy(),
        &ann,
        &tool,
        Effect::External,
        &args,
        now,
    )
    .await;
    assert!(matches!(out, Outcome::Ask { .. }));
    let live = format!("/v1/browser/sessions/{id}/live");
    let view = format!("/v1/browser/sessions/{id}");
    // A decider's link must be opened at once; the opener's lasts the full 300 s.
    let lives = |w: &World| -> Vec<String> {
        w.backend
            .calls()
            .into_iter()
            .filter(|c| c.starts_with("live "))
            .collect()
    };
    let (s, _, body) = web(&w, "POST", &live, &t, Some("cat")).await;
    assert_eq!(s, StatusCode::OK);
    let expires = OffsetDateTime::parse(
        body["expires_at"].as_str().unwrap(),
        &time::format_description::well_known::Rfc3339,
    )
    .unwrap();
    assert!(expires - OffsetDateTime::now_utc() <= time::Duration::seconds(30));
    assert_eq!(lives(&w), vec!["live 30"]);
    assert_eq!(
        web(&w, "POST", &live, &t, Some("ann")).await.0,
        StatusCode::OK
    );
    assert_eq!(lives(&w), vec!["live 30", "live 300"]);
    assert_eq!(
        web(&w, "GET", &view, &t, Some("cat")).await.0,
        StatusCode::OK
    );
    // Once Ann drives, Cat's page no longer finds the session, so it drops its stream.
    let take = format!("/v1/browser/sessions/{id}/takeover");
    assert_eq!(
        web(&w, "POST", &take, &t, Some("ann")).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        web(&w, "GET", &view, &t, Some("cat")).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        web(&w, "POST", &live, &t, Some("cat")).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        web(&w, "GET", &view, &t, Some("ann")).await.0,
        StatusCode::OK
    );
}
