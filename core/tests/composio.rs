//! Composio app tools end to end against a fake Composio (docs/tools.md 18): the gate's rule, the
//! account a call uses, and the `/v1/tools` routes. Live: need DATABASE_URL (a superuser),
//! `--ignored`.
mod api_support;
mod common;
use api_support::*;
use async_trait::async_trait;
use axum::body::Body;
use common::{admin_pool, app_store};
use ed25519_dalek::SigningKey;
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use mandate::api::ApiState;
use mandate::api::auth::WorkosAuth;
use mandate::assertion::{self, Assertion};
use mandate::composio::client::{
    Executed, Link, RawAction, SkillHit, Toolkit, ToolkitPage, TriggerType,
};
use mandate::composio::{App, Composio, ComposioApi, ComposioError};
use mandate::ids::{AgentId, MemberId, TenantId};
use mandate::mcp::{AppState, router};
use mandate::policy::Policy;
use mandate::store::{self, Store};
use mandate::tools::Catalog;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use uuid::Uuid;

/// Gmail with a read, a write and a destructive action; records every execute and delete.
#[derive(Default)]
struct Fake {
    executed: Mutex<Vec<(String, String, String, Value)>>,
    deleted: Mutex<Vec<String>>,
    active: AtomicBool,
    evil_link: AtomicBool,
    /// Trigger instances upserted: (slug, account, user, config).
    upserted: Mutex<Vec<(String, String, String, Value)>>,
    deleted_triggers: Mutex<Vec<String>>,
    /// The use cases a skills search was asked, with the apps it was limited to.
    searched: Mutex<Vec<(String, Vec<String>)>>,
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

fn gmail() -> Toolkit {
    Toolkit {
        slug: "gmail".into(),
        name: "Gmail".into(),
        logo: None,
        description: None,
        tools_count: 3,
        connectable: true,
    }
}

#[async_trait]
impl ComposioApi for Fake {
    async fn toolkits(
        &self,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<ToolkitPage, ComposioError> {
        Ok(ToolkitPage {
            items: vec![gmail()],
            next_cursor: None,
            total: 1,
        })
    }
    async fn toolkit(&self, app: &App) -> Result<Option<Toolkit>, ComposioError> {
        Ok(match app.as_str() {
            "gmail" => Some(gmail()),
            // Composio has it, but only with an OAuth app of our own.
            "legacy" => Some(Toolkit {
                slug: "legacy".into(),
                connectable: false,
                ..gmail()
            }),
            _ => None,
        })
    }
    async fn actions(&self, app: &App) -> Result<Vec<RawAction>, ComposioError> {
        if app.as_str() != "gmail" {
            return Ok(vec![]);
        }
        Ok(vec![
            action("GMAIL_FETCH_EMAILS", &["readOnlyHint"]),
            action("GMAIL_SEND_EMAIL", &[]),
            action("GMAIL_DELETE_MESSAGE", &["destructiveHint"]),
        ])
    }
    async fn auth_config(&self, _: &App) -> Result<String, ComposioError> {
        Ok("ac_1".into())
    }
    async fn link(&self, _: &str, user: &str, _: &str) -> Result<Link, ComposioError> {
        let redirect_url = if self.evil_link.load(Ordering::SeqCst) {
            "https://evil.example/link".into()
        } else {
            "https://connect.composio.dev/link/ln_1".into()
        };
        Ok(Link {
            redirect_url,
            account: format!("ca_{}", user.rsplit(':').next().unwrap_or("x")),
        })
    }
    async fn active(&self, _: &str, _: &str, _: &App) -> Result<bool, ComposioError> {
        Ok(self.active.load(Ordering::SeqCst))
    }
    async fn delete_account(&self, account: &str) -> Result<(), ComposioError> {
        self.deleted.lock().unwrap().push(account.into());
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
        Ok(Executed {
            successful: true,
            data: json!({ "messages": [] }),
            error: None,
        })
    }
    async fn trigger_types(&self, app: &App) -> Result<Vec<TriggerType>, ComposioError> {
        if app.as_str() != "gmail" {
            return Ok(vec![]);
        }
        Ok(["GMAIL_NEW_GMAIL_MESSAGE", "GMAIL_NEW_LABEL"]
            .iter()
            .map(|s| TriggerType {
                slug: (*s).into(),
                name: format!("{s} name"),
                description: String::new(),
                config: json!({ "type": "object" }),
            })
            .collect())
    }
    async fn upsert_trigger(
        &self,
        slug: &str,
        account: &str,
        user: &str,
        config: &Value,
    ) -> Result<String, ComposioError> {
        let mut u = self.upserted.lock().unwrap();
        u.push((slug.into(), account.into(), user.into(), config.clone()));
        Ok(format!("ti_{}_{}", account, u.len()))
    }
    async fn set_trigger_enabled(&self, _: &str, _: bool) -> Result<(), ComposioError> {
        Ok(())
    }
    async fn delete_trigger(&self, trigger: &str) -> Result<(), ComposioError> {
        self.deleted_triggers.lock().unwrap().push(trigger.into());
        Ok(())
    }
    async fn webhook_secret(&self, _: &str) -> Result<Option<String>, ComposioError> {
        Ok(Some(SECRET.into()))
    }
    async fn skills(
        &self,
        _: &str,
        apps: &[App],
        use_case: &str,
    ) -> Result<Option<SkillHit>, ComposioError> {
        self.searched.lock().unwrap().push((
            use_case.into(),
            apps.iter().map(|a| a.as_str().to_owned()).collect(),
        ));
        Ok(Some(SkillHit {
            difficulty: Some("easy".into()),
            steps: vec!["Fetch the newest emails".into()],
            pitfalls: vec!["Mind the page size".into()],
            tools: vec!["GMAIL_FETCH_EMAILS".into(), "GITHUB_LIST_REPOS".into()],
        }))
    }
}

const SECRET: &str = "test-webhook-secret";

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

fn catalog(store: &Store, fake: &Arc<Fake>) -> Catalog {
    Catalog::new(vec![]).with_composio(Arc::new(Composio::new(fake.clone(), store.clone())))
}

fn mcp(store: &Store, fake: &Arc<Fake>) -> axum::Router {
    router(Arc::new(AppState {
        store: store.clone(),
        policy: policy(),
        catalog: catalog(store, fake),
        assertion_key: key().verifying_key(),
        assertion_signing_key: key(),
        workos: None,
    }))
}

fn web(store: &Store, fake: &Arc<Fake>) -> api_support::App {
    let auth = Arc::new(WorkosAuth::new(
        workos::Client::builder()
            .api_key("unused")
            .client_id("unused")
            .build(),
    ));
    app_with_state(Arc::new(ApiState {
        store: store.clone(),
        web_origin: WEB.into(),
        auth,
        sso_redirect_uri: "http://localhost:8080/v1/auth/sso/callback".into(),
        trust_cf_ip: false,
        debug_routes: false,
        catalog: catalog(store, fake),
    }))
}

fn token(t: &TenantId, member: &str, agent: &str) -> String {
    assertion::sign(
        &Assertion {
            tenant: t.clone(),
            member: Some(MemberId::parse(member).unwrap()),
            agent: AgentId::parse(agent).unwrap(),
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
        &key(),
    )
}

async fn rpc(app: &axum::Router, bearer: &str, method: &str, params: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let req = Request::post("/mcp")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("host", "localhost")
        .header("authorization", format!("Bearer {bearer}"))
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

/// The listed tool names and decisions.
async fn listed(app: &axum::Router, bearer: &str) -> Vec<(String, String)> {
    let out = rpc(app, bearer, "tools/list", json!({})).await;
    out["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            (
                t["name"].as_str().unwrap().to_owned(),
                t["_meta"]["mandate/decision"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

async fn call(app: &axum::Router, bearer: &str, name: &str) -> Value {
    let out = rpc(
        app,
        bearer,
        "tools/call",
        json!({ "name": name, "arguments": { "query": "is:unread" } }),
    )
    .await;
    out.get("result").cloned().unwrap_or(out)
}

/// ann (admin) with personal agent `ann-bot`, bob (member) with `bob-bot`, and team bot `ops`.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", true).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cat", "Cat Diaz", false).await;
    personal_agent(s, &t, "ann-bot", "ann").await;
    personal_agent(s, &t, "bob-bot", "bob").await;
    team_agent(s, &t, "ops", "ops-team", &["bob"]).await;
    t
}

async fn enable(t: &TenantId, mode: &str) {
    admin_exec(
        "insert into tool_apps (tenant_id, app, mode, enabled_by) values ($1, 'gmail', $2, 'ann')",
        &[t.as_str(), mode],
    )
    .await;
}

async fn connected(t: &TenantId, owner_kind: &str, owner: Option<&str>, account: &str) {
    let pool = admin_pool().await;
    sqlx::query(
        "insert into tool_connections (tenant_id, id, app, owner_kind, owner_id, account, status, created_by) \
         values ($1, $2, 'gmail', $3, $4, $5, 'active', 'ann')",
    )
    .bind(t.as_str())
    .bind(Uuid::new_v4())
    .bind(owner_kind)
    .bind(owner)
    .bind(account)
    .execute(&pool)
    .await
    .unwrap();
}

async fn allow(t: &TenantId, tool: &str) {
    admin_exec(
        "insert into tool_app_allowed (tenant_id, app, tool, allowed_by) values ($1, 'gmail', $2, 'ann')",
        &[t.as_str(), tool],
    )
    .await;
}

async fn grant(t: &TenantId, kind: &str, id: &str, tool: &str, standing: bool) {
    let pool = admin_pool().await;
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, $2, $3, $4, $5, $6, 'ann')",
    )
    .bind(t.as_str())
    .bind(kind)
    .bind(id)
    .bind(tool)
    .bind(standing)
    .bind(OffsetDateTime::now_utc() + Duration::hours(1))
    .execute(&pool)
    .await
    .unwrap();
}

fn needs_approval(r: &Value) -> bool {
    r["structuredContent"]["status"] == "needs_approval"
}

fn refused(r: &Value) -> bool {
    r["isError"] == true
}

const FETCH: &str = "composio.gmail.fetch_emails";
const SEND: &str = "composio.gmail.send_email";
const DELETE: &str = "composio.gmail.delete_message";

#[tokio::test]
#[ignore]
async fn nothing_is_served_until_an_app_is_enabled() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp(&s, &fake);
    let ann = token(&t, "ann", "ann-bot");
    // A grant alone does nothing while the app is off.
    grant(&t, "agent", "ann-bot", "composio.gmail", true).await;
    assert!(listed(&app, &ann).await.is_empty());
    let out = rpc(
        &app,
        &ann,
        "tools/call",
        json!({ "name": FETCH, "arguments": {} }),
    )
    .await;
    assert!(out.get("error").is_some(), "{out}");
    assert!(fake.executed.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore]
async fn your_own_connection_lists_your_agents_actions_asking() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp(&s, &fake);
    enable(&t, "member").await;
    let ann = token(&t, "ann", "ann-bot");
    // Enabled, but not connected: nothing listed, and a call is refused.
    assert!(listed(&app, &ann).await.is_empty());
    assert!(refused(&call(&app, &ann, FETCH).await));
    connected(&t, "member", Some("ann"), "ca_ann").await;
    let tools = listed(&app, &ann).await;
    assert_eq!(tools.len(), 3, "{tools:?}");
    assert!(tools.iter().all(|(_, d)| d == "ask"), "{tools:?}");
    assert!(needs_approval(&call(&app, &ann, FETCH).await));
    assert!(fake.executed.lock().unwrap().is_empty());
    // Bob's agent sees nothing of Ann's connection.
    assert!(listed(&app, &token(&t, "bob", "bob-bot")).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_ticked_action_runs_with_the_owners_own_account() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp(&s, &fake);
    enable(&t, "member").await;
    connected(&t, "member", Some("ann"), "ca_ann").await;
    connected(&t, "member", Some("bob"), "ca_bob").await;
    allow(&t, FETCH).await;
    let ann = token(&t, "ann", "ann-bot");
    let r = call(&app, &ann, FETCH).await;
    assert_eq!(r["isError"], false, "{r}");
    assert_eq!(
        r["structuredContent"],
        json!({ "data": { "messages": [] } })
    );
    let ex = fake.executed.lock().unwrap().clone();
    assert_eq!(ex.len(), 1);
    let (slug, account, user, args) = &ex[0];
    assert_eq!(slug, "GMAIL_FETCH_EMAILS");
    assert_eq!(account, "ca_ann");
    assert_eq!(user, &format!("mandate:{t}:ann"));
    assert_eq!(args, &json!({ "query": "is:unread" }));
    // Not ticked: still asks.
    assert!(needs_approval(&call(&app, &ann, SEND).await));
}

#[tokio::test]
#[ignore]
async fn a_destructive_action_asks_even_under_a_standing_grant() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp(&s, &fake);
    enable(&t, "member").await;
    connected(&t, "member", Some("ann"), "ca_ann").await;
    grant(&t, "agent", "ann-bot", "composio.gmail", true).await;
    let ann = token(&t, "ann", "ann-bot");
    assert_eq!(call(&app, &ann, SEND).await["isError"], false);
    assert!(needs_approval(&call(&app, &ann, DELETE).await));
    let tools = listed(&app, &ann).await;
    let decision = |n: &str| tools.iter().find(|(x, _)| x == n).map(|(_, d)| d.clone());
    assert_eq!(decision(SEND).as_deref(), Some("run"));
    assert_eq!(decision(DELETE).as_deref(), Some("ask"));
}

#[tokio::test]
#[ignore]
async fn an_org_connection_needs_a_grant_and_uses_the_orgs_account() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp(&s, &fake);
    enable(&t, "org").await;
    connected(&t, "org", None, "ca_org").await;
    let ops = token(&t, "bob", "ops");
    // Connected, but no grant: listed nothing, refused.
    assert!(listed(&app, &ops).await.is_empty());
    assert!(refused(&call(&app, &ops, FETCH).await));
    // An action grant covers only that action, here standing, so it runs.
    grant(&t, "agent", "ops", FETCH, true).await;
    assert_eq!(call(&app, &ops, FETCH).await["isError"], false);
    assert!(refused(&call(&app, &ops, SEND).await));
    let ex = fake.executed.lock().unwrap().clone();
    assert_eq!(ex[0].1, "ca_org");
    assert_eq!(ex[0].2, format!("mandate:{t}:org"));
}

#[tokio::test]
#[ignore]
async fn a_team_bot_has_no_member_connection_to_use() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp(&s, &fake);
    enable(&t, "member").await;
    connected(&t, "member", Some("bob"), "ca_bob").await;
    grant(&t, "agent", "ops", "composio.gmail", true).await;
    let ops = token(&t, "bob", "ops");
    // Granted, but in member mode a team bot has no owner's connection: hidden and refused.
    assert!(listed(&app, &ops).await.is_empty());
    let r = call(&app, &ops, FETCH).await;
    assert!(refused(&r), "{r}");
    assert!(r.to_string().contains("not_connected"), "{r}");
    assert!(fake.executed.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore]
async fn another_tenants_connection_is_never_used() {
    let s = app_store().await;
    let a = org(&s).await;
    let b = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp(&s, &fake);
    enable(&a, "member").await;
    enable(&b, "member").await;
    connected(&b, "member", Some("ann"), "ca_other_tenant").await;
    allow(&a, FETCH).await;
    let ann = token(&a, "ann", "ann-bot");
    assert!(listed(&app, &ann).await.is_empty());
    assert!(refused(&call(&app, &ann, FETCH).await));
    assert!(fake.executed.lock().unwrap().is_empty());
}

async fn outbox_types(s: &Store, t: &TenantId) -> Vec<String> {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_scalar("select type from outbox where tenant_id = $1 order by seq")
        .bind(t.as_str())
        .fetch_all(&mut *tx)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore]
async fn only_admins_enable_apps_and_only_connectable_ones() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let body = || Some(json!({ "mode": "member" }));
    let (st, _) =
        api_support::call(&w, "PUT", "/v1/tools/apps/gmail", Some((&t, "bob")), body()).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    for app in ["legacy", "nosuchapp"] {
        let uri = format!("/v1/tools/apps/{app}");
        let (st, _) = api_support::call(&w, "PUT", &uri, Some((&t, "ann")), body()).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{app}");
    }
    let (st, v) =
        api_support::call(&w, "PUT", "/v1/tools/apps/gmail", Some((&t, "ann")), body()).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert!(
        outbox_types(&s, &t)
            .await
            .contains(&"tool_app.enabled.v1".to_owned())
    );
    // Members can read the app and its actions by column.
    let (st, v) =
        api_support::call(&w, "GET", "/v1/tools/apps/gmail", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["mode"], "member");
    let column = |id: &str| {
        v["actions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["id"] == id)
            .unwrap()["column"]
            .clone()
    };
    assert_eq!(column(FETCH), "read");
    assert_eq!(column(SEND), "write");
    assert_eq!(column(DELETE), "destructive");
}

#[tokio::test]
#[ignore]
async fn the_allow_list_refuses_destructive_and_unknown_actions() {
    let s = app_store().await;
    let t = org(&s).await;
    enable(&t, "member").await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let (w, t) = (&w, &t);
    let put = |tools: Value| async move {
        api_support::call(
            w,
            "PUT",
            "/v1/tools/apps/gmail/allowed",
            Some((t, "ann")),
            Some(json!({ "tools": tools })),
        )
        .await
    };
    assert_eq!(put(json!([DELETE])).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        put(json!(["composio.gmail.nope"])).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        put(json!(["composio.github.list_repos"])).await.0,
        StatusCode::BAD_REQUEST
    );
    let (st, v) = put(json!([SEND, FETCH])).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["allowed"], json!([FETCH, SEND]));
    // Each tick records whether the action was tagged read then (ORY-228).
    let ticks: Vec<(String, bool)> = sqlx::query_as(
        "select tool, read from tool_app_allowed where tenant_id = $1 order by tool",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(
        ticks,
        vec![(FETCH.to_owned(), true), (SEND.to_owned(), false)]
    );
    let (st, _) = api_support::call(
        w,
        "PUT",
        "/v1/tools/apps/gmail/allowed",
        Some((t, "bob")),
        Some(json!({ "tools": [] })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
#[ignore]
async fn a_preset_ticks_the_actions_it_covers_and_never_a_destructive_one() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let (w, t) = (&w, &t);
    let put = |who: &'static str, access: &'static str| async move {
        api_support::call(
            w,
            "PUT",
            "/v1/tools/apps/gmail/access",
            Some((t, who)),
            Some(json!({ "access": access })),
        )
        .await
    };
    // Not enabled yet.
    assert_eq!(put("ann", "read").await.0, StatusCode::NOT_FOUND);
    enable(t, "member").await;
    allow(t, SEND).await;
    let (st, v) = put("ann", "read").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    // The preset replaces earlier ticks: only the read-tagged action.
    assert_eq!(v["allowed"], json!([FETCH]));
    let (st, v) = put("ann", "read_write").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["allowed"], json!([FETCH, SEND]));
    // Each tick records what it was when ticked, so only the read counts for a read-only routine.
    let reads: Vec<(String, bool)> = sqlx::query_as(
        "select tool, read from tool_app_allowed where tenant_id = $1 order by tool",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(reads, vec![(FETCH.into(), true), (SEND.into(), false)]);
    let (_, v) = api_support::call(w, "GET", "/v1/tools/apps/gmail", Some((t, "bob")), None).await;
    assert_eq!(v["access"], "read_write");
    assert_eq!(v["allowed"], json!([FETCH, SEND]));
    let (st, v) = put("ann", "ask").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["allowed"], json!([]));
    assert_eq!(put("ann", "write").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(put("ann", "custom").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(put("bob", "read").await.0, StatusCode::FORBIDDEN);
    // Ticking one by one after a preset leaves it: the app is `custom`, never a stale preset.
    assert_eq!(put("ann", "read").await.0, StatusCode::OK);
    let (st, v) = api_support::call(
        w,
        "PUT",
        "/v1/tools/apps/gmail/allowed",
        Some((t, "ann")),
        Some(json!({ "tools": [SEND] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (_, v) = api_support::call(w, "GET", "/v1/tools/apps/gmail", Some((t, "bob")), None).await;
    assert_eq!(v["access"], "custom");
    // Another tenant cannot set this app's preset, nor touch its ticks.
    let other = org(&s).await;
    let (st, _) = api_support::call(
        w,
        "PUT",
        "/v1/tools/apps/gmail/access",
        Some((&other, "ann")),
        Some(json!({ "access": "read_write" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (_, v) = api_support::call(w, "GET", "/v1/tools/apps/gmail", Some((t, "bob")), None).await;
    assert_eq!(v["allowed"], json!([SEND]));
}

#[tokio::test]
#[ignore]
async fn the_read_write_preset_runs_writes_unasked_and_deletes_still_ask() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let app = mcp(&s, &fake);
    enable(&t, "member").await;
    connected(&t, "member", Some("ann"), "ca_ann").await;
    let (st, v) = api_support::call(
        &w,
        "PUT",
        "/v1/tools/apps/gmail/access",
        Some((&t, "ann")),
        Some(json!({ "access": "read_write" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let ann = token(&t, "ann", "ann-bot");
    assert!(!needs_approval(&call(&app, &ann, FETCH).await));
    assert!(!needs_approval(&call(&app, &ann, SEND).await));
    assert_eq!(fake.executed.lock().unwrap().len(), 2);
    assert!(needs_approval(&call(&app, &ann, DELETE).await));
    assert_eq!(fake.executed.lock().unwrap().len(), 2);
}

#[tokio::test]
#[ignore]
async fn the_read_preset_runs_reads_unasked_and_writes_still_ask() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let app = mcp(&s, &fake);
    enable(&t, "member").await;
    connected(&t, "member", Some("ann"), "ca_ann").await;
    let (st, v) = api_support::call(
        &w,
        "PUT",
        "/v1/tools/apps/gmail/access",
        Some((&t, "ann")),
        Some(json!({ "access": "read" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let ann = token(&t, "ann", "ann-bot");
    assert!(!needs_approval(&call(&app, &ann, FETCH).await));
    assert_eq!(fake.executed.lock().unwrap().len(), 1);
    assert!(needs_approval(&call(&app, &ann, SEND).await));
    assert!(needs_approval(&call(&app, &ann, DELETE).await));
    assert_eq!(fake.executed.lock().unwrap().len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_member_connects_confirms_and_disconnects_their_own_account() {
    let s = app_store().await;
    let t = org(&s).await;
    enable(&t, "member").await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let (st, v) = api_support::call(
        &w,
        "POST",
        "/v1/tools/apps/gmail/connect",
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    assert_eq!(v["redirect_url"], "https://connect.composio.dev/link/ln_1");
    let id = v["connection"].as_str().unwrap().to_owned();
    let confirm = format!("/v1/tools/connections/{id}/confirm");
    // Composio has not activated it yet: not active here either.
    let (st, _) = api_support::call(&w, "POST", &confirm, Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::CONFLICT);
    // Only who started it may confirm it.
    fake.active.store(true, Ordering::SeqCst);
    let (st, _) = api_support::call(&w, "POST", &confirm, Some((&t, "cat")), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, v) = api_support::call(&w, "POST", &confirm, Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert!(
        outbox_types(&s, &t)
            .await
            .contains(&"tool_connection.created.v1".to_owned())
    );
    let (_, v) =
        api_support::call(&w, "GET", "/v1/tools/apps/gmail", Some((&t, "bob")), None).await;
    assert_eq!(v["connection"]["id"], id.as_str());
    // Another member may not remove it; bob may.
    let gone = format!("/v1/tools/connections/{id}");
    let (st, _) = api_support::call(&w, "DELETE", &gone, Some((&t, "cat")), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = api_support::call(&w, "DELETE", &gone, Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(
        fake.deleted.lock().unwrap().clone(),
        vec!["ca_bob".to_owned()]
    );
    assert!(
        outbox_types(&s, &t)
            .await
            .contains(&"tool_connection.removed.v1".to_owned())
    );
}

#[tokio::test]
#[ignore]
async fn an_org_connection_is_an_admins_and_a_link_off_composio_is_refused() {
    let s = app_store().await;
    let t = org(&s).await;
    enable(&t, "org").await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let (st, _) = api_support::call(
        &w,
        "POST",
        "/v1/tools/apps/gmail/connect",
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    fake.evil_link.store(true, Ordering::SeqCst);
    let (st, _) = api_support::call(
        &w,
        "POST",
        "/v1/tools/apps/gmail/connect",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    fake.evil_link.store(false, Ordering::SeqCst);
    let (st, v) = api_support::call(
        &w,
        "POST",
        "/v1/tools/apps/gmail/connect",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
}

async fn connections(s: &Store, t: &TenantId) -> i64 {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_scalar("select count(*) from tool_connections")
        .fetch_one(&mut *tx)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore]
async fn a_mode_change_disabling_or_leaving_removes_connections() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let put = |mode: &str| {
        let body = Some(json!({ "mode": mode }));
        let w = &w;
        let t = &t;
        async move {
            api_support::call(w, "PUT", "/v1/tools/apps/gmail", Some((t, "ann")), body)
                .await
                .0
        }
    };
    assert_eq!(put("member").await, StatusCode::OK);
    connected(&t, "member", Some("bob"), "ca_bob").await;
    connected(&t, "member", Some("cat"), "ca_cat").await;
    // Switching to a shared account removes the members' own connections.
    assert_eq!(put("org").await, StatusCode::OK);
    assert_eq!(connections(&s, &t).await, 0);
    let mut deleted = fake.deleted.lock().unwrap().clone();
    deleted.sort();
    assert_eq!(deleted, vec!["ca_bob".to_owned(), "ca_cat".to_owned()]);
    // Disabling removes the org's.
    connected(&t, "org", None, "ca_org").await;
    allow(&t, FETCH).await;
    let (st, _) = api_support::call(
        &w,
        "DELETE",
        "/v1/tools/apps/gmail",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(connections(&s, &t).await, 0);
    assert!(
        outbox_types(&s, &t)
            .await
            .contains(&"tool_app.disabled.v1".to_owned())
    );
    // A member who leaves takes their connection with them.
    enable(&t, "member").await;
    connected(&t, "member", Some("bob"), "ca_bob2").await;
    let mut tx = s.begin(&t).await.unwrap();
    store::remove_member(&mut tx, &member("bob")).await.unwrap();
    tx.commit().await.unwrap();
    assert_eq!(connections(&s, &t).await, 0);
}

#[tokio::test]
#[ignore]
async fn a_grant_may_name_an_enabled_app_or_one_of_its_actions() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    let until = (OffsetDateTime::now_utc() + Duration::days(1))
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap();
    let body = |tool: &str| {
        Some(
            json!({ "principal": { "kind": "agent", "id": "ops" }, "tool": tool, "expires_at": until }),
        )
    };
    // Not enabled yet: refused.
    let (st, _) = api_support::call(
        &w,
        "POST",
        "/v1/grants",
        Some((&t, "ann")),
        body("composio.gmail"),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    enable(&t, "org").await;
    for ok in ["composio.gmail", SEND] {
        let (st, v) =
            api_support::call(&w, "POST", "/v1/grants", Some((&t, "ann")), body(ok)).await;
        assert_eq!(st, StatusCode::CREATED, "{ok} {v}");
    }
    for bad in ["composio.gmail.nope", "composio.github"] {
        let (st, _) =
            api_support::call(&w, "POST", "/v1/grants", Some((&t, "ann")), body(bad)).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");
    }
}

// ── Triggers and skills (docs/tools.md 18.8, 18.9) ──────────────────────────────────────────────

use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use mandate::composio::triggers::{Hooks, routes as hook_routes};
use mandate::guard::{Guard, GuardError, Screen, Verdict};

/// Passes every text, or blocks every one.
struct Pass(bool);

#[async_trait]
impl Guard for Pass {
    async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
        Ok(if self.0 {
            Verdict::Pass
        } else {
            Verdict::Block
        })
    }
}

#[async_trait]
impl Screen for Pass {
    async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
        Ok(if self.0 {
            Verdict::Pass
        } else {
            Verdict::Block
        })
    }
}

fn hooks(store: &Store, fake: &Arc<Fake>, screens_pass: bool) -> axum::Router {
    hook_routes(Arc::new(Hooks {
        store: store.clone(),
        composio: Arc::new(Composio::new(fake.clone(), store.clone())),
        secret: Arc::new(std::sync::RwLock::new(Some(SECRET.into()))),
        screen: Arc::new(Pass(screens_pass)),
        guard: Arc::new(Pass(true)),
    }))
}

/// One delivery as Composio signs it; `secret` lets a test forge one.
async fn deliver(app: &axum::Router, secret: &str, id: &str, event: &Value) -> StatusCode {
    let ts = OffsetDateTime::now_utc().unix_timestamp();
    deliver_at(app, secret, id, event, ts).await
}

/// `deliver`, signed (correctly) for timestamp `ts`.
async fn deliver_at(
    app: &axum::Router,
    secret: &str,
    id: &str,
    event: &Value,
    ts: i64,
) -> StatusCode {
    let body = event.to_string();
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("{id}.{ts}.{body}").as_bytes());
    let sig = base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes());
    let req = Request::post("/v1/hooks/composio")
        .header("content-type", "application/json")
        .header("webhook-id", id)
        .header("webhook-timestamp", ts.to_string())
        .header("webhook-signature", format!("v1,{sig}"))
        .body(Body::from(body))
        .unwrap();
    app.clone().oneshot(req).await.unwrap().status()
}

fn trigger_event(ti: &str, account: &str) -> Value {
    json!({
        "id": "ignored", "type": "composio.trigger.message", "timestamp": "2026-12-01T10:00:00Z",
        "metadata": { "trigger_id": ti, "trigger_slug": "GMAIL_NEW_GMAIL_MESSAGE",
            "toolkit_slug": "gmail", "connected_account_id": account, "auth_config_id": "ac_1",
            "user_id": "u", "log_id": "l" },
        "data": { "from": "client@example.com", "subject": "Invoice overdue", "body": "long text" }
    })
}

/// Gmail on (member mode), bob connected as `ca_bob`, the new-message type allowed, and a trigger
/// `ti_bob` of bob's starting `bob-bot`. Returns the trigger's id.
async fn bob_trigger(t: &TenantId) -> Uuid {
    bob_trigger_on(t, "ca_bob").await
}

/// `bob_trigger`, with bob's Gmail connected as `account`.
async fn bob_trigger_on(t: &TenantId, account: &str) -> Uuid {
    enable(t, "member").await;
    connected(t, "member", Some("bob"), account).await;
    let pool = admin_pool().await;
    sqlx::query(
        "insert into tool_app_triggers (tenant_id, app, trigger_slug, allowed_by) \
         values ($1, 'gmail', 'GMAIL_NEW_GMAIL_MESSAGE', 'ann')",
    )
    .bind(t.as_str())
    .execute(&pool)
    .await
    .unwrap();
    let id = Uuid::new_v4();
    sqlx::query(
        "insert into tool_triggers (tenant_id, id, app, trigger_slug, name, connection, agent, \
           composio_id, config, state, created_by) \
         select $1, $2, 'gmail', 'GMAIL_NEW_GMAIL_MESSAGE', 'New email', c.id, 'bob-bot', $3, '{}', 'active', 'bob' \
         from tool_connections c where c.tenant_id = $1 and c.owner_id = 'bob'",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(format!("ti_bob_{}", t.as_str()))
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "insert into tool_trigger_routes (composio_id, tenant_id, trigger) values ($1, $2, $3)",
    )
    .bind(format!("ti_bob_{}", t.as_str()))
    .bind(t.as_str())
    .bind(id)
    .execute(&pool)
    .await
    .unwrap();
    id
}

/// (run id, outcome, summary, conversation) of a trigger's runs, oldest first.
async fn trigger_runs(
    t: &TenantId,
    trigger: Uuid,
) -> Vec<(Uuid, String, Option<String>, Option<Uuid>)> {
    sqlx::query_as(
        "select id, outcome, summary, conversation from schedule_runs \
         where tenant_id = $1 and trigger = $2 order by started_at, id",
    )
    .bind(t.as_str())
    .bind(trigger)
    .fetch_all(&admin_pool().await)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn a_forged_or_unsigned_trigger_event_is_refused() {
    let s = app_store().await;
    let t = org(&s).await;
    let trigger = bob_trigger(&t).await;
    let fake = Arc::new(Fake::default());
    let app = hooks(&s, &fake, true);
    let ti = format!("ti_bob_{}", t.as_str());
    let ev = trigger_event(&ti, "ca_bob");
    assert_eq!(
        deliver(&app, "not-the-secret", "msg_1", &ev).await,
        StatusCode::UNAUTHORIZED
    );
    let unsigned = Request::post("/v1/hooks/composio")
        .body(Body::from(ev.to_string()))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(unsigned).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert!(trigger_runs(&t, trigger).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_trigger_event_starts_one_run_with_a_screened_summary() {
    let s = app_store().await;
    let t = org(&s).await;
    let trigger = bob_trigger(&t).await;
    let fake = Arc::new(Fake::default());
    let app = hooks(&s, &fake, true);
    let ev = trigger_event(&format!("ti_bob_{}", t.as_str()), "ca_bob");
    assert_eq!(
        deliver(&app, SECRET, "msg_1", &ev).await,
        StatusCode::NO_CONTENT
    );
    // Composio delivers again: the same webhook-id starts nothing more.
    assert_eq!(
        deliver(&app, SECRET, "msg_1", &ev).await,
        StatusCode::NO_CONTENT
    );
    let runs = trigger_runs(&t, trigger).await;
    assert_eq!(runs.len(), 1, "{runs:?}");
    let (run, outcome, summary, conversation) = &runs[0];
    assert_eq!(outcome, "started");
    let summary = summary.clone().unwrap();
    assert!(summary.contains("from: client@example.com"), "{summary}");
    assert!(summary.contains("subject: Invoice overdue"), "{summary}");
    let conversation = conversation.unwrap();
    // Opened for bob, as the run, with eve told the trigger, mode and summary.
    let (owner, schedule_run): (String, Option<Uuid>) = sqlx::query_as(
        "select member, schedule_run from conversations where tenant_id = $1 and id = $2",
    )
    .bind(t.as_str())
    .bind(conversation)
    .fetch_one(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!((owner.as_str(), schedule_run), ("bob", Some(*run)));
    // The bus carries ids only: the event's text is nowhere in the outbox.
    let leaked: i64 = sqlx::query_scalar(
        "select count(*) from outbox where tenant_id = $1 and data::text like '%client@example.com%'",
    )
    .bind(t.as_str())
    .fetch_one(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(leaked, 0);
    assert!(
        outbox_types(&s, &t)
            .await
            .contains(&"tool_trigger.fired.v1".to_owned())
    );
    // The run acts as bob-bot's agent principal while its trigger lives.
    let mut tx = s.begin(&t).await.unwrap();
    let live = mandate::schedules::live_run(
        &mut tx,
        &AgentId::parse("bob-bot").unwrap(),
        *run,
        OffsetDateTime::now_utc(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(live.creator.as_str(), "bob");
    assert_eq!(live.schedule, None);
    drop(tx);
    // Disconnecting ends the trigger, and with it the run's authority.
    sqlx::query("delete from tool_connections where tenant_id = $1 and owner_id = 'bob'")
        .bind(t.as_str())
        .execute(&admin_pool().await)
        .await
        .unwrap();
    let mut tx = s.begin(&t).await.unwrap();
    let refused = mandate::schedules::live_run(
        &mut tx,
        &AgentId::parse("bob-bot").unwrap(),
        *run,
        OffsetDateTime::now_utc(),
    )
    .await
    .unwrap();
    assert!(refused.is_err(), "{refused:?}");
}

#[tokio::test]
#[ignore]
async fn a_trigger_event_for_another_account_or_trigger_starts_nothing() {
    let s = app_store().await;
    let t = org(&s).await;
    let trigger = bob_trigger(&t).await;
    let fake = Arc::new(Fake::default());
    let app = hooks(&s, &fake, true);
    let ti = format!("ti_bob_{}", t.as_str());
    // Composio names another account for bob's trigger: a hint we don't trust.
    let wrong = trigger_event(&ti, "ca_someone_else");
    assert_eq!(
        deliver(&app, SECRET, "msg_1", &wrong).await,
        StatusCode::NO_CONTENT
    );
    let unknown = trigger_event("ti_nobody", "ca_bob");
    assert_eq!(
        deliver(&app, SECRET, "msg_2", &unknown).await,
        StatusCode::NO_CONTENT
    );
    assert!(trigger_runs(&t, trigger).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_removed_trigger_is_deleted_at_composio_on_its_next_event() {
    let s = app_store().await;
    let t = org(&s).await;
    let trigger = bob_trigger(&t).await;
    let fake = Arc::new(Fake::default());
    let app = hooks(&s, &fake, true);
    let ti = format!("ti_bob_{}", t.as_str());
    sqlx::query("delete from tool_triggers where tenant_id = $1 and id = $2")
        .bind(t.as_str())
        .bind(trigger)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    assert_eq!(
        deliver(&app, SECRET, "msg_1", &trigger_event(&ti, "ca_bob")).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        fake.deleted_triggers.lock().unwrap().clone(),
        vec![ti.clone()]
    );
    let route: i64 =
        sqlx::query_scalar("select count(*) from tool_trigger_routes where composio_id = $1")
            .bind(&ti)
            .fetch_one(&admin_pool().await)
            .await
            .unwrap();
    assert_eq!(route, 0);
    assert!(trigger_runs(&t, trigger).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn trigger_runs_are_capped_and_a_withheld_summary_still_starts_one() {
    let s = app_store().await;
    let t = org(&s).await;
    let trigger = bob_trigger(&t).await;
    let fake = Arc::new(Fake::default());
    // The screen blocks the summary: the run starts with ids only.
    let blocked = hooks(&s, &fake, false);
    let ti = format!("ti_bob_{}", t.as_str());
    assert_eq!(
        deliver(&blocked, SECRET, "msg_0", &trigger_event(&ti, "ca_bob")).await,
        StatusCode::NO_CONTENT
    );
    let runs = trigger_runs(&t, trigger).await;
    assert_eq!((runs[0].1.as_str(), runs[0].2.clone()), ("started", None));
    // Nine more fill the hour; the eleventh starts nothing and leaves no row.
    let app = hooks(&s, &fake, true);
    for i in 1..=10 {
        let id = format!("msg_{i}");
        assert_eq!(
            deliver(&app, SECRET, &id, &trigger_event(&ti, "ca_bob")).await,
            StatusCode::NO_CONTENT
        );
    }
    let outcomes: Vec<String> = trigger_runs(&t, trigger)
        .await
        .into_iter()
        .map(|r| r.1)
        .collect();
    assert_eq!(outcomes.len(), 10, "{outcomes:?}");
    assert!(outcomes.iter().all(|o| o == "started"), "{outcomes:?}");
    // Runs that failed (agent paused, creator gone) still count: no fresh run past the cap.
    sqlx::query(
        "update schedule_runs set outcome = 'failed' where tenant_id = $1 and trigger = $2",
    )
    .bind(t.as_str())
    .bind(trigger)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    assert_eq!(
        deliver(&app, SECRET, "msg_11", &trigger_event(&ti, "ca_bob")).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(trigger_runs(&t, trigger).await.len(), 10);
}

async fn trigger_count(t: &TenantId) -> i64 {
    sqlx::query_scalar("select count(*) from tool_triggers where tenant_id = $1")
        .bind(t.as_str())
        .fetch_one(&admin_pool().await)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore]
async fn a_member_sets_a_trigger_on_their_own_connection_and_disconnecting_ends_it() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    enable(&t, "member").await;
    let new = |slug: &str| Some(json!({ "type": slug, "config": { "labelIds": "INBOX" } }));
    let uri = "/v1/tools/apps/gmail/triggers";
    // Not allowed yet.
    let (st, _) = api_support::call(
        &w,
        "POST",
        uri,
        Some((&t, "bob")),
        new("GMAIL_NEW_GMAIL_MESSAGE"),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    // Only admins allow types, and only the app's own.
    let allow = |types: Value| Some(json!({ "types": types }));
    let (st, _) = api_support::call(
        &w,
        "PUT",
        "/v1/tools/apps/gmail/triggers/allowed",
        Some((&t, "bob")),
        allow(json!(["GMAIL_NEW_GMAIL_MESSAGE"])),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = api_support::call(
        &w,
        "PUT",
        "/v1/tools/apps/gmail/triggers/allowed",
        Some((&t, "ann")),
        allow(json!(["GITHUB_COMMIT_EVENT"])),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _) = api_support::call(
        &w,
        "PUT",
        "/v1/tools/apps/gmail/triggers/allowed",
        Some((&t, "ann")),
        allow(json!(["GMAIL_NEW_GMAIL_MESSAGE"])),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Allowed, but bob has not connected.
    let (st, _) = api_support::call(
        &w,
        "POST",
        uri,
        Some((&t, "bob")),
        new("GMAIL_NEW_GMAIL_MESSAGE"),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    connected(&t, "member", Some("bob"), "ca_bob").await;
    // A member's trigger never names another agent.
    let (st, _) = api_support::call(
        &w,
        "POST",
        uri,
        Some((&t, "bob")),
        Some(json!({ "type": "GMAIL_NEW_GMAIL_MESSAGE", "agent": "ops" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, v) = api_support::call(
        &w,
        "POST",
        uri,
        Some((&t, "bob")),
        new("GMAIL_NEW_GMAIL_MESSAGE"),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    assert_eq!(v["agent"], "bob-bot");
    assert_eq!(v["shared"], false);
    let up = fake.upserted.lock().unwrap().clone();
    assert_eq!(up[0].1, "ca_bob");
    assert_eq!(up[0].2, format!("mandate:{t}:bob"));
    // Listed for bob; cat sees none of bob's.
    let (_, mine) = api_support::call(&w, "GET", uri, Some((&t, "bob")), None).await;
    assert_eq!(mine["triggers"].as_array().unwrap().len(), 1);
    let (_, cats) = api_support::call(&w, "GET", uri, Some((&t, "cat")), None).await;
    assert_eq!(cats["triggers"].as_array().unwrap().len(), 0);
    // cat may not remove it.
    let gone = format!("/v1/tools/triggers/{}", v["id"].as_str().unwrap());
    let (st, _) = api_support::call(&w, "DELETE", &gone, Some((&t, "cat")), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    // Disconnecting removes the trigger with the connection.
    let (_, detail) =
        api_support::call(&w, "GET", "/v1/tools/apps/gmail", Some((&t, "bob")), None).await;
    let conn = detail["connection"]["id"].as_str().unwrap().to_owned();
    let (st, _) = api_support::call(
        &w,
        "DELETE",
        &format!("/v1/tools/connections/{conn}"),
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(trigger_count(&t).await, 0);
    assert!(
        outbox_types(&s, &t)
            .await
            .contains(&"tool_trigger.removed.v1".to_owned())
    );
}

#[tokio::test]
#[ignore]
async fn an_org_trigger_needs_an_admin_and_an_agent_and_unticking_its_type_ends_it() {
    let s = app_store().await;
    let t = org(&s).await;
    // ann sets the ops bot's trigger, so she must be able to use the ops bot.
    exec(
        &s,
        &t,
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'ops-team', 'ann')",
        &[],
    )
    .await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    enable(&t, "org").await;
    connected(&t, "org", None, "ca_org").await;
    let allow = |types: Value| Some(json!({ "types": types }));
    let (st, _) = api_support::call(
        &w,
        "PUT",
        "/v1/tools/apps/gmail/triggers/allowed",
        Some((&t, "ann")),
        allow(json!(["GMAIL_NEW_GMAIL_MESSAGE"])),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let uri = "/v1/tools/apps/gmail/triggers";
    let body = |agent: Option<&str>| {
        let mut b = json!({ "type": "GMAIL_NEW_GMAIL_MESSAGE" });
        if let Some(a) = agent {
            b["agent"] = json!(a);
        }
        Some(b)
    };
    let (st, _) = api_support::call(&w, "POST", uri, Some((&t, "bob")), body(Some("ops"))).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = api_support::call(&w, "POST", uri, Some((&t, "ann")), body(None)).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, v) = api_support::call(&w, "POST", uri, Some((&t, "ann")), body(Some("ops"))).await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    assert_eq!(
        (v["agent"].as_str(), v["shared"].as_bool()),
        (Some("ops"), Some(true))
    );
    assert_eq!(
        fake.upserted.lock().unwrap()[0].2,
        format!("mandate:{t}:org")
    );
    // Unticking the type removes its triggers here and at Composio.
    let (st, _) = api_support::call(
        &w,
        "PUT",
        "/v1/tools/apps/gmail/triggers/allowed",
        Some((&t, "ann")),
        allow(json!([])),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(trigger_count(&t).await, 0);
    assert_eq!(fake.deleted_triggers.lock().unwrap().len(), 1);
}

/// Masks a six-digit code the way the guardrail does (ORY-143); passes anything else.
struct MaskCodes;

#[async_trait]
impl Guard for MaskCodes {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        Ok(match text.replace("482913", "{PIN}") {
            masked if masked != text => Verdict::Mask(masked),
            _ => Verdict::Pass,
        })
    }
}

fn mcp_with_skills(store: &Store, fake: &Arc<Fake>) -> axum::Router {
    mcp_with_skills_guarded(store, fake, Arc::new(Pass(true)))
}

fn mcp_with_skills_guarded(store: &Store, fake: &Arc<Fake>, guard: Arc<dyn Guard>) -> axum::Router {
    let c = Composio::new(fake.clone(), store.clone()).with_screens(Arc::new(Pass(true)), guard);
    router(Arc::new(AppState {
        store: store.clone(),
        policy: policy(),
        catalog: Catalog::new(vec![]).with_composio(Arc::new(c)),
        assertion_key: key().verifying_key(),
        assertion_signing_key: key(),
        workos: None,
    }))
}

#[tokio::test]
#[ignore]
async fn skills_find_needs_a_connection_and_names_only_our_own_tools() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp_with_skills(&s, &fake);
    let ann = token(&t, "ann", "ann-bot");
    enable(&t, "member").await;
    // Nothing connected: not listed, and a call is refused before Composio is asked.
    assert!(
        !listed(&app, &ann)
            .await
            .iter()
            .any(|(n, _)| n == "skills.find")
    );
    let out = rpc(
        &app,
        &ann,
        "tools/call",
        json!({ "name": "skills.find", "arguments": { "use_case": "triage my inbox" } }),
    )
    .await;
    assert_eq!(out["result"]["isError"], true, "{out}");
    assert!(fake.searched.lock().unwrap().is_empty());
    connected(&t, "member", Some("ann"), "ca_ann").await;
    let tools = listed(&app, &ann).await;
    assert!(
        tools.contains(&("skills.find".to_owned(), "run".to_owned())),
        "{tools:?}"
    );
    let out = rpc(
        &app,
        &ann,
        "tools/call",
        json!({ "name": "skills.find", "arguments": { "use_case": "triage my inbox" } }),
    )
    .await;
    let skill = &out["result"]["structuredContent"]["skill"];
    assert_eq!(skill["steps"], json!(["Fetch the newest emails"]), "{out}");
    // GitHub isn't connected here, so its tool is left out.
    assert_eq!(skill["tools"], json!([FETCH]));
    assert_eq!(
        fake.searched.lock().unwrap()[0],
        ("triage my inbox".to_owned(), vec!["gmail".to_owned()])
    );
}

#[tokio::test]
#[ignore]
async fn skills_find_sends_composio_only_the_masked_use_case() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let app = mcp_with_skills_guarded(&s, &fake, Arc::new(MaskCodes));
    let ann = token(&t, "ann", "ann-bot");
    enable(&t, "member").await;
    connected(&t, "member", Some("ann"), "ca_ann").await;
    let out = rpc(
        &app,
        &ann,
        "tools/call",
        json!({ "name": "skills.find", "arguments": { "use_case": "sign in with code 482913" } }),
    )
    .await;
    assert_ne!(out["result"]["isError"], true, "{out}");
    // The guard masked the code: only its copy leaves for Composio, never the original.
    let searched = fake.searched.lock().unwrap();
    assert_eq!(searched.len(), 1);
    assert_eq!(searched[0].0, "sign in with code {PIN}");
}

#[tokio::test]
#[ignore]
async fn concurrent_deliveries_never_pass_the_cap() {
    let s = app_store().await;
    let t = org(&s).await;
    let trigger = bob_trigger(&t).await;
    let fake = Arc::new(Fake::default());
    let app = hooks(&s, &fake, true);
    let ti = format!("ti_bob_{}", t.as_str());
    let ev = trigger_event(&ti, "ca_bob");
    // Twenty emails at once: each delivery counts and inserts under the same locks.
    let ids: Vec<String> = (0..20).map(|i| format!("burst_{i}")).collect();
    let statuses =
        futures::future::join_all(ids.iter().map(|id| deliver(&app, SECRET, id, &ev))).await;
    assert!(
        statuses.iter().all(|st| *st == StatusCode::NO_CONTENT),
        "{statuses:?}"
    );
    let runs = trigger_runs(&t, trigger).await;
    assert_eq!(runs.len(), 10, "{runs:?}");
}

#[tokio::test]
#[ignore]
async fn a_replayed_delivery_older_than_five_minutes_is_refused() {
    let s = app_store().await;
    let t = org(&s).await;
    let trigger = bob_trigger(&t).await;
    let fake = Arc::new(Fake::default());
    let app = hooks(&s, &fake, true);
    let ev = trigger_event(&format!("ti_bob_{}", t.as_str()), "ca_bob");
    // Signed with the right secret, but six minutes ago.
    let old = OffsetDateTime::now_utc().unix_timestamp() - 360;
    assert_eq!(
        deliver_at(&app, SECRET, "msg_old", &ev, old).await,
        StatusCode::UNAUTHORIZED
    );
    assert!(trigger_runs(&t, trigger).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn one_tenants_trigger_never_runs_on_another_tenants_account() {
    let s = app_store().await;
    let a = org(&s).await;
    let b = org(&s).await;
    let ta = bob_trigger_on(&a, "ca_bob_a").await;
    let tb = bob_trigger_on(&b, "ca_bob_b").await;
    let fake = Arc::new(Fake::default());
    let app = hooks(&s, &fake, true);
    // A's trigger with B's account, and B's with A's: both dropped.
    let a_on_b = trigger_event(&format!("ti_bob_{}", a.as_str()), "ca_bob_b");
    let b_on_a = trigger_event(&format!("ti_bob_{}", b.as_str()), "ca_bob_a");
    assert_eq!(
        deliver(&app, SECRET, "x1", &a_on_b).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        deliver(&app, SECRET, "x2", &b_on_a).await,
        StatusCode::NO_CONTENT
    );
    assert!(trigger_runs(&a, ta).await.is_empty());
    assert!(trigger_runs(&b, tb).await.is_empty());
    // Each on its own account does start, so the drops above were the account check.
    let own = trigger_event(&format!("ti_bob_{}", a.as_str()), "ca_bob_a");
    assert_eq!(
        deliver(&app, SECRET, "x3", &own).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(trigger_runs(&a, ta).await.len(), 1);
    assert!(trigger_runs(&b, tb).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn an_unknown_webhook_secret_answers_503() {
    let s = app_store().await;
    let t = org(&s).await;
    let trigger = bob_trigger(&t).await;
    let fake = Arc::new(Fake::default());
    let app = hook_routes(Arc::new(Hooks {
        store: s.clone(),
        composio: Arc::new(Composio::new(fake.clone(), s.clone())),
        secret: Arc::new(std::sync::RwLock::new(None)),
        screen: Arc::new(Pass(true)),
        guard: Arc::new(Pass(true)),
    }));
    let ev = trigger_event(&format!("ti_bob_{}", t.as_str()), "ca_bob");
    assert_eq!(
        deliver(&app, SECRET, "msg_1", &ev).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert!(trigger_runs(&t, trigger).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn an_org_trigger_needs_an_agent_its_admin_may_use() {
    let s = app_store().await;
    let t = org(&s).await;
    let fake = Arc::new(Fake::default());
    let w = web(&s, &fake);
    enable(&t, "org").await;
    connected(&t, "org", None, "ca_org").await;
    let (st, _) = api_support::call(
        &w,
        "PUT",
        "/v1/tools/apps/gmail/triggers/allowed",
        Some((&t, "ann")),
        Some(json!({ "types": ["GMAIL_NEW_GMAIL_MESSAGE"] })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // ann is not on the ops team, so its runs (accounted to her) could never act.
    let (st, _) = api_support::call(
        &w,
        "POST",
        "/v1/tools/apps/gmail/triggers",
        Some((&t, "ann")),
        Some(json!({ "type": "GMAIL_NEW_GMAIL_MESSAGE", "agent": "bob-bot" })),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert!(fake.upserted.lock().unwrap().is_empty());
}
