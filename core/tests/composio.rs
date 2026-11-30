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
use mandate::composio::client::{Executed, Link, RawAction, Toolkit, ToolkitPage};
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
