//! The identity resolver (ORY-110): `directory.resolve` and `directory.expand` through the MCP
//! server and its gate, the risky-action check, and `/v1/directory`. Live: need DATABASE_URL (a
//! superuser), run with `--ignored`.
mod api_support;
mod common;
use api_support::{add_member, call as web, outbox, personal_agent, team_agent};
use async_trait::async_trait;
use axum::body::Body;
use common::{admin_pool, app_store};
use ed25519_dalek::SigningKey;
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use mandate::assertion::{self, Assertion};
use mandate::guard::{Guard, GuardError, Screen, Verdict};
use mandate::ids::{AgentId, MemberId, SpaceId, TenantId};
use mandate::mcp::{AppState, router};
use mandate::policy::Policy;
use mandate::store::Store;
use mandate::tools::Catalog;
use mandate::tools::ask_member::Asks;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use time::OffsetDateTime;
use tower::ServiceExt;
use uuid::Uuid;

struct Pass;

#[async_trait]
impl Screen for Pass {
    async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
        Ok(Verdict::Pass)
    }
}

#[async_trait]
impl Guard for Pass {
    async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
        Ok(Verdict::Pass)
    }
}

fn key() -> SigningKey {
    SigningKey::from_bytes(&[9; 32])
}

fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}

/// The MCP server with the directory tools and `ask_member` (a Write that names a recipient).
fn mcp(store: Store) -> axum::Router {
    let asks = Arc::new(Asks {
        store: store.clone(),
        screen: Arc::new(Pass),
        guard: Arc::new(Pass),
    });
    let mut tools = mandate::tools::ask_member::tools(asks);
    tools.extend(mandate::directory::tools(store.clone()));
    let policy = Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap();
    router(Arc::new(AppState {
        store,
        policy,
        catalog: Catalog::new(tools),
        assertion_key: key().verifying_key(),
        assertion_signing_key: key(),
        workos: None,
    }))
}

/// A live turn token for `member` speaking to `agent` in `conversation`.
fn turn(t: &TenantId, member: &str, agent: &str, conversation: Uuid) -> String {
    turn_in(t, member, agent, conversation, None)
}

/// `turn`, in a channel space.
fn turn_in(
    t: &TenantId,
    member: &str,
    agent: &str,
    conversation: Uuid,
    space: Option<&str>,
) -> String {
    let a = Assertion {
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
    };
    assertion::sign(&a, &key())
}

/// One `tools/call`; the JSON-RPC `result`.
async fn tool(app: &axum::Router, token: &str, name: &str, args: Value) -> Value {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                       "params": { "name": name, "arguments": args } });
    rpc(app, token, body).await["result"].clone()
}

async fn rpc(app: &axum::Router, token: &str, body: Value) -> Value {
    let req = Request::post("/mcp")
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("host", "localhost")
        .header("authorization", format!("Bearer {token}"))
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

/// The structured content of a successful call.
fn ok(r: &Value) -> &Value {
    assert_eq!(r["isError"], false, "{r}");
    &r["structuredContent"]
}

fn ids(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|n| n["id"].as_str().unwrap().to_owned())
        .collect()
}

async fn team(s: &Store, t: &TenantId, id: &str, name: &str, members: &[&str]) {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query("insert into teams (tenant_id, id, name) values ($1, $2, $3)")
        .bind(t.as_str())
        .bind(id)
        .bind(name)
        .execute(&mut *tx)
        .await
        .unwrap();
    for m in members {
        sqlx::query("insert into team_members (tenant_id, team_id, member_id) values ($1, $2, $3)")
            .bind(t.as_str())
            .bind(id)
            .bind(*m)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
}

/// Ivy (the asker, with agent `ivy-bot`), Ana Shah and Bo in Engineering; Ana Rao and Sam in Sales.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    for (id, name) in [
        ("ivy", "Ivy Ito"),
        ("ana-shah", "Ana Shah"),
        ("bo", "Bo Li"),
        ("ana-rao", "Ana Rao"),
        ("sam", "Sam Roy"),
    ] {
        add_member(s, &t, id, name, false).await;
    }
    personal_agent(s, &t, "ivy-bot", "ivy").await;
    personal_agent(s, &t, "ana-shah-bot", "ana-shah").await;
    team(s, &t, "eng", "Engineering", &["ivy", "ana-shah", "bo"]).await;
    team(s, &t, "sales", "Sales", &["ana-rao", "sam"]).await;
    t
}

