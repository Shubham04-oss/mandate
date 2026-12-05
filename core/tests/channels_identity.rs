//! Installations, linked identities, settings and channel-cleanup (docs/channels.md 6.2, 10, 15;
//! docs/settings.md). Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod channels_support;
mod common;
use api_support::{add_member, sign_in, team_agent, tenant};
use axum::body::Body;
use channels_support::*;
use common::app_store;
use http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use mandate::api;
use mandate::channels::credentials::{Cleanup, MemoryStore};
use mandate::channels::identity::{self, SlackApp};
use mandate::channels::slack::SlackRevoke;
use mandate::channels::{ChannelKind, CredentialKey, ExternalId, ExternalUser, Secret};
use mandate::events::{Actor, Envelope, EventType, Handler, Source};
use mandate::ids::{MemberId, TenantId};
use mandate::store::Store;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

struct Env {
    s: Store,
    t: TenantId,
    slack: Arc<FakeSlack>,
    creds: Arc<MemoryStore>,
    router: axum::Router,
}

/// Ann (an admin) and Bob in one org, with the web API, settings and channel routes mounted.
async fn env_in(t: TenantId) -> Env {
    let s = app_store().await;
    add_member(&s, &t, "ann", "Ann", true).await;
    add_member(&s, &t, "bob", "Bob", false).await;
    let slack = Arc::new(FakeSlack::default());
    let creds = Arc::new(MemoryStore::default());
    let state = api_support::state(s.clone());
    let app = Arc::new(SlackApp {
        client_id: "cid".into(),
        client_secret: Secret::new("csecret".into()),
        slack: slack.clone(),
        creds: creds.clone(),
        api_origin: "https://api.example".into(),
    });
    let router = api::router(state.clone())
        .merge(api::with_routes(mandate::settings::routes(), state.clone()))
        .merge(api::with_routes(identity::web_routes(app), state));
    Env {
        s,
        t,
        slack,
        creds,
        router,
    }
}

async fn env() -> Env {
    env_in(tenant()).await
}

/// One request as `who`; status, `Location` and JSON body.
async fn call(
    e: &Env,
    method: &str,
    uri: &str,
    who: &str,
    body: Option<Value>,
) -> (StatusCode, String, Value) {
    let token = sign_in(&e.s, &e.t, who).await;
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header("x-mandate", "1")
        .header(header::ORIGIN, api_support::WEB)
        .header(header::COOKIE, format!("mandate_session={token}"));
    let req = match body {
        Some(b) => req
            .header("content-type", "application/json")
            .body(Body::from(b.to_string())),
        None => req.body(Body::empty()),
    }
    .unwrap();
    let res = e.router.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let location = res
        .headers()
        .get(header::LOCATION)
        .map(|v| v.to_str().unwrap().to_owned())
        .unwrap_or_default();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        location,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn state_of(url: &str) -> String {
    Url::parse(url)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "state")
        .unwrap()
        .1
        .into_owned()
}

fn events_of(all: &[(String, Value)], kind: &str) -> Vec<Value> {
    all.iter()
        .filter(|(k, _)| k == kind)
        .map(|(_, d)| d.clone())
        .collect()
}

/// Installs Slack for the org as Ann, through the OAuth routes; the workspace id.
async fn install_slack(e: &Env) -> String {
    let team = team();
    let (status, _, v) = call(e, "POST", "/v1/channels/slack/install", "ann", None).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let url = v["url"].as_str().unwrap();
    assert!(url.starts_with("https://slack.com/oauth/v2/authorize?"));
    e.slack.answer(
        "oauth.v2.access",
        json!({ "ok": true, "access_token": REAL_TOKEN, "team": { "id": team } }),
    );
    let cb = format!(
        "/v1/channels/slack/install/callback?code=abc&state={}",
        state_of(url)
    );
    let (status, location, _) = call(e, "GET", &cb, "ann", None).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(
        location,
        "http://localhost:3000/settings/channels?installed=slack"
    );
    team
}

