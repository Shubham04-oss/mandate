//! Home's Today (ORY-242) end to end against a fake Composio: `GET /v1/today` reads the person's
//! own calendar through the gate, never asks, guards titles and shows `today.prepare`'s links.
//! Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use async_trait::async_trait;
use axum::body::Body;
use common::{admin_pool, app_store};
use ed25519_dalek::SigningKey;
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use mandate::assertion::{self, Assertion};
use mandate::composio::client::{
    Executed, Link, RawAction, SkillHit, Toolkit, ToolkitPage, TriggerType,
};
use mandate::composio::{App as AppSlug, Composio, ComposioApi, ComposioError};
use mandate::guard::{Guard, GuardError, Verdict};
use mandate::ids::{AgentId, MemberId, SpaceId, TenantId};
use mandate::mcp::{AppState, router};
use mandate::policy::Policy;
use mandate::store::Store;
use mandate::today::Today;
use mandate::tools::Catalog;
use mandate::tools::today::Prepare;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tower::ServiceExt;
use uuid::Uuid;

/// Google Calendar with its list read (tagged read) and a write; records every execute.
#[derive(Default)]
struct Fake {
    executed: Mutex<Vec<(String, String, String, Value)>>,
    /// Answer with a result that holds no events list.
    odd: AtomicBool,
}

fn action(slug: &str, tags: &[&str]) -> RawAction {
    RawAction {
        slug: slug.into(),
        name: slug.into(),
        description: "an action".into(),
        input_parameters: json!({ "type": "object", "properties": {} }),
        version: "20251101_00".into(),
        tags: tags.iter().map(|t| t.to_string()).collect(),
        deprecated: false,
    }
}

fn at(h: i64) -> String {
    let day = OffsetDateTime::now_utc().replace_time(time::Time::MIDNIGHT);
    (day + time::Duration::hours(h)).format(&Rfc3339).unwrap()
}

#[async_trait]
impl ComposioApi for Fake {
    async fn toolkits(
        &self,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<ToolkitPage, ComposioError> {
        Ok(ToolkitPage {
            items: vec![],
            next_cursor: None,
            total: 0,
        })
    }
    async fn toolkit(&self, _: &AppSlug) -> Result<Option<Toolkit>, ComposioError> {
        Ok(None)
    }
    async fn actions(&self, app: &AppSlug) -> Result<Vec<RawAction>, ComposioError> {
        if app.as_str() != "googlecalendar" {
            return Ok(vec![]);
        }
        Ok(vec![
            action("GOOGLECALENDAR_EVENTS_LIST", &["readOnlyHint"]),
            action("GOOGLECALENDAR_CREATE_EVENT", &[]),
        ])
    }
    async fn auth_config(&self, _: &AppSlug) -> Result<String, ComposioError> {
        Ok("ac_1".into())
    }
    async fn link(&self, _: &str, _: &str, _: &str) -> Result<Link, ComposioError> {
        Err(ComposioError::Unreachable)
    }
    async fn active(&self, _: &str, _: &str, _: &AppSlug) -> Result<bool, ComposioError> {
        Ok(true)
    }
    async fn delete_account(&self, _: &str) -> Result<(), ComposioError> {
        Ok(())
    }
    async fn execute(
        &self,
        slug: &str,
        _: &str,
        account: &str,
        user: &str,
        args: Value,
    ) -> Result<Executed, ComposioError> {
        self.executed
            .lock()
            .unwrap()
            .push((slug.into(), account.into(), user.into(), args));
        if self.odd.load(Ordering::SeqCst) {
            return Ok(Executed {
                successful: true,
                data: json!({ "message": "something else" }),
                error: None,
            });
        }
        Ok(Executed {
            successful: true,
            data: json!({ "items": [
                { "id": "acme", "summary": "Acme review", "start": { "dateTime": at(14) },
                  "end": { "dateTime": at(15) }, "attendees": [{ "email": "guest@example.com" }],
                  "description": "agenda nobody should see" },
                { "id": "standup", "summary": "Growth standup with Priya",
                  "start": { "dateTime": at(9) }, "end": { "dateTime": at(10) } }
            ]}),
            error: None,
        })
    }
    async fn trigger_types(&self, _: &AppSlug) -> Result<Vec<TriggerType>, ComposioError> {
        Ok(vec![])
    }
    async fn upsert_trigger(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: &Value,
    ) -> Result<String, ComposioError> {
        Err(ComposioError::Unreachable)
    }
    async fn set_trigger_enabled(&self, _: &str, _: bool) -> Result<(), ComposioError> {
        Ok(())
    }
    async fn delete_trigger(&self, _: &str) -> Result<(), ComposioError> {
        Ok(())
    }
    async fn webhook_secret(&self, _: &str) -> Result<Option<String>, ComposioError> {
        Ok(None)
    }
    async fn skills(
        &self,
        _: &str,
        _: &[AppSlug],
        _: &str,
    ) -> Result<Option<SkillHit>, ComposioError> {
        Ok(None)
    }
}

/// Masks the name Priya; withholds anything saying "secret"; lengthens "Bob" past any limit.
struct Masks;
#[async_trait]
impl Guard for Masks {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        if text.contains("Bob") {
            Ok(Verdict::Mask(text.replace("Bob", &"{NAME}".repeat(30))))
        } else if text.contains("secret") {
            Ok(Verdict::Block)
        } else if text.contains("Priya") {
            Ok(Verdict::Mask(text.replace("Priya", "{NAME}")))
        } else {
            Ok(Verdict::Pass)
        }
    }
}