async fn resolve(app: &axum::Router, token: &str, args: Value) -> Value {
    ok(&tool(app, token, "directory.resolve", args).await).clone()
}

#[tokio::test]
#[ignore]
async fn two_anas_and_the_asker_in_ones_team_resolves_silently() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = mcp(s.clone());
    let ivy = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());

    let r = resolve(&app, &ivy, json!({ "mention": "Ana" })).await;
    assert_eq!(r["status"], "resolved", "{r}");
    // The agent is told to act on the pick, not to ask which one.
    assert!(
        r["next"]
            .as_str()
            .unwrap_or_default()
            .contains("without asking"),
        "{r}"
    );
    assert_eq!(r["pick"]["id"], "ana-shah");
    assert_eq!(r["pick"]["kind"], "member");
    assert_eq!(r["pick"]["name"], "Ana Shah");
    assert_eq!(r["pick"]["role"], "member");
    assert_eq!(
        r["pick"]["teams"],
        json!([{ "id": "eng", "name": "Engineering" }])
    );
    // Another Ana exists, so the silent pick is not certain enough for an action.
    assert_eq!(r["confidence"], "medium");
    assert_eq!(ids(&r["alternates"]), ["ana-rao"]);
    assert_eq!(r["alternates"][0]["teams"][0]["name"], "Sales");
    // Name, role and team only: never an email.
    assert!(!r.to_string().contains("example.com"), "{r}");

    // Sam, in Sales, means the other Ana.
    personal_agent(&s, &t, "sam-bot", "sam").await;
    let sam = turn(&t, "sam", "sam-bot", Uuid::new_v4());
    let r = resolve(&app, &sam, json!({ "mention": "ana" })).await;
    assert_eq!(r["pick"]["id"], "ana-rao", "{r}");

    // Only one Bo in the org: exact.
    let r = resolve(&app, &ivy, json!({ "mention": "Bo" })).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("bo"), &json!("exact")),
        "{r}"
    );
    // Nobody: say so.
    let r = resolve(&app, &ivy, json!({ "mention": "Zed" })).await;
    assert_eq!(r["status"], "none", "{r}");
}

