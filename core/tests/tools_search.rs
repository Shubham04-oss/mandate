//! `web.search` (docs/tools.md 3.4 and 12). Live tests: need DATABASE_URL (a superuser), run with
//! `--ignored`. AgentCore and the guard are fakes; nothing leaves the machine.
mod common;
use async_trait::async_trait;
use common::{admin_pool, app_store};
use mandate::assertion::Assertion;
use mandate::gate::{Outcome, authorize, list};
use mandate::guard::{Guard, GuardError, Verdict};
use mandate::ids::{AgentId, MemberId, TenantId, ToolId};
use mandate::policy::{Effect, Policy};
use mandate::tools::search::{Found, NOTICE, SearchBackend, WebSearch};
use mandate::tools::{Tool, ToolError};
use serde_json::{Value, json};
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use uuid::Uuid;

const PLANTED: &str = "planted-query-7f3a9c";

/// A global subscriber that wants every span and writes nowhere, set before any test here touches
/// a callsite. Without it a test thread with no subscriber can cache a callsite as unwanted while
/// another test's scoped capture is being set, so the capture misses it (ORY-108).
fn trace_everything() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let sink = tracing_subscriber::fmt()
            .with_writer(std::io::sink)
            .with_max_level(tracing::Level::TRACE)
            .finish();
        let _ = tracing::subscriber::set_global_default(sink);
    });
}

#[derive(Default)]
struct FakeSearch {
    queries: Mutex<Vec<String>>,
    fail: bool,
}

#[async_trait]
impl SearchBackend for FakeSearch {
    async fn search(&self, query: &str, max: u8) -> Result<Vec<Found>, ToolError> {
        self.queries.lock().unwrap().push(query.to_owned());
        if self.fail {
            return Err(ToolError::Backend("web search: ThrottlingException".into()));
        }
        Ok((0..max + 2)
            .map(|i| Found {
                title: Some(format!("Result {i}")),
                url: Some(format!("https://example.com/{i}?secret=x")),
                text: "é".repeat(2500),
                published_at: (i == 0).then(|| "2026-11-01T00:00:00Z".into()),
            })
            .collect())
    }
}

struct Blocks(Vec<&'static str>);

#[async_trait]
impl Guard for Blocks {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        Ok(if self.0.iter().any(|b| text.contains(b)) {
            Verdict::Block
        } else {
            Verdict::Pass
        })
    }
}

/// Masks `ann@example.com` as `{EMAIL}`, passes the rest.
struct Masks;

#[async_trait]
impl Guard for Masks {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        Ok(match text.contains("ann@example.com") {
            true => Verdict::Mask(text.replace("ann@example.com", "{EMAIL}")),
            false => Verdict::Pass,
        })
    }
}

#[tokio::test]
#[ignore]
async fn a_masked_query_is_sent_only_masked() {
    let store = app_store().await;
    let t = tenant();
    seed(&t).await;
    let backend = Arc::new(FakeSearch::default());
    let tool = WebSearch::new(store, backend.clone(), Arc::new(Masks));
    tool.call(&who(&t), json!({ "query": "mail from ann@example.com" }))
        .await
        .unwrap();
    assert_eq!(*backend.queries.lock().unwrap(), vec!["mail from {EMAIL}"]);
}

fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}

fn who(t: &TenantId) -> Assertion {
    Assertion {
        tenant: t.clone(),
        member: Some(MemberId::parse("ann").unwrap()),
        agent: AgentId::parse("ann-bot").unwrap(),
        space: None,
        principal: None,
        run: None,
        conversation: None,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: 0,
    }
}

async fn seed(t: &TenantId) {
    sqlx::query(
        "insert into agents (tenant_id, id, kind, owner_member) values ($1, 'ann-bot', 'personal', 'ann')",
    )
    .bind(t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
}

/// Captures everything logged while it lives, at every level, spans included.
#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Write for Captured {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Captured {
    type Writer = Captured;
    fn make_writer(&'a self) -> Captured {
        self.clone()
    }
}