const LIST: &str = "composio.googlecalendar.events_list";

fn key() -> SigningKey {
    SigningKey::from_bytes(&[7; 32])
}

fn core(store: &Store, fake: &Arc<Fake>) -> Arc<AppState> {
    let policy = Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap();
    let prepare = Arc::new(Prepare::new(store.clone(), Arc::new(Masks)));
    Arc::new(AppState {
        store: store.clone(),
        policy,
        catalog: Catalog::new(vec![prepare])
            .with_composio(Arc::new(Composio::new(fake.clone(), store.clone()))),
        assertion_key: key().verifying_key(),
        assertion_signing_key: key(),
        workos: None,
    })
}

struct Setup {
    t: TenantId,
    fake: Arc<Fake>,
    web: App,
    mcp: axum::Router,
}

/// ann (with `ann-bot`) and bob (with `bob-bot`); Google Calendar enabled in `mode`.
async fn setup(mode: &str) -> Setup {
    let s = app_store().await;
    let t = tenant();
    add_member(&s, &t, "ann", "Ann Lee", true).await;
    add_member(&s, &t, "bob", "Bob Ray", false).await;
    personal_agent(&s, &t, "ann-bot", "ann").await;
    personal_agent(&s, &t, "bob-bot", "bob").await;
    admin_exec(
        "insert into tool_apps (tenant_id, app, mode, enabled_by) values ($1, 'googlecalendar', $2, 'ann')",
        &[t.as_str(), mode],
    )
    .await;
    let fake = Arc::new(Fake::default());
    let core = core(&s, &fake);
    let today = Arc::new(Today::new(core.clone(), Arc::new(Masks)));
    let web = app_with_routes(s.clone(), mandate::api::today::routes(today));
    Setup {
        t,
        fake,
        web,
        mcp: router(core),
    }
}

async fn connect(t: &TenantId, kind: &str, owner: Option<&str>, account: &str) {
    sqlx::query(
        "insert into tool_connections (tenant_id, id, app, owner_kind, owner_id, account, status, created_by) \
         values ($1, $2, 'googlecalendar', $3, $4, $5, 'active', 'ann')",
    )
    .bind(t.as_str())
    .bind(Uuid::new_v4())
    .bind(kind)
    .bind(owner)
    .bind(account)
    .execute(&admin_pool().await)
    .await
    .unwrap();
}

async fn tick(t: &TenantId, tool: &str) {
    admin_exec(
        "insert into tool_app_allowed (tenant_id, app, tool, allowed_by, read) values ($1, 'googlecalendar', $2, 'ann', true)",
        &[t.as_str(), tool],
    )
    .await;
}