#[tokio::test]
#[ignore]
async fn two_anas_in_the_same_team_ask_once_then_learn() {
    let s = app_store().await;
    let t = org(&s).await;
    add_member(&s, &t, "ana-li", "Ana Li", false).await;
    team(&s, &t, "eng-2", "Platform", &[]).await;
    let mut tx = s.begin(&t).await.unwrap();
    sqlx::query(
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'eng', 'ana-li')",
    )
    .bind(t.as_str())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let app = mcp(s.clone());
    let ivy = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());

    // A true tie inside Ivy's team: ask, with the facts that tell them apart. Sales' Ana is a
    // lower tier and not offered.
    let r = resolve(&app, &ivy, json!({ "mention": "Ana" })).await;
    assert_eq!(r["status"], "ambiguous", "{r}");
    assert!(r.get("next").is_none(), "{r}");
    let mut offered = ids(&r["candidates"]);
    offered.sort();
    assert_eq!(offered, ["ana-li", "ana-shah"]);
    assert!(r.get("pick").is_none());

    // Ivy answers "Ana Li": learned, as a confirmed pick.
    let r = resolve(&app, &ivy, json!({ "mention": "Ana", "choose": "ana-li" })).await;
    assert_eq!(
        (&r["status"], &r["pick"]["id"]),
        (&json!("resolved"), &json!("ana-li")),
        "{r}"
    );
    assert_eq!(r["confidence"], "high");
    let confirmed: Vec<_> = outbox(&s, &t)
        .await
        .into_iter()
        .filter(|(ty, _)| ty == "directory.pick_confirmed.v1")
        .collect();
    assert_eq!(confirmed.len(), 1);
    assert_eq!(
        confirmed[0].1,
        json!({ "asker": "ivy", "target_kind": "member", "target": "ana-li" })
    );

    // Next time, no question, in any conversation and however it is typed.
    let again = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());
    let r = resolve(&app, &again, json!({ "mention": "  ana " })).await;
    assert_eq!(
        (&r["status"], &r["pick"]["id"]),
        (&json!("resolved"), &json!("ana-li")),
        "{r}"
    );
    assert_eq!(r["confidence"], "high");

    // Learned per asker: Bo, in the same team, is still asked.
    personal_agent(&s, &t, "bo-bot", "bo").await;
    let bo = turn(&t, "bo", "bo-bot", Uuid::new_v4());
    let r = resolve(&app, &bo, json!({ "mention": "Ana" })).await;
    assert_eq!(r["status"], "ambiguous", "{r}");

    // A correction across teams is honoured too: the asker said who they mean.
    let r = resolve(&app, &bo, json!({ "mention": "Ana", "choose": "ana-rao" })).await;
    assert_eq!(r["pick"]["id"], "ana-rao", "{r}");
    let r = resolve(&app, &bo, json!({ "mention": "Ana" })).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("ana-rao"), &json!("high")),
        "{r}"
    );

    // Only a candidate for the mention can be chosen: an agent cannot teach the graph a name.
    let r = tool(
        &app,
        &ivy,
        "directory.resolve",
        json!({ "mention": "Ana", "choose": "sam" }),
    )
    .await;
    assert_eq!(r["isError"], true, "{r}");
    // The refusal lists who can be chosen, so the model can correct itself.
    let text = r["content"][0]["text"].as_str().unwrap_or_default();
    assert!(text.contains("\"ana-shah\" (Ana Shah)"), "{r}");

    // The old object form is refused with what to send instead.
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
        "name": "directory.resolve",
        "arguments": { "mention": "Ana", "choose": { "kind": "member", "id": "ana-li" } } } });
    let r = rpc(&app, &ivy, body).await;
    let text = r["error"]["message"].as_str().unwrap_or_default();
    assert!(text.contains("as a string"), "{r}");

    // The name the person was shown works too, when only one candidate has it.
    let r = resolve(&app, &bo, json!({ "mention": "Ana", "choose": "Ana Shah" })).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("ana-shah"), &json!("high")),
        "{r}"
    );
}

#[tokio::test]
#[ignore]
async fn a_removed_member_never_resolves() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = mcp(s.clone());
    let ivy = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());
    // A learned pick and an open pick of the member who leaves.
    resolve(
        &app,
        &ivy,
        json!({ "mention": "Ana", "choose": "ana-shah" }),
    )
    .await;
    personal_agent(&s, &t, "bo-bot", "bo").await;
    resolve(
        &app,
        &turn(&t, "bo", "bo-bot", Uuid::new_v4()),
        json!({ "mention": "Ana" }),
    )
    .await;

    let mut tx = s.begin(&t).await.unwrap();
    mandate::store::remove_member(&mut tx, &MemberId::parse("ana-shah").unwrap())
        .await
        .unwrap();
    tx.commit().await.unwrap();

    // Gone in the removal transaction: node, edges and picks.
    let pool = admin_pool().await;
    for table in ["directory_nodes", "directory_edges", "directory_picks"] {
        let n: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "select count(*) from {table} where tenant_id = $1 and 'ana-shah' in \
             ({})",
            match table {
                "directory_nodes" => "id",
                "directory_edges" => "src_id, dst_id",
                _ => "asker, picked_id",
            }
        )))
        .bind(t.as_str())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(n, 0, "{table}");
    }

    let r = resolve(&app, &ivy, json!({ "mention": "Ana" })).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("ana-rao"), &json!("exact")),
        "{r}"
    );
    let r = resolve(&app, &ivy, json!({ "mention": "Ana Shah" })).await;
    assert_eq!(r["status"], "none", "{r}");
    let r = tool(
        &app,
        &ivy,
        "directory.expand",
        json!({ "kind": "member", "id": "ana-shah" }),
    )
    .await;
    assert_eq!(r["isError"], true, "{r}");
    // Their personal agent is disabled, so it is gone too.
    let r = resolve(&app, &ivy, json!({ "mention": "Ana", "kind": "agent" })).await;
    assert!(!r.to_string().contains("ana-shah-bot"), "{r}");
}