#[tokio::test]
#[ignore]
async fn an_admin_installs_slack_once_and_its_token_is_stored_not_shown() {
    let e = env().await;
    let team = install_slack(&e).await;
    let (status, _, v) = call(&e, "GET", "/v1/channels", "bob", None).await;
    assert_eq!(status, StatusCode::OK);
    let slack = &v["channels"][0];
    assert_eq!(
        (slack["kind"].as_str(), slack["enabled"].as_bool()),
        (Some("slack"), Some(true))
    );
    assert!(!v.to_string().contains(REAL_TOKEN));
    let inst: Uuid = slack["installation"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(e.creds.contains(&CredentialKey {
        tenant: e.t.clone(),
        installation: inst
    }));
    let exchange = e
        .slack
        .calls()
        .into_iter()
        .find(|c| c.method == "oauth.v2.access")
        .unwrap();
    assert_eq!(
        exchange.fields["redirect_uri"],
        "https://api.example/v1/channels/slack/install/callback"
    );
    let installed = events_of(&outbox(&e.s, &e.t).await, "channel.installed.v1");
    assert_eq!(
        installed,
        vec![json!({ "installation": inst, "kind": "slack", "by": "ann" })]
    );
    // Again: already on. A member cannot start it at all.
    assert_eq!(
        call(&e, "POST", "/v1/channels/slack/install", "ann", None)
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(&e, "POST", "/v1/channels/slack/install", "bob", None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    // Another org cannot install the same workspace.
    let other = env().await;
    let (_, _, v) = call(&other, "POST", "/v1/channels/slack/install", "ann", None).await;
    other.slack.answer(
        "oauth.v2.access",
        json!({ "ok": true, "access_token": "xoxb-2", "team": { "id": team } }),
    );
    let cb = format!(
        "/v1/channels/slack/install/callback?code=x&state={}",
        state_of(v["url"].as_str().unwrap())
    );
    let (_, location, _) = call(&other, "GET", &cb, "ann", None).await;
    assert!(location.ends_with("?error=taken"), "{location}");
    // Slack may answer the live installation's own token: it is kept.
    assert!(revoked(&other).is_empty());
}

/// Starts a Slack install as Ann; its OAuth state.
async fn install_started(e: &Env) -> String {
    let (status, _, v) = call(e, "POST", "/v1/channels/slack/install", "ann", None).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    state_of(v["url"].as_str().unwrap())
}

/// Finishes the install started with `state`, Slack answering `team` and `token`; where it lands.
async fn finish_install(e: &Env, state: &str, team: &str, token: &str) -> String {
    e.slack.answer(
        "oauth.v2.access",
        json!({ "ok": true, "access_token": token, "team": { "id": team } }),
    );
    let cb = format!("/v1/channels/slack/install/callback?code=abc&state={state}");
    call(e, "GET", &cb, "ann", None).await.1
}

fn revoked(e: &Env) -> Vec<String> {
    e.slack
        .calls()
        .into_iter()
        .filter(|c| c.method == "auth.revoke")
        .map(|c| c.token)
        .collect()
}

#[tokio::test]
#[ignore]
async fn a_second_workspace_is_refused_and_its_token_revoked_but_a_routed_ones_is_kept() {
    let e = env().await;
    // Three installs started before any finished.
    let first = install_started(&e).await;
    let second = install_started(&e).await;
    let again = install_started(&e).await;
    let own = team();
    let location = finish_install(&e, &first, &own, REAL_TOKEN).await;
    assert!(location.ends_with("?installed=slack"), "{location}");
    // Another workspace for an org that has one: installed in Slack but routed nowhere.
    let location = finish_install(&e, &second, &team(), "xoxb-second").await;
    assert!(location.ends_with("?error=taken"), "{location}");
    assert_eq!(revoked(&e), vec!["xoxb-second".to_owned()]);
    // The org's own workspace again: its live token is kept.
    let location = finish_install(&e, &again, &own, REAL_TOKEN).await;
    assert!(location.ends_with("?error=taken"), "{location}");
    assert_eq!(revoked(&e), vec!["xoxb-second".to_owned()]);
}

#[tokio::test]
#[ignore]
async fn an_oauth_state_is_single_use_and_bound_to_its_member_and_flow() {
    let e = env().await;
    let (_, _, v) = call(&e, "POST", "/v1/channels/slack/install", "ann", None).await;
    let state = state_of(v["url"].as_str().unwrap());
    e.slack.answer(
        "oauth.v2.access",
        json!({ "ok": true, "access_token": "xoxb-1", "team": { "id": team() } }),
    );
    // The link callback refuses an install state.
    let (_, location, _) = call(
        &e,
        "GET",
        &format!("/v1/channels/slack/link/callback?code=c&state={state}"),
        "ann",
        None,
    )
    .await;
    assert!(location.ends_with("?error=state"), "{location}");
    // Its own flow spends it once; a second use is refused.
    let cb = format!("/v1/channels/slack/install/callback?code=c&state={state}");
    let (_, location, _) = call(&e, "GET", &cb, "ann", None).await;
    assert!(location.ends_with("?installed=slack"), "{location}");
    let (_, location, _) = call(&e, "GET", &cb, "ann", None).await;
    assert!(location.ends_with("?error=state"), "{location}");
    let forged =
        "/v1/channels/slack/install/callback?code=c&state=00000000000000000000000000000000.nope";
    let (_, location, _) = call(&e, "GET", forged, "ann", None).await;
    assert!(location.ends_with("?error=state"), "{location}");
}

#[tokio::test]
#[ignore]
async fn a_member_links_only_an_account_in_the_orgs_own_workspace() {
    let e = env().await;
    assert_eq!(
        call(&e, "POST", "/v1/channels/slack/link", "bob", None)
            .await
            .0,
        StatusCode::CONFLICT
    );
    let team = install_slack(&e).await;
    e.slack.answer(
        "openid.connect.token",
        json!({ "ok": true, "access_token": "xoxp-user" }),
    );
    e.slack.answer(
        "openid.connect.userInfo",
        json!({ "ok": true, "https://slack.com/team_id": "TSOMEONEELSE", "https://slack.com/user_id": "UBOB" }),
    );
    let state = start_link(&e, "bob", &team).await;
    let cb = format!("/v1/channels/slack/link/callback?code=c&state={state}");
    let (_, location, _) = call(&e, "GET", &cb, "bob", None).await;
    assert!(location.ends_with("?error=team"), "{location}");
    e.slack.answer(
        "openid.connect.userInfo",
        json!({ "ok": true, "https://slack.com/team_id": team, "https://slack.com/user_id": "UBOB" }),
    );
    let state = start_link(&e, "bob", &team).await;
    let cb = format!("/v1/channels/slack/link/callback?code=c&state={state}");
    let (_, location, _) = call(&e, "GET", &cb, "bob", None).await;
    assert!(location.ends_with("?linked=slack"), "{location}");
    let linked = events_of(&outbox(&e.s, &e.t).await, "channel_identity.linked.v1");
    assert_eq!(linked, vec![json!({ "member": "bob", "kind": "slack" })]);
    // The same account for Ann: taken.
    let state = start_link(&e, "ann", &team).await;
    let cb = format!("/v1/channels/slack/link/callback?code=c&state={state}");
    let (_, location, _) = call(&e, "GET", &cb, "ann", None).await;
    assert!(location.ends_with("?error=taken"), "{location}");
    // Bob unlinks.
    assert_eq!(
        call(&e, "DELETE", "/v1/channels/identities/slack", "bob", None)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(&e, "DELETE", "/v1/channels/identities/slack", "bob", None)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    let unlinked = events_of(&outbox(&e.s, &e.t).await, "channel_identity.unlinked.v1");
    assert_eq!(
        unlinked[0]["actor"],
        json!({ "kind": "member", "id": "bob" })
    );
}

/// Starts Sign in with Slack as `who`; the state, after checking the URL names the workspace.
async fn start_link(e: &Env, who: &str, team: &str) -> String {
    let (status, _, v) = call(e, "POST", "/v1/channels/slack/link", who, None).await;
    assert_eq!(status, StatusCode::OK);
    let url = v["url"].as_str().unwrap();
    assert!(url.starts_with("https://slack.com/openid/connect/authorize?"));
    assert!(url.contains(&format!("team={team}")), "{url}");
    state_of(url)
}

fn slack_user(id: &str) -> ExternalUser {
    ExternalUser {
        kind: ChannelKind::Slack,
        id: ExternalId::parse(id).unwrap(),
    }
}

#[tokio::test]
#[ignore]
async fn one_provider_account_links_to_one_member_across_all_tenants() {
    let e = env().await;
    let account = format!("{}:U1", team());
    link(&e.s, &e.t, "ann", &account).await;
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let bob = MemberId::parse("bob").unwrap();
    assert!(
        !identity::link(&mut tx, &bob, &slack_user(&account), "oauth")
            .await
            .unwrap()
    );
    tx.rollback().await.unwrap();
    let other = env().await;
    let mut tx = other.s.begin(&other.t).await.unwrap();
    assert!(
        !identity::link(&mut tx, &bob, &slack_user(&account), "oauth")
            .await
            .unwrap()
    );
}

#[tokio::test]
#[ignore]
async fn a_removed_member_is_unlinked_in_the_removals_transaction() {
    let e = env().await;
    let account = format!("{}:U1", team());
    link(&e.s, &e.t, "bob", &account).await;
    let bob = MemberId::parse("bob").unwrap();
    // The one removal path: directory sync, a WorkOS membership gone without directory sync, or
    // the session re-check (core/src/identity.rs, `remove_member`).
    let mut tx = e.s.begin(&e.t).await.unwrap();
    mandate::identity::remove_member(&mut tx, &bob, Actor::System)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let mut tx = e.s.begin(&e.t).await.unwrap();
    assert_eq!(
        identity::member_for(&mut tx, &slack_user(&account))
            .await
            .unwrap(),
        None
    );
    let routes: i64 =
        sqlx::query_scalar("select count(*) from channel_identity_routes where external_id = $1")
            .bind(&account)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(routes, 0);
    let unlinked = events_of(&outbox(&e.s, &e.t).await, "channel_identity.unlinked.v1");
    assert_eq!(
        unlinked,
        vec![json!({ "member": "bob", "kind": "slack", "actor": { "kind": "system" } })]
    );
}

#[tokio::test]
#[ignore]
async fn an_admin_removes_an_installation_and_sets_its_team_bot() {
    let e = env().await;
    install_slack(&e).await;
    let (_, _, v) = call(&e, "GET", "/v1/channels", "ann", None).await;
    let inst = v["channels"][0]["installation"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let agent = format!("/v1/channels/installations/{inst}/agent");
    assert_eq!(
        call(&e, "PUT", &agent, "ann", Some(json!({ "agent": "nope" })))
            .await
            .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    team_agent(&e.s, &e.t, "eng-bot", "eng", &["ann"]).await;
    assert_eq!(
        call(
            &e,
            "PUT",
            &agent,
            "bob",
            Some(json!({ "agent": "eng-bot" }))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(
            &e,
            "PUT",
            &agent,
            "ann",
            Some(json!({ "agent": "eng-bot" }))
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let path = format!("/v1/channels/installations/{inst}");
    assert_eq!(
        call(&e, "DELETE", &path, "bob", None).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(&e, "DELETE", &path, "ann", None).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(&e, "DELETE", &path, "ann", None).await.0,
        StatusCode::NOT_FOUND
    );
    let all = outbox(&e.s, &e.t).await;
    assert_eq!(events_of(&all, "channel.updated.v1").len(), 1);
    let removed = events_of(&all, "channel.removed.v1");
    assert_eq!(
        removed[0]["actor"],
        json!({ "kind": "member", "id": "ann" })
    );
    // WhatsApp and SMS are turned on without OAuth; Slack is not.
    assert_eq!(
        call(&e, "POST", "/v1/channels/sms/enable", "ann", None)
            .await
            .0,
        StatusCode::CREATED
    );
    assert_eq!(
        call(&e, "POST", "/v1/channels/sms/enable", "ann", None)
            .await
            .0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        call(&e, "POST", "/v1/channels/slack/enable", "ann", None)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
#[ignore]
async fn channel_cleanup_revokes_and_deletes_the_token_once() {
    let e = env().await;
    install_slack(&e).await;
    let (_, _, v) = call(&e, "GET", "/v1/channels", "ann", None).await;
    let inst: Uuid = v["channels"][0]["installation"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(
        call(
            &e,
            "DELETE",
            &format!("/v1/channels/installations/{inst}"),
            "ann",
            None
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    let data = events_of(&outbox(&e.s, &e.t).await, "channel.removed.v1").remove(0);
    let env = Envelope {
        id: Uuid::new_v4(),
        source: Source::core(),
        r#type: EventType::parse("channel.removed.v1").unwrap(),
        tenant: e.t.clone(),
        occurred_at: OffsetDateTime::now_utc(),
        data,
        traceparent: None,
    };
    let cleanup = Cleanup {
        creds: e.creds.clone(),
        revokers: vec![Arc::new(SlackRevoke(e.slack.clone()))],
    };
    for _ in 0..2 {
        let mut tx = e.s.begin(&e.t).await.unwrap();
        cleanup.handle(&mut tx, &env).await.unwrap();
        tx.commit().await.unwrap();
    }
    let revokes: Vec<_> = e
        .slack
        .calls()
        .into_iter()
        .filter(|c| c.method == "auth.revoke")
        .collect();
    assert_eq!(revokes.len(), 1);
    assert_eq!(revokes[0].token, REAL_TOKEN);
    assert!(!e.creds.contains(&CredentialKey {
        tenant: e.t.clone(),
        installation: inst
    }));
}

#[tokio::test]
#[ignore]
async fn settings_refuse_unknown_names_and_values_and_members_changing_org_settings() {
    let e = env().await;
    let put = |name: &str| format!("/v1/settings/org/{name}");
    for (name, value, want) in [
        (
            "threads.multiplayer",
            json!("starter_only"),
            StatusCode::FORBIDDEN,
        ),
        (
            "threads.unknown",
            json!("join"),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "channels.enabled",
            json!(true),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
    ] {
        let who = if want == StatusCode::FORBIDDEN {
            "bob"
        } else {
            "ann"
        };
        assert_eq!(
            call(&e, "PUT", &put(name), who, Some(json!({ "value": value })))
                .await
                .0,
            want,
            "{name}"
        );
    }
    assert_eq!(
        call(
            &e,
            "PUT",
            &put("threads.multiplayer"),
            "ann",
            Some(json!({ "value": "everyone" }))
        )
        .await
        .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        call(
            &e,
            "PUT",
            &put("threads.multiplayer"),
            "ann",
            Some(json!({ "value": "starter_only" }))
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(
            &e,
            "PUT",
            &put("channels.streaming"),
            "ann",
            Some(json!({ "id": "slack", "value": "off" }))
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    // A member changes only their own member settings.
    let mine = "/v1/settings/member/approvals.channels";
    assert_eq!(
        call(
            &e,
            "PUT",
            mine,
            "bob",
            Some(json!({ "value": ["slack", "email"] }))
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(
            &e,
            "PUT",
            mine,
            "bob",
            Some(json!({ "id": "ann", "value": ["email"] }))
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let (status, _, v) = call(&e, "GET", "/v1/settings?scope=org", "bob", None).await;
    assert_eq!(status, StatusCode::OK);
    let items = v["settings"].as_array().unwrap();
    let multiplayer = items
        .iter()
        .find(|i| i["name"] == "threads.multiplayer")
        .unwrap();
    assert_eq!(
        (
            multiplayer["value"].as_str(),
            multiplayer["source"].as_str()
        ),
        (Some("starter_only"), Some("org"))
    );
    let streaming: Vec<_> = items
        .iter()
        .filter(|i| i["name"] == "channels.streaming")
        .collect();
    assert_eq!(streaming.len(), 3);
    assert_eq!(streaming[0]["value"], "off");
    assert_eq!(streaming[1]["source"], "default");
    let changed = events_of(&outbox(&e.s, &e.t).await, "setting.changed.v1");
    assert_eq!(
        changed,
        vec![
            json!({ "by": "ann", "setting": "thread_multiplayer" }),
            json!({ "by": "ann", "setting": "channel_streaming", "kind": "slack" }),
            json!({ "by": "bob", "setting": "approval_channels" }),
        ]
    );
    // Reset falls back to the default.
    assert_eq!(
        call(&e, "DELETE", &put("threads.multiplayer"), "ann", None)
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let m = mandate::settings::multiplayer(&mut tx, None).await.unwrap();
    assert_eq!(m, mandate::settings::Multiplayer::Join);
}

#[tokio::test]
#[ignore]
async fn agent_settings_are_admins_only_and_the_run_mode_is_a_ceiling() {
    use mandate::policy::RunMode;
    let e = env().await;
    team_agent(&e.s, &e.t, "tbot", "ops", &["ann", "bob"]).await;
    let mode = "/v1/settings/agent/schedules.run_mode";
    let org = "/v1/settings/org/schedules.run_mode";
    let put = |id: &str, v: &str| Some(json!({ "id": id, "value": v }));
    let ceiling = || async {
        let mut tx = e.s.begin(&e.t).await.unwrap();
        let agent = mandate::ids::AgentId::parse("tbot").unwrap();
        mandate::settings::run_mode_ceiling(&mut tx, &agent)
            .await
            .unwrap()
    };
    // Only an admin, and only for an agent of this org.
    assert_eq!(
        call(&e, "PUT", mode, "bob", put("tbot", "read_only"))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(&e, "PUT", mode, "ann", put("nobot", "read_only"))
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&e, "PUT", mode, "ann", put("tbot", "everything"))
            .await
            .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(ceiling().await, RunMode::WritesAsk);
    // An agent value never widens the org's (or the default)...
    let ok = StatusCode::NO_CONTENT;
    assert_eq!(
        call(&e, "PUT", mode, "ann", put("tbot", "read_write"))
            .await
            .0,
        ok
    );
    assert_eq!(ceiling().await, RunMode::WritesAsk);
    let wide = Some(json!({ "value": "read_write" }));
    assert_eq!(call(&e, "PUT", org, "ann", wide).await.0, ok);
    assert_eq!(ceiling().await, RunMode::ReadWrite);
    // ...and narrows it.
    assert_eq!(
        call(&e, "PUT", mode, "ann", put("tbot", "read_only"))
            .await
            .0,
        ok
    );
    assert_eq!(ceiling().await, RunMode::ReadOnly);
    let (status, _, v) = call(&e, "GET", "/v1/settings?scope=agent&id=tbot", "bob", None).await;
    assert_eq!(status, StatusCode::OK);
    let items = v["settings"].as_array().unwrap();
    let names: Vec<_> = items.iter().map(|i| i["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["schedules.creation", "schedules.run_mode"]);
    assert_eq!(
        (items[1]["value"].as_str(), items[1]["source"].as_str()),
        (Some("read_only"), Some("agent"))
    );
    assert_eq!(items[0]["value"], "ask");
    let changed = events_of(&outbox(&e.s, &e.t).await, "setting.changed.v1");
    assert_eq!(
        changed[0],
        json!({ "by": "ann", "setting": "schedule_run_mode", "agent": "tbot" })
    );
    assert_eq!(changed.len(), 3);
    // The on/off agent-tools settings are on until an admin turns them off.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let at = mandate::settings::At::default();
    let search = mandate::settings::switch(&mut tx, mandate::settings::Name::ToolsWebSearch, &at)
        .await
        .unwrap();
    assert_eq!(search, mandate::settings::Switch::On);
}

#[tokio::test]
#[ignore]
async fn a_space_setting_overrides_the_orgs_for_that_space_only() {
    let e = env().await;
    let inst = install(&e.s, &e.t, &team(), None).await;
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query(
        "insert into channel_spaces (tenant_id, id, installation, external_id, kind) values ($1, 'sp-a', $2, 'C1', 'shared')",
    )
    .bind(e.t.as_str())
    .bind(inst)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let path = "/v1/settings/space/spaces.guest_tool_calls";
    assert_eq!(
        call(
            &e,
            "PUT",
            path,
            "ann",
            Some(json!({ "id": "sp-a", "value": "refuse" }))
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        call(
            &e,
            "PUT",
            path,
            "ann",
            Some(json!({ "id": "sp-zz", "value": "refuse" }))
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let space = mandate::ids::SpaceId::parse("sp-a").unwrap();
    let other = mandate::ids::SpaceId::parse("sp-b").unwrap();
    use mandate::settings::{GuestToolCalls, guest_tool_calls};
    assert_eq!(
        guest_tool_calls(&mut tx, Some(&space)).await.unwrap(),
        GuestToolCalls::Refuse
    );
    assert_eq!(
        guest_tool_calls(&mut tx, Some(&other)).await.unwrap(),
        GuestToolCalls::Ask
    );
    assert_eq!(
        guest_tool_calls(&mut tx, None).await.unwrap(),
        GuestToolCalls::Ask
    );
    tx.commit().await.unwrap();
    let changed = events_of(&outbox(&e.s, &e.t).await, "setting.changed.v1");
    assert_eq!(
        changed,
        vec![json!({ "by": "ann", "setting": "guest_tool_calls", "space": "sp-a" })]
    );
}

#[tokio::test]
#[ignore]
async fn each_change_commits_with_its_event_or_not_at_all() {
    install_poison().await;
    let e = env_in(poisoned_tenant()).await;
    let inst = install(&e.s, &e.t, &team(), None).await;
    // Removing an installation.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    assert!(
        identity::remove_installation(&mut tx, inst, Actor::System)
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let live = identity::live_installation(&mut tx, &e.t, inst)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(
        live.is_some(),
        "still on: the removal rolled back with its event"
    );
    // Linking.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let bob = MemberId::parse("bob").unwrap();
    assert!(
        identity::link(
            &mut tx,
            &bob,
            &slack_user(&format!("{}:U1", team())),
            "oauth"
        )
        .await
        .is_err()
    );
    tx.rollback().await.unwrap();
    // A setting.
    let path = "/v1/settings/org/threads.multiplayer";
    let (status, _, _) = call(
        &e,
        "PUT",
        path,
        "ann",
        Some(json!({ "value": "starter_only" })),
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let rows: i64 = sqlx::query_scalar("select count(*) from settings")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let identities: i64 = sqlx::query_scalar("select count(*) from channel_identities")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!((rows, identities), (0, 0));
}