async fn today(s: &Setup, who: &str) -> Value {
    let (st, v) = call(&s.web, "GET", "/v1/today?tz=UTC", Some((&s.t, who)), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    v
}

async fn count(t: &TenantId, sql: &'static str) -> i64 {
    sqlx::query_scalar(sql)
        .bind(t.as_str())
        .fetch_one(&admin_pool().await)
        .await
        .unwrap()
}

fn token(
    t: &TenantId,
    member: &str,
    agent: &str,
    conversation: Uuid,
    space: Option<&str>,
) -> String {
    assertion::sign(
        &Assertion {
            tenant: t.clone(),
            member: Some(MemberId::parse(member).unwrap()),
            agent: AgentId::parse(agent).unwrap(),
            space: space.map(|s| SpaceId::parse(s).unwrap()),
            principal: None,
            run: None,
            conversation: Some(conversation),
            thread: None,
            body: None,
            purpose: None,
            source: None,
            turn: None,
            expires_at: OffsetDateTime::now_utc().unix_timestamp() + 300,
        },
        &key(),
    )
}

async fn prepare(app: &axum::Router, bearer: &str, args: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": "today.prepare", "arguments": args } });
    let req = Request::post("/mcp")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("host", "localhost")
        .header("authorization", format!("Bearer {bearer}"))
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    let v: Value = serde_json::from_slice(&bytes).unwrap();
    v.get("result").cloned().unwrap_or(v)
}

fn date() -> String {
    OffsetDateTime::now_utc().date().to_string()
}

#[tokio::test]
#[ignore]
async fn without_a_connection_today_is_hidden_and_reads_nothing() {
    let s = setup("member").await;
    let v = today(&s, "ann").await;
    assert_eq!(v["calendar"], "not_connected");
    assert_eq!(v["events"], json!([]));
    assert!(s.fake.executed.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore]
async fn an_org_calendar_is_not_the_persons_own() {
    let s = setup("org").await;
    connect(&s.t, "org", None, "ca_org").await;
    tick(&s.t, LIST).await;
    assert_eq!(today(&s, "ann").await["calendar"], "not_connected");
    assert!(s.fake.executed.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore]
async fn a_read_that_would_ask_shows_needs_access_and_opens_no_approval() {
    let s = setup("member").await;
    connect(&s.t, "member", Some("ann"), "ca_ann").await;
    let v = today(&s, "ann").await;
    assert_eq!(v["calendar"], "needs_access");
    assert!(s.fake.executed.lock().unwrap().is_empty());
    assert_eq!(
        count(&s.t, "select count(*) from approvals where tenant_id = $1").await,
        0
    );
    // Still decided and audited, as a refusal.
    assert_eq!(
        count(&s.t, "select count(*) from audit where tenant_id = $1 and decision = 'refuse' and reason = 'would_ask'").await,
        1
    );
}

#[tokio::test]
#[ignore]
async fn a_ticked_read_shows_the_day_guarded_with_the_persons_own_account() {
    let s = setup("member").await;
    connect(&s.t, "member", Some("ann"), "ca_ann").await;
    connect(&s.t, "member", Some("bob"), "ca_bob").await;
    tick(&s.t, LIST).await;
    let v = today(&s, "ann").await;
    assert_eq!(v["calendar"], "connected", "{v}");
    let events = v["events"].as_array().unwrap();
    let titles: Vec<&str> = events
        .iter()
        .map(|e| e["title"].as_str().unwrap())
        .collect();
    // In order of start, the name masked by the guard.
    assert_eq!(titles, ["Growth standup with {NAME}", "Acme review"]);
    let shown = v.to_string();
    assert!(
        !shown.contains("guest@example.com") && !shown.contains("agenda"),
        "{shown}"
    );
    let ex = s.fake.executed.lock().unwrap().clone();
    assert_eq!(ex.len(), 1);
    let (slug, account, user, args) = &ex[0];
    assert_eq!(slug, "GOOGLECALENDAR_EVENTS_LIST");
    assert_eq!(account, "ca_ann");
    assert_eq!(user, &format!("mandate:{}:ann", s.t));
    assert_eq!(args["calendarId"], "primary");
    // A second look within five minutes reads nothing new.
    today(&s, "ann").await;
    assert_eq!(s.fake.executed.lock().unwrap().len(), 1);
    // Bob's own calendar, with his own account.
    assert_eq!(today(&s, "bob").await["calendar"], "connected");
    assert_eq!(s.fake.executed.lock().unwrap()[1].1, "ca_bob");
}

#[tokio::test]
#[ignore]
async fn a_write_is_never_ticked_into_a_read() {
    let s = setup("member").await;
    connect(&s.t, "member", Some("ann"), "ca_ann").await;
    // A standing grant on the whole app would run writes unasked; Today still runs only the list
    // read, and only once it is ticked as a read.
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'ann-bot', 'composio.googlecalendar', true, now() + interval '1 hour', 'ann')",
    )
    .bind(s.t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let v = today(&s, "ann").await;
    assert_eq!(v["calendar"], "connected");
    let ex = s.fake.executed.lock().unwrap().clone();
    assert!(
        ex.iter()
            .all(|(slug, ..)| slug == "GOOGLECALENDAR_EVENTS_LIST")
    );
}

#[tokio::test]
#[ignore]
async fn a_bad_zone_is_refused() {
    let s = setup("member").await;
    let (st, _) = call(
        &s.web,
        "GET",
        "/v1/today?tz=Mars/Base",
        Some((&s.t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _) = call(&s.web, "GET", "/v1/today", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
#[ignore]
async fn a_prep_link_shows_under_its_meeting_for_its_person_only() {
    let s = setup("member").await;
    connect(&s.t, "member", Some("ann"), "ca_ann").await;
    connect(&s.t, "member", Some("bob"), "ca_bob").await;
    tick(&s.t, LIST).await;
    let chat = Uuid::new_v4();
    let ann = token(&s.t, "ann", "ann-bot", chat, None);
    let r = prepare(
        &s.mcp,
        &ann,
        json!({ "event": "acme", "date": date(), "note": "Prepped a one-pager" }),
    )
    .await;
    assert_eq!(r["isError"], false, "{r}");
    // Again for the same meeting: the note is replaced, not added.
    let r = prepare(
        &s.mcp,
        &ann,
        json!({ "event": "acme", "date": date(), "note": "Prepped notes for Priya" }),
    )
    .await;
    assert_eq!(r["isError"], false, "{r}");
    let v = today(&s, "ann").await;
    let acme = v["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == "acme")
        .unwrap()
        .clone();
    let preps = acme["preps"].as_array().unwrap();
    assert_eq!(preps.len(), 1, "{acme}");
    assert_eq!(preps[0]["note"], "Prepped notes for {NAME}");
    assert_eq!(preps[0]["agent"], "ann-bot");
    assert_eq!(preps[0]["conversation"], chat.to_string());
    // Bob's day has a meeting of the same id; Ann's link is not his.
    let v = today(&s, "bob").await;
    assert!(
        v["events"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["preps"] == json!([])),
        "{v}"
    );
    let published = count(
        &s.t,
        "select count(*) from outbox where tenant_id = $1 and type = 'today.prep_linked.v1'",
    )
    .await;
    assert_eq!(published, 2);
}

#[tokio::test]
#[ignore]
async fn a_prep_link_is_refused_when_blocked_malformed_or_in_a_shared_space() {
    let s = setup("member").await;
    let ann = token(&s.t, "ann", "ann-bot", Uuid::new_v4(), None);
    let blocked = prepare(
        &s.mcp,
        &ann,
        json!({ "event": "acme", "date": date(), "note": "the secret plan" }),
    )
    .await;
    assert_eq!(blocked["isError"], true, "{blocked}");
    // Malformed arguments are refused before the gate, as a protocol error.
    let bad = prepare(
        &s.mcp,
        &ann,
        json!({ "event": "a/b", "date": date(), "note": "x" }),
    )
    .await;
    assert!(bad.get("error").is_some(), "{bad}");
    let far = prepare(
        &s.mcp,
        &ann,
        json!({ "event": "acme", "date": "2099-01-01", "note": "x" }),
    )
    .await;
    assert_eq!(far["isError"], true, "{far}");
    admin_exec(
        "insert into channel_spaces (tenant_id, id, installation, external_id, kind) \
         select $1, 'sp-shared', gen_random_uuid(), 'C1', 'shared'",
        &[s.t.as_str()],
    )
    .await;
    let shared = token(&s.t, "ann", "ann-bot", Uuid::new_v4(), Some("sp-shared"));
    let r = prepare(
        &s.mcp,
        &shared,
        json!({ "event": "acme", "date": date(), "note": "x" }),
    )
    .await;
    assert_eq!(r["isError"], true, "{r}");
    assert_eq!(
        count(
            &s.t,
            "select count(*) from today_preps where tenant_id = $1"
        )
        .await,
        0
    );
}

#[tokio::test]
#[ignore]
async fn needs_access_is_reused_for_a_minute_and_a_new_zone_reads_again() {
    let s = setup("member").await;
    connect(&s.t, "member", Some("ann"), "ca_ann").await;
    assert_eq!(today(&s, "ann").await["calendar"], "needs_access");
    assert_eq!(today(&s, "ann").await["calendar"], "needs_access");
    let audited = "select count(*) from audit where tenant_id = $1 and reason = 'would_ask'";
    assert_eq!(count(&s.t, audited).await, 1);
    // Another zone is another day to read: decided again.
    let (st, v) = call(
        &s.web,
        "GET",
        "/v1/today?tz=Asia/Kolkata",
        Some((&s.t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["tz"], "Asia/Kolkata");
    assert_eq!(count(&s.t, audited).await, 2);
}

#[tokio::test]
#[ignore]
async fn a_result_without_an_events_list_is_unavailable_not_an_empty_day() {
    let s = setup("member").await;
    connect(&s.t, "member", Some("ann"), "ca_ann").await;
    tick(&s.t, LIST).await;
    s.fake.odd.store(true, Ordering::SeqCst);
    assert_eq!(today(&s, "ann").await["calendar"], "unavailable");
    // Not kept: once the app answers properly, the day shows at once.
    s.fake.odd.store(false, Ordering::SeqCst);
    assert_eq!(today(&s, "ann").await["calendar"], "connected");
}

#[tokio::test]
#[ignore]
async fn a_masked_note_past_the_limit_and_a_full_home_are_refused() {
    let s = setup("member").await;
    let ann = token(&s.t, "ann", "ann-bot", Uuid::new_v4(), None);
    let long = prepare(
        &s.mcp,
        &ann,
        json!({ "event": "acme", "date": date(), "note": "Notes for Bob" }),
    )
    .await;
    assert_eq!(long["isError"], true, "{long}");
    assert!(long.to_string().contains("note_too_long"), "{long}");
    // 200 live links: the next new one is refused, but an existing one is still replaced.
    let pool = admin_pool().await;
    for i in 0..200 {
        sqlx::query(
            "insert into today_preps (tenant_id, id, member, event, agent, conversation, note, expires_at) \
             values ($1, gen_random_uuid(), 'ann', $2, 'ann-bot', gen_random_uuid(), 'n', now() + interval '1 day')",
        )
        .bind(s.t.as_str())
        .bind(format!("e{i}"))
        .execute(&pool)
        .await
        .unwrap();
    }
    let full = prepare(
        &s.mcp,
        &ann,
        json!({ "event": "new", "date": date(), "note": "x" }),
    )
    .await;
    assert!(full.to_string().contains("too_many"), "{full}");
    let again = prepare(
        &s.mcp,
        &ann,
        json!({ "event": "e7", "date": date(), "note": "x" }),
    )
    .await;
    assert_eq!(again["isError"], false, "{again}");
}

#[tokio::test]
#[ignore]
async fn names_of_one_zone_share_the_cached_day() {
    let s = setup("member").await;
    connect(&s.t, "member", Some("ann"), "ca_ann").await;
    tick(&s.t, LIST).await;
    for tz in ["UTC", "Etc/UTC", "Zulu", "UTC", "Etc/Universal"] {
        let uri = format!("/v1/today?tz={tz}");
        let (st, v) = call(&s.web, "GET", &uri, Some((&s.t, "ann")), None).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        assert_eq!(v["calendar"], "connected", "{v}");
        assert_eq!(v["tz"], tz);
    }
    // One day, however its zone is spelled: read once.
    assert_eq!(s.fake.executed.lock().unwrap().len(), 1);
}

#[tokio::test]
#[ignore]
async fn today_is_rate_limited_per_person() {
    let s = setup("member").await;
    for _ in 0..mandate::api::today::PER_MINUTE {
        today(&s, "ann").await;
    }
    let (st, v) = call(&s.web, "GET", "/v1/today?tz=UTC", Some((&s.t, "ann")), None).await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{v}");
    // Someone else's count is their own.
    today(&s, "bob").await;
}