#[tokio::test]
#[ignore]
async fn no_cross_tenant_results() {
    let s = app_store().await;
    let t = org(&s).await;
    let other = tenant();
    add_member(&s, &other, "ana-x", "Ana Xu", false).await;
    add_member(&s, &other, "bo", "Bo Li", false).await;
    personal_agent(&s, &other, "ana-x-bot", "ana-x").await;
    let app = mcp(s.clone());
    let ivy = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());

    let r = resolve(&app, &ivy, json!({ "mention": "Ana" })).await;
    assert!(!r.to_string().contains("ana-x"), "{r}");
    // The same id in another tenant is another person, and never adds a candidate.
    let r = resolve(&app, &ivy, json!({ "mention": "Bo" })).await;
    assert_eq!(r["confidence"], "exact", "{r}");
    let r = tool(
        &app,
        &ivy,
        "directory.expand",
        json!({ "kind": "member", "id": "ana-x" }),
    )
    .await;
    assert_eq!(r["isError"], true, "{r}");
    let r = tool(
        &app,
        &ivy,
        "directory.expand",
        json!({ "kind": "agent", "id": "ana-x-bot" }),
    )
    .await;
    assert_eq!(r["isError"], true, "{r}");
    let r = tool(
        &app,
        &ivy,
        "directory.resolve",
        json!({ "mention": "Ana", "choose": "ana-x" }),
    )
    .await;
    assert_eq!(r["isError"], true, "{r}");

    let web_app = api_support::app(s.clone());
    let (st, v) = web(
        &web_app,
        "GET",
        "/v1/directory/search?q=ana",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert!(!v.to_string().contains("ana-x"), "{v}");
}

#[tokio::test]
#[ignore]
async fn a_risky_action_on_a_low_confidence_pick_confirms_the_recipient() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = mcp(s.clone());
    let conversation = Uuid::new_v4();
    let ivy = turn(&t, "ivy", "ivy-bot", conversation);
    let pending = || async {
        let pool = admin_pool().await;
        sqlx::query_scalar::<_, i64>("select count(*) from member_requests where tenant_id = $1")
            .bind(t.as_str())
            .fetch_one(&pool)
            .await
            .unwrap()
    };

    let r = resolve(&app, &ivy, json!({ "mention": "Ana" })).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("ana-shah"), &json!("medium")),
        "{r}"
    );

    // A lookup uses the intuitive pick.
    let r = tool(
        &app,
        &ivy,
        "directory.expand",
        json!({ "kind": "member", "id": "ana-shah" }),
    )
    .await;
    assert_eq!(ok(&r)["node"]["id"], "ana-shah");

    // An action on that pick stops and asks who was meant; nothing is sent.
    let ask = json!({ "member": "ana-shah", "question": "Is the deck ready?" });
    let r = tool(&app, &ivy, "ask_member", ask.clone()).await;
    let c = ok(&r);
    assert_eq!(c["status"], "confirm_recipient", "{r}");
    assert_eq!(c["recipient"]["id"], "ana-shah");
    assert_eq!(ids(&c["alternates"]), ["ana-rao"]);
    assert_eq!(pending().await, 0);

    // Confirmed: it goes to the gate as usual, and runs.
    resolve(
        &app,
        &ivy,
        json!({ "mention": "Ana", "choose": "ana-shah" }),
    )
    .await;
    let r = tool(&app, &ivy, "ask_member", ask).await;
    assert!(ok(&r).get("pending").is_some(), "{r}");
    assert_eq!(pending().await, 1);

    // An exact pick never stops an action.
    let r = resolve(&app, &ivy, json!({ "mention": "Bo" })).await;
    assert_eq!(r["confidence"], "exact");
    let r = tool(
        &app,
        &ivy,
        "ask_member",
        json!({ "member": "bo", "question": "Lunch?" }),
    )
    .await;
    assert!(ok(&r).get("pending").is_some(), "{r}");

    // Only a picked recipient stops: Ana Rao was offered as an alternate, never picked.
    let r = tool(
        &app,
        &ivy,
        "ask_member",
        json!({ "member": "ana-rao", "question": "Hi?" }),
    )
    .await;
    assert!(ok(&r).get("pending").is_some(), "{r}");

    // The stop is per asker and conversation: Bo's guess in one conversation stops only there.
    personal_agent(&s, &t, "bo-bot", "bo").await;
    let (here, there) = (Uuid::new_v4(), Uuid::new_v4());
    let r = resolve(
        &app,
        &turn(&t, "bo", "bo-bot", here),
        json!({ "mention": "Ana" }),
    )
    .await;
    assert_eq!(r["confidence"], "medium", "{r}");
    let q = |text: &str| json!({ "member": "ana-shah", "question": text });
    let r = tool(
        &app,
        &turn(&t, "bo", "bo-bot", there),
        "ask_member",
        q("Q1?"),
    )
    .await;
    assert!(ok(&r).get("pending").is_some(), "{r}");
    let r = tool(
        &app,
        &turn(&t, "bo", "bo-bot", here),
        "ask_member",
        q("Q2?"),
    )
    .await;
    assert_eq!(ok(&r)["status"], "confirm_recipient", "{r}");
    // Saying the full name settles the guess in that conversation, without learning anything.
    let r = resolve(
        &app,
        &turn(&t, "bo", "bo-bot", here),
        json!({ "mention": "Ana Shah" }),
    )
    .await;
    assert_eq!(r["confidence"], "exact", "{r}");
    let r = tool(
        &app,
        &turn(&t, "bo", "bo-bot", here),
        "ask_member",
        q("Q2?"),
    )
    .await;
    assert!(ok(&r).get("pending").is_some(), "{r}");
}