#[tokio::test]
#[ignore]
async fn results_carry_the_notice_and_are_capped() {
    trace_everything();
    let store = app_store().await;
    let t = tenant();
    seed(&t).await;
    let backend = Arc::new(FakeSearch::default());
    let tool = WebSearch::new(store, backend.clone(), Arc::new(Blocks(vec![])));
    assert!(tool.description().contains("outside India"));
    assert_eq!(tool.effect(&Value::Null), Effect::Read);
    let out = tool
        .call(&who(&t), json!({ "query": "rust async", "max_results": 3 }))
        .await
        .unwrap();
    assert_eq!(out["notice"], NOTICE);
    let results = out["results"].as_array().unwrap();
    assert_eq!(results.len(), 3);
    for r in results {
        assert_eq!(r["notice"], NOTICE);
        assert_eq!(r["text"].as_str().unwrap().chars().count(), 2000);
    }
    assert_eq!(results[0]["published_at"], "2026-11-01T00:00:00Z");
    assert!(results[1].get("published_at").is_none());
    // Returned as data; the core fetched nothing but the one search.
    assert_eq!(*backend.queries.lock().unwrap(), vec!["rust async"]);
}

#[tokio::test]
#[ignore]
async fn a_blocked_query_is_never_sent_and_a_planted_query_is_never_logged() {
    trace_everything();
    let store = app_store().await;
    let t = tenant();
    seed(&t).await;
    let captured = Captured::default();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(captured.clone())
        .with_max_level(tracing::Level::TRACE)
        .with_span_events(tracing_subscriber::fmt::format::FmtSpan::FULL)
        .finish();
    let _g = tracing::subscriber::set_default(subscriber);
    let backend = Arc::new(FakeSearch::default());
    let guard = Arc::new(Blocks(vec!["AKIA"]));
    let tool = WebSearch::new(store.clone(), backend.clone(), guard.clone());
    let r = tool
        .call(
            &who(&t),
            json!({ "query": format!("{PLANTED} AKIAABCDEFGHIJKLMNOP") }),
        )
        .await;
    assert!(
        matches!(r, Err(ToolError::Refused("guard_blocked"))),
        "{r:?}"
    );
    assert!(backend.queries.lock().unwrap().is_empty());
    // Sent, then failing at the backend: still nowhere in a log or span.
    let failing = Arc::new(FakeSearch {
        fail: true,
        ..FakeSearch::default()
    });
    let tool = WebSearch::new(store.clone(), failing, guard);
    let r = tool.call(&who(&t), json!({ "query": PLANTED })).await;
    assert!(
        matches!(r, Err(ToolError::Backend(ref d)) if !d.contains(PLANTED)),
        "{r:?}"
    );
    let ok = WebSearch::new(store, backend, Arc::new(Blocks(vec![])));
    ok.call(&who(&t), json!({ "query": PLANTED }))
        .await
        .unwrap();
    let logged = String::from_utf8(captured.0.lock().unwrap().clone()).unwrap();
    assert!(logged.contains("search.query"), "{logged}");
    assert!(!logged.contains(PLANTED), "{logged}");
    // Nor in any event.
    let events: i64 = sqlx::query_scalar(
        "select count(*) from outbox where tenant_id = $1 and data::text like '%' || $2 || '%'",
    )
    .bind(t.as_str())
    .bind(PLANTED)
    .fetch_one(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(events, 0);
}

#[tokio::test]
#[ignore]
async fn thirty_searches_a_minute_per_tenant() {
    trace_everything();
    let store = app_store().await;
    let t = tenant();
    seed(&t).await;
    let backend = Arc::new(FakeSearch::default());
    let tool = WebSearch::new(store, backend.clone(), Arc::new(Blocks(vec![])));
    let mut refused = 0;
    // 61 calls span two one-minute windows at most, and each holds 30.
    for _ in 0..61 {
        if let Err(ToolError::Refused("limit")) = tool.call(&who(&t), json!({ "query": "q" })).await
        {
            refused += 1;
        }
    }
    assert!(refused >= 1);
    assert!(backend.queries.lock().unwrap().len() <= 30 + 30);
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
async fn with_the_org_switch_off_web_search_is_neither_listed_nor_run() {
    trace_everything();
    let store = app_store().await;
    let t = tenant();
    seed(&t).await;
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'org', '', 'tools.web_search', '\"off\"', 'admin')",
    )
    .bind(t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let id = ToolId::parse("web.search").unwrap();
    let now = OffsetDateTime::now_utc();
    let listed = list(
        &store,
        &policy(),
        &who(&t),
        &[(id.clone(), Effect::Read)],
        now,
    )
    .await;
    assert!(listed.is_empty());
    let args = json!({ "query": "q" });
    let out = authorize(&store, &policy(), &who(&t), &id, Effect::Read, &args, now).await;
    assert!(matches!(out, Outcome::Refuse { .. }), "{out:?}");
}