#[tokio::test]
#[ignore]
async fn expand_shows_agents_teams_and_owners_only() {
    let s = app_store().await;
    let t = org(&s).await;
    team_agent(&s, &t, "eng-bot", "eng", &[]).await;
    personal_agent(&s, &t, "ana-old-bot", "ana-shah").await;
    api_support::admin_exec(
        "update agents set disabled = true where tenant_id = $1 and id = 'ana-old-bot'",
        &[t.as_str()],
    )
    .await;
    let app = mcp(s.clone());
    let ivy = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());

    let r = tool(
        &app,
        &ivy,
        "directory.expand",
        json!({ "kind": "member", "id": "ana-shah" }),
    )
    .await;
    let v = ok(&r);
    assert_eq!(v["node"]["name"], "Ana Shah");
    assert_eq!(ids(&v["teams"]), ["eng"]);
    let mut agents = ids(&v["agents"]);
    agents.sort();
    // Her own agent and her team's bot; never a disabled one.
    assert_eq!(agents, ["ana-shah-bot", "eng-bot"]);
    assert!(!v.to_string().contains("example.com"), "{v}");

    let r = tool(
        &app,
        &ivy,
        "directory.expand",
        json!({ "kind": "agent", "id": "ana-shah-bot" }),
    )
    .await;
    let v = ok(&r);
    assert_eq!(
        v["owner"],
        json!({ "kind": "member", "id": "ana-shah", "name": "Ana Shah" })
    );

    let r = tool(
        &app,
        &ivy,
        "directory.expand",
        json!({ "kind": "team", "id": "eng" }),
    )
    .await;
    let v = ok(&r);
    let mut members = ids(&v["members"]);
    members.sort();
    assert_eq!(members, ["ana-shah", "bo", "ivy"]);
    assert_eq!(ids(&v["agents"]), ["eng-bot"]);
}

#[tokio::test]
#[ignore]
async fn directory_tools_are_listed_by_default() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = mcp(s.clone());
    let ivy = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());
    let out = rpc(
        &app,
        &ivy,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
    )
    .await;
    let names: Vec<&str> = out["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"directory.resolve"), "{names:?}");
    assert!(names.contains(&"directory.expand"), "{names:?}");
    // Retired for directory.resolve (ORY-120): a plain name search records no pick to confirm.
    assert!(!names.contains(&"members.find"), "{names:?}");
}

#[tokio::test]
#[ignore]
async fn web_search_and_resolve_rank_for_the_signed_in_member() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = api_support::app(s.clone());

    let (st, v) = web(
        &app,
        "GET",
        "/v1/directory/resolve?mention=Ana",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        (&v["status"], &v["pick"]["id"]),
        (&json!("resolved"), &json!("ana-shah")),
        "{v}"
    );
    // The web records no pick: it has no conversation.
    let pool = admin_pool().await;
    let picks: i64 =
        sqlx::query_scalar("select count(*) from directory_picks where tenant_id = $1")
            .bind(t.as_str())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(picks, 0);

    let (st, v) = web(
        &app,
        "GET",
        "/v1/directory/search?q=ana",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    // Ivy's team first.
    let found = ids(&v["items"]);
    assert_eq!(&found[..2], ["ana-shah", "ana-rao"], "{v}");
    assert!(!v.to_string().contains("example.com"), "{v}");

    let (st, v) = web(
        &app,
        "GET",
        "/v1/directory/search?q=eng&kind=team",
        Some((&t, "sam")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(ids(&v["items"]), ["eng"]);

    let (st, _) = web(&app, "GET", "/v1/directory/search?q=ana", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = web(
        &app,
        "GET",
        "/v1/directory/search?q=",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    let (st, _) = web(
        &app,
        "GET",
        "/v1/directory/resolve?mention=Ana&kind=space",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
}

/// ORY-180: an agent nobody named shows as "Atlas", so search finds it by that name; a named
/// agent keeps its own name.
#[tokio::test]
#[ignore]
async fn an_unnamed_agent_is_found_as_atlas() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = api_support::app(s.clone());
    personal_agent(&s, &t, "bo-bot", "bo").await;
    sqlx::query("update agents set name = 'Scout' where tenant_id = $1 and id = 'bo-bot'")
        .bind(t.as_str())
        .execute(&admin_pool().await)
        .await
        .unwrap();

    let (st, v) = web(
        &app,
        "GET",
        "/v1/directory/search?q=atlas&kind=agent",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    // Both are in Ivy's team, so they tie on tier; ranking order isn't what this checks.
    let mut found = ids(&v["items"]);
    found.sort();
    assert_eq!(found, ["ana-shah-bot", "ivy-bot"], "{v}");
    assert!(
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|n| n["name"] == "Atlas"),
        "{v}"
    );

    let (_, v) = web(
        &app,
        "GET",
        "/v1/directory/search?q=personal",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(ids(&v["items"]), Vec::<String>::new(), "{v}");
    let (_, v) = web(
        &app,
        "GET",
        "/v1/directory/search?q=scout",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(ids(&v["items"]), ["bo-bot"], "{v}");
}

/// ORY-241: an agent node carries the character someone picked for it; none until picked.
#[tokio::test]
#[ignore]
async fn an_agent_node_carries_its_avatar() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = api_support::app(s.clone());
    personal_agent(&s, &t, "bo-bot", "bo").await;
    sqlx::query(
        "update agents set name = 'Scout', avatar = 'stargazer-penguin' \
         where tenant_id = $1 and id = 'bo-bot'",
    )
    .bind(t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let (st, v) = web(
        &app,
        "GET",
        "/v1/directory/search?q=scout",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["items"][0]["avatar"], json!("stargazer-penguin"), "{v}");
    let (_, v) = web(
        &app,
        "GET",
        "/v1/directory/search?q=atlas&kind=agent",
        Some((&t, "ivy")),
        None,
    )
    .await;
    assert!(
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|n| n.get("avatar").is_none()),
        "{v}"
    );
}

/// A conversation `member` spoke in, in `space` if given.
async fn spoke(t: &TenantId, conversation: Uuid, space: Option<&str>, member: &str) {
    let pool = admin_pool().await;
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, space) \
         values ($1, $2, $3, 'ivy-bot', $4, 't', 'idle', $5) on conflict do nothing",
    )
    .bind(t.as_str())
    .bind(conversation)
    .bind(member)
    .bind(conversation.to_string())
    .bind(space)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "insert into conversation_turns (tenant_id, conversation, turn_id, principal_kind, member) \
         values ($1, $2, $3, 'member', $4)",
    )
    .bind(t.as_str())
    .bind(conversation)
    .bind(Uuid::new_v4().to_string())
    .bind(member)
    .execute(&pool)
    .await
    .unwrap();
}

#[tokio::test]
#[ignore]
async fn same_thread_space_and_recent_work_break_a_tie_inside_a_team() {
    let s = app_store().await;
    let t = org(&s).await;
    add_member(&s, &t, "ana-li", "Ana Li", false).await;
    api_support::exec(
        &s,
        &t,
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'eng', $2)",
        &["ana-li"],
    )
    .await;
    let app = mcp(s.clone());
    let ana = json!({ "mention": "Ana" });

    // Ana Li is in this thread.
    let thread = Uuid::new_v4();
    spoke(&t, thread, None, "ana-li").await;
    let r = resolve(&app, &turn(&t, "ivy", "ivy-bot", thread), ana.clone()).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("ana-li"), &json!("medium")),
        "{r}"
    );

    // Ana Shah spoke in this channel lately; Ivy's new thread there means her. (Same space is
    // 20, under the margin, so it needs a second signal: one ask between them this week.)
    spoke(&t, Uuid::new_v4(), Some("sp-1"), "ana-shah").await;
    let pool = admin_pool().await;
    let request = Uuid::new_v4();
    sqlx::query(
        "insert into pending_items (tenant_id, id, kind, agent, requested_by, state, expires_at) \
         values ($1, $2, 'member_request', 'ivy-bot', 'ivy', 'answered', now() + interval '1 day')",
    )
    .bind(t.as_str())
    .bind(request)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "insert into member_requests (tenant_id, id, target, question, question_hash, hop) \
         values ($1, $2, 'ana-shah', 'q', '\\x00', 0)",
    )
    .bind(t.as_str())
    .bind(request)
    .execute(&pool)
    .await
    .unwrap();
    let r = resolve(
        &app,
        &turn_in(&t, "ivy", "ivy-bot", Uuid::new_v4(), Some("sp-1")),
        ana.clone(),
    )
    .await;
    assert_eq!(r["pick"]["id"], "ana-shah", "{r}");
    // Without the space, one ask alone is not enough to decide.
    let r = resolve(
        &app,
        &turn(&t, "ivy", "ivy-bot", Uuid::new_v4()),
        ana.clone(),
    )
    .await;
    assert_eq!(r["status"], "ambiguous", "{r}");

    // Bo has worked with neither; three approvals Ana Li gave him this week decide it for him.
    personal_agent(&s, &t, "bo-bot", "bo").await;
    for _ in 0..3 {
        sqlx::query(
            "insert into approvals (tenant_id, id, agent, tool, args, args_hash, requested_by, approved_by, \
             expires_at, approved_at, used_at) values ($1, $2, 'ivy-bot', 'web.submit_form', '{}', '\\x00', \
             'bo', 'ana-li', now(), now(), now())",
        )
        .bind(t.as_str())
        .bind(Uuid::new_v4())
        .execute(&pool)
        .await
        .unwrap();
    }
    let r = resolve(&app, &turn(&t, "bo", "bo-bot", Uuid::new_v4()), ana).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("ana-li"), &json!("medium")),
        "{r}"
    );
}

#[tokio::test]
#[ignore]
async fn a_lone_prefix_match_is_a_guess_and_an_action_on_it_confirms() {
    let s = app_store().await;
    let t = tenant();
    add_member(&s, &t, "ivy", "Ivy Ito", false).await;
    add_member(&s, &t, "asta", "Anastasia Roy", false).await;
    personal_agent(&s, &t, "ivy-bot", "ivy").await;
    let app = mcp(s.clone());
    let ivy = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());

    // "Ana" is not her name, only the start of it: a guess, not exact.
    let r = resolve(&app, &ivy, json!({ "mention": "Ana" })).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("asta"), &json!("medium")),
        "{r}"
    );
    let r = tool(
        &app,
        &ivy,
        "ask_member",
        json!({ "member": "asta", "question": "Is the deck ready?" }),
    )
    .await;
    assert_eq!(ok(&r)["status"], "confirm_recipient", "{r}");
    assert_eq!(ok(&r)["recipient"]["id"], "asta");

    // Her whole first name is exact.
    let r = resolve(&app, &ivy, json!({ "mention": "Anastasia" })).await;
    assert_eq!(r["confidence"], "exact", "{r}");
}

#[tokio::test]
#[ignore]
async fn a_learned_prefix_pick_beats_an_exact_match() {
    let s = app_store().await;
    let t = org(&s).await;
    add_member(&s, &t, "asta", "Anastasia Roy", false).await;
    let app = mcp(s.clone());
    let ivy = turn(&t, "ivy", "ivy-bot", Uuid::new_v4());

    // Whole-word Anas win over the prefix match until Ivy says she means Anastasia.
    let r = resolve(&app, &ivy, json!({ "mention": "Ana" })).await;
    assert_eq!(r["pick"]["id"], "ana-shah", "{r}");
    let r = resolve(&app, &ivy, json!({ "mention": "Ana", "choose": "asta" })).await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("asta"), &json!("high")),
        "{r}"
    );
    let r = resolve(
        &app,
        &turn(&t, "ivy", "ivy-bot", Uuid::new_v4()),
        json!({ "mention": "Ana" }),
    )
    .await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("asta"), &json!("high")),
        "{r}"
    );
}

#[tokio::test]
#[ignore]
async fn two_concurrent_chooses_leave_one_confirmed_pick() {
    use mandate::directory::{self, Asker, Chosen, Mention};
    let s = app_store().await;
    let t = org(&s).await;
    let ivy = Asker {
        member: MemberId::parse("ivy").unwrap(),
        agent: Some(AgentId::parse("ivy-bot").unwrap()),
        conversation: Some(Uuid::new_v4()),
        space: None,
    };
    let ana = Mention::parse("Ana").unwrap();

    // Ivy answers "Ana Shah" while a retry answers "Ana Rao", each in its own transaction.
    let mut first = s.begin(&t).await.unwrap();
    let chosen = directory::choose(&mut first, &ivy, &ana, None, "ana-shah")
        .await
        .unwrap();
    assert!(matches!(chosen, Chosen::Resolved(_)), "{chosen:?}");
    let (pid_tx, pid_rx) = tokio::sync::oneshot::channel();
    let second = tokio::spawn({
        let (s, t, ivy, ana, rao) = (s.clone(), t.clone(), ivy.clone(), ana.clone(), "ana-rao");
        async move {
            let mut tx = s.begin(&t).await.unwrap();
            let pid: i32 = sqlx::query_scalar("select pg_backend_pid()")
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            pid_tx.send(pid).unwrap();
            let chosen = directory::choose(&mut tx, &ivy, &ana, None, rao)
                .await
                .unwrap();
            assert!(matches!(chosen, Chosen::Resolved(_)), "{chosen:?}");
            tx.commit().await.unwrap();
        }
    });
    // Commit the first only once the second is held on it, or has finished without waiting.
    let pid = pid_rx.await.unwrap();
    let admin = admin_pool().await;
    loop {
        let held: Option<bool> = sqlx::query_scalar(
            "select wait_event_type = 'Lock' from pg_stat_activity where pid = $1",
        )
        .bind(pid)
        .fetch_optional(&admin)
        .await
        .unwrap()
        .flatten();
        if held == Some(true) || second.is_finished() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    first.commit().await.unwrap();
    second.await.unwrap();

    // One pick for the mention: the later answer.
    let picks: Vec<String> = sqlx::query_scalar(
        "select dst_id from directory_edges where tenant_id = $1 and kind = 'confirmed' order by dst_id",
    )
    .bind(t.as_str())
    .fetch_all(&admin)
    .await
    .unwrap();
    assert_eq!(picks, ["ana-rao"]);
    let r = resolve(
        &mcp(s.clone()),
        &turn(&t, "ivy", "ivy-bot", Uuid::new_v4()),
        json!({ "mention": "Ana" }),
    )
    .await;
    assert_eq!(
        (&r["pick"]["id"], &r["confidence"]),
        (&json!("ana-rao"), &json!("high")),
        "{r}"
    );
}
