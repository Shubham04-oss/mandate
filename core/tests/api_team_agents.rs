//! A team's bots (ORY-193): org owners and admins and the team's admins create, rename, describe,
//! pause, resume and remove them; a paused or removed bot starts nothing. Live: need
//! DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod channels_support;
mod common;
use api_support::*;
use channels_support::{install_poison, poisoned_tenant};
use common::{admin_pool, app_store};
use http::StatusCode;
use mandate::ids::{AgentId, TenantId};
use mandate::schedules::fire::{Fired, Firing, apply};
use mandate::store::{self, Store};
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

const BOTS: &str = "/v1/org/teams/eng/agents";

/// Owner Olu and admin Ann; team `eng` (with `eng-bot`) has Bob, its admin, and Cy; Dee is in no
/// team. Bob's operator is `bob-op`.
async fn org_in(s: &Store, t: TenantId) -> TenantId {
    add_member(s, &t, "olu", "Olu Ade", true).await;
    exec(
        s,
        &t,
        "update members set role = 'owner' where tenant_id = $1 and id = 'olu'",
        &[],
    )
    .await;
    add_member(s, &t, "ann", "Ann Lee", true).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cy", "Cy Ng", false).await;
    add_member(s, &t, "dee", "Dee Ko", false).await;
    personal_agent(s, &t, "bob-op", "bob").await;
    team_agent(s, &t, "eng-bot", "eng", &["bob", "cy"]).await;
    exec(
        s,
        &t,
        "update team_members set role = 'admin' where tenant_id = $1 and team_id = 'eng' and member_id = 'bob'",
        &[],
    )
    .await;
    t
}

async fn org(s: &Store) -> TenantId {
    org_in(s, tenant()).await
}

fn bot(agent: &str) -> String {
    format!("{BOTS}/{agent}")
}

/// `(agent, member, tool, decision)` of the tenant's `agent.*` audit rows, in order.
async fn audited(t: &TenantId) -> Vec<(String, String, String, String)> {
    sqlx::query_as(
        "select agent, member, tool, decision from audit \
         where tenant_id = $1 and tool like 'agent.%' order by id",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap()
}

fn row(agent: &str, member: &str, tool: &str, decision: &str) -> (String, String, String, String) {
    (agent.into(), member.into(), tool.into(), decision.into())
}

/// The `agent.*` events in the outbox, in order.
async fn agent_events(s: &Store, t: &TenantId) -> Vec<(String, Value)> {
    outbox(s, t)
        .await
        .into_iter()
        .filter(|(k, _)| k.starts_with("agent."))
        .collect()
}

fn by(m: &str) -> Value {
    json!({ "kind": "member", "id": m })
}

/// `(disabled, disabled_reason, name, description)` as stored, read as the superuser.
async fn stored(
    t: &TenantId,
    agent: &str,
) -> (bool, Option<String>, Option<String>, Option<String>) {
    sqlx::query_as(
        "select disabled, disabled_reason, name, description from agents where tenant_id = $1 and id = $2",
    )
    .bind(t.as_str())
    .bind(agent)
    .fetch_one(&admin_pool().await)
    .await
    .unwrap()
}

async fn count(t: &TenantId, sql: &'static str, agent: &str) -> i64 {
    sqlx::query_scalar(sql)
        .bind(t.as_str())
        .bind(agent)
        .fetch_one(&admin_pool().await)
        .await
        .unwrap()
}

fn ids(v: &Value) -> Vec<String> {
    v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["id"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
#[ignore]
async fn org_and_team_admins_create_rename_describe_pause_resume_and_remove_a_bot() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    // The team's admin makes one: enabled, named and described, owned by the team.
    let body =
        json!({ "name": "  Billing   helper ", "description": "Answers  billing questions" });
    let (st, v) = call(&app, "POST", BOTS, Some((&t, "bob")), Some(body)).await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    let id = v["id"].as_str().unwrap().to_owned();
    assert!(id.starts_with("bot-"), "{id}");
    assert_eq!(v["kind"], json!("team"));
    assert_eq!(v["name"], json!("Billing helper"));
    assert_eq!(v["description"], json!("Answers billing questions"));
    assert_eq!(v["owner"], json!({ "id": "eng", "name": "eng" }));
    assert_eq!(v["enabled"], json!(true));
    assert_eq!(v["paused"], json!(false));
    // It has no grants.
    let grants = "select count(*) from grants where tenant_id = $1 and principal_id = $2";
    assert_eq!(count(&t, grants, &id).await, 0);
    // A plain member of the team sees it on the team and among their agents.
    let (st, v) = call(&app, "GET", BOTS, Some((&t, "cy")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(ids(&v), [id.as_str(), "eng-bot"]);
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&t, "cy")), None).await;
    let mine = v["items"].as_array().unwrap();
    let it = mine.iter().find(|a| a["id"] == json!(id)).unwrap();
    assert_eq!(it["description"], json!("Answers billing questions"));
    assert_eq!(it["paused"], json!(false));

    // An org admin outside the team renames it and clears its description.
    let body = json!({ "name": "Billing", "description": "" });
    let (st, v) = call(&app, "PATCH", &bot(&id), Some((&t, "ann")), Some(body)).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["name"], json!("Billing"));
    assert_eq!(v["description"], Value::Null);
    // The team admin pauses it; pausing again changes nothing.
    for _ in 0..2 {
        let body = json!({ "paused": true });
        let (st, v) = call(&app, "PATCH", &bot(&id), Some((&t, "bob")), Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        assert_eq!(v["enabled"], json!(false));
        assert_eq!(v["paused"], json!(true));
    }
    let (_, v) = call(&app, "GET", BOTS, Some((&t, "cy")), None).await;
    assert_eq!(v["items"][0]["paused"], json!(true));
    // The owner resumes it.
    let body = json!({ "paused": false });
    let (st, v) = call(&app, "PATCH", &bot(&id), Some((&t, "olu")), Some(body)).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["enabled"], json!(true));
    assert_eq!(v["paused"], json!(false));
    assert_eq!(
        stored(&t, &id).await,
        (false, None, Some("Billing".into()), None)
    );

    // The team admin removes it: kept, off for good, and gone from every list.
    let (st, _) = call(&app, "DELETE", &bot(&id), Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(
        stored(&t, &id).await,
        (true, Some("removed".into()), Some("Billing".into()), None)
    );
    let (_, v) = call(&app, "GET", BOTS, Some((&t, "cy")), None).await;
    assert_eq!(ids(&v), ["eng-bot"]);
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&t, "cy")), None).await;
    assert!(!ids(&v).contains(&id), "{v}");
    for (method, body) in [
        ("PATCH", Some(json!({ "paused": false }))),
        ("PATCH", Some(json!({ "name": "Back" }))),
        ("DELETE", None),
    ] {
        let (st, _) = call(&app, method, &bot(&id), Some((&t, "olu")), body).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{method}");
    }
    // Nor does an org admin rename it through the agents route.
    let uri = format!("/v1/agents/{id}");
    let body = Some(json!({ "name": "Back" }));
    let (st, _) = call(&app, "PATCH", &uri, Some((&t, "ann")), body).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(stored(&t, &id).await.1.as_deref(), Some("removed"));

    // One event and one audit row per change, ids and enums only.
    let a = id.as_str();
    assert_eq!(
        agent_events(&s, &t).await,
        [
            (
                "agent.created.v1".into(),
                json!({ "agent": a, "team": "eng", "actor": by("bob") })
            ),
            (
                "agent.updated.v1".into(),
                json!({ "agent": a, "change": "renamed", "actor": by("ann") })
            ),
            (
                "agent.updated.v1".into(),
                json!({ "agent": a, "change": "described", "actor": by("ann") })
            ),
            (
                "agent.disabled.v1".into(),
                json!({ "agent": a, "reason": "paused", "actor": by("bob") })
            ),
            (
                "agent.updated.v1".into(),
                json!({ "agent": a, "change": "resumed", "actor": by("olu") })
            ),
            (
                "agent.disabled.v1".into(),
                json!({ "agent": a, "reason": "removed", "actor": by("bob") })
            ),
        ]
    );
    assert_eq!(
        audited(&t).await,
        [
            row(a, "bob", "agent.create", "agent_created"),
            row(a, "ann", "agent.rename", "agent_renamed"),
            row(a, "ann", "agent.describe", "agent_described"),
            row(a, "bob", "agent.pause", "agent_paused"),
            row(a, "olu", "agent.resume", "agent_resumed"),
            row(a, "bob", "agent.remove", "agent_removed"),
        ]
    );
}

#[tokio::test]
#[ignore]
async fn a_team_may_have_several_bots() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    for name in ["Alpha", "Beta"] {
        let (st, v) = call(
            &app,
            "POST",
            BOTS,
            Some((&t, "ann")),
            Some(json!({ "name": name })),
        )
        .await;
        assert_eq!(st, StatusCode::CREATED, "{v}");
        assert_eq!(v["description"], Value::Null);
    }
    let (_, v) = call(&app, "GET", BOTS, Some((&t, "bob")), None).await;
    let names: Vec<&str> = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["Alpha", "Beta", "Team bot"]);
}

#[tokio::test]
#[ignore]
async fn only_org_admins_and_the_teams_admins_manage_its_bots() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let writes = || {
        [
            ("POST", BOTS.to_owned(), Some(json!({ "name": "Mine" }))),
            ("PATCH", bot("eng-bot"), Some(json!({ "name": "Mine" }))),
            ("PATCH", bot("eng-bot"), Some(json!({ "paused": true }))),
            ("DELETE", bot("eng-bot"), None),
        ]
    };
    // A plain member of the team reads its bots but changes nothing.
    let (st, _) = call(&app, "GET", BOTS, Some((&t, "cy")), None).await;
    assert_eq!(st, StatusCode::OK);
    for (method, uri, body) in writes() {
        let (st, _) = call(&app, method, &uri, Some((&t, "cy")), body).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "cy {method} {uri}");
    }
    // Someone in no team does neither.
    let (st, _) = call(&app, "GET", BOTS, Some((&t, "dee")), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    for (method, uri, body) in writes() {
        let (st, _) = call(&app, method, &uri, Some((&t, "dee")), body).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "dee {method} {uri}");
    }
    // Rights are read now: a team admin demoted in the database is a member again.
    exec(
        &s,
        &t,
        "update team_members set role = 'member' where tenant_id = $1 and team_id = 'eng' and member_id = 'bob'",
        &[],
    )
    .await;
    let (st, _) = call(
        &app,
        "PATCH",
        &bot("eng-bot"),
        Some((&t, "bob")),
        Some(json!({ "paused": true })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    // A member removed from the org is signed out of every route.
    let token = sign_in(&s, &t, "bob").await;
    let mut tx = s.begin(&t).await.unwrap();
    store::remove_member(&mut tx, &member("bob")).await.unwrap();
    tx.commit().await.unwrap();
    let (st, _) = call_with(&app, "GET", BOTS, Some(&token), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    for (method, uri, body) in writes() {
        let (st, _) = call_with(&app, method, &uri, Some(&token), body).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "removed {method} {uri}");
    }
    // Another org's admin finds neither the team nor its bot, even through a team of their own.
    let other = tenant();
    add_member(&s, &other, "zed", "Zed Oh", true).await;
    team_agent(&s, &other, "ops-bot", "ops", &["zed"]).await;
    let (st, _) = call(&app, "GET", BOTS, Some((&other, "zed")), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    for (method, uri, body) in writes() {
        let (st, _) = call(&app, method, &uri, Some((&other, "zed")), body.clone()).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "zed {method} {uri}");
        let theirs = uri.replace("/teams/eng/", "/teams/ops/");
        if theirs.ends_with("eng-bot") {
            let (st, _) = call(&app, method, &theirs, Some((&other, "zed")), body).await;
            assert_eq!(st, StatusCode::NOT_FOUND, "zed {method} {theirs}");
        }
    }
    // Through this team's path, an org admin reaches neither a personal agent nor another team's bot.
    team_agent(&s, &t, "ops-bot", "ops", &[]).await;
    for agent in ["bob-op", "ops-bot", "nobody", "Bad%20Id"] {
        let (st, _) = call(
            &app,
            "PATCH",
            &bot(agent),
            Some((&t, "ann")),
            Some(json!({ "paused": true })),
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{agent}");
        let (st, _) = call(&app, "DELETE", &bot(agent), Some((&t, "ann")), None).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{agent}");
    }
    let (st, _) = call(
        &app,
        "GET",
        "/v1/org/teams/Bad%20Id/agents",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    // Nothing changed anywhere.
    for (tenant, agent) in [(&t, "eng-bot"), (&t, "ops-bot"), (&other, "ops-bot")] {
        assert!(!stored(tenant, agent).await.0, "{agent}");
    }
    assert_eq!(stored(&t, "eng-bot").await.2.as_deref(), Some("Team bot"));
    assert!(agent_events(&s, &t).await.is_empty());
    assert!(audited(&t).await.is_empty());
    assert!(agent_events(&s, &other).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn names_and_descriptions_are_checked() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, v) = call(
        &app,
        "POST",
        BOTS,
        Some((&t, "bob")),
        Some(json!({ "name": "a".repeat(40), "description": "é".repeat(280) })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    let id = v["id"].as_str().unwrap().to_owned();
    for bad in [
        json!({}),
        json!({ "name": "" }),
        json!({ "name": "   " }),
        json!({ "name": "a".repeat(41) }),
        json!({ "name": "evil\u{202e}gnp" }),
        json!({ "name": "zero\u{200b}width" }),
        json!({ "name": 7 }),
        json!({ "name": "Ok", "description": "a".repeat(281) }),
        json!({ "name": "Ok", "description": "bell\u{7}" }),
        json!({ "name": "Ok", "owner_team": "ops" }),
        json!({ "name": "Ok", "grants": ["web.read_page"] }),
    ] {
        let (st, v) = call(&app, "POST", BOTS, Some((&t, "bob")), Some(bad.clone())).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(v["error"]["code"], json!("invalid_input"), "{bad}");
    }
    for bad in [
        json!({}),
        json!({ "name": null, "description": null, "paused": null }),
        json!({ "description": null }),
        json!({ "name": "" }),
        json!({ "description": "a".repeat(281) }),
        json!({ "paused": "yes" }),
        json!({ "disabled": true }),
    ] {
        let (st, v) = call(
            &app,
            "PATCH",
            &bot(&id),
            Some((&t, "bob")),
            Some(bad.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(v["error"]["code"], json!("invalid_input"), "{bad}");
    }
    let (_, v) = call(&app, "GET", BOTS, Some((&t, "bob")), None).await;
    assert_eq!(v["items"].as_array().unwrap().len(), 2, "{v}");
    assert_eq!(agent_events(&s, &t).await.len(), 1);
}

#[tokio::test]
#[ignore]
async fn resuming_undoes_only_a_pause() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    // Turned off by an org admin some other way: the team can't resume it, and pausing keeps that reason.
    admin_exec(
        "update agents set disabled = true, disabled_reason = 'admin' where tenant_id = $1 and id = 'eng-bot'",
        &[t.as_str()],
    )
    .await;
    for body in [
        json!({ "paused": false }),
        json!({ "name": "Back", "paused": false }),
    ] {
        let (st, v) = call(
            &app,
            "PATCH",
            &bot("eng-bot"),
            Some((&t, "olu")),
            Some(body),
        )
        .await;
        assert_eq!(st, StatusCode::CONFLICT, "{v}");
        assert_eq!(
            v["error"]["message"],
            "This bot was turned off outside its team, so it can't be resumed here."
        );
    }
    let (st, v) = call(
        &app,
        "PATCH",
        &bot("eng-bot"),
        Some((&t, "bob")),
        Some(json!({ "paused": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["paused"], json!(false));
    assert_eq!(v["enabled"], json!(false));
    assert_eq!(
        stored(&t, "eng-bot").await,
        (true, Some("admin".into()), Some("Team bot".into()), None)
    );
    assert!(agent_events(&s, &t).await.is_empty());
    assert!(audited(&t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_deleted_teams_bots_are_never_created_changed_or_resumed() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, v) = call(
        &app,
        "POST",
        "/v1/org/teams",
        Some((&t, "ann")),
        Some(json!({ "name": "Support" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    let team = v["id"].as_str().unwrap().to_owned();
    let bots = format!("/v1/org/teams/{team}/agents");
    let (st, v) = call(
        &app,
        "POST",
        &bots,
        Some((&t, "ann")),
        Some(json!({ "name": "Helper" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    let id = v["id"].as_str().unwrap().to_owned();
    let one = format!("{bots}/{id}");
    let (st, _) = call(
        &app,
        "PATCH",
        &one,
        Some((&t, "ann")),
        Some(json!({ "paused": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = call(
        &app,
        "DELETE",
        &format!("/v1/org/teams/{team}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    // Its pause became the team's removal, so nothing can bring it back.
    assert_eq!(stored(&t, &id).await.1.as_deref(), Some("owner_removed"));
    let before = agent_events(&s, &t).await.len();
    for (method, uri, body) in [
        ("GET", bots.clone(), None),
        ("POST", bots.clone(), Some(json!({ "name": "Another" }))),
        ("PATCH", one.clone(), Some(json!({ "paused": false }))),
        ("PATCH", one.clone(), Some(json!({ "name": "Back" }))),
        ("DELETE", one.clone(), None),
    ] {
        let (st, _) = call(&app, method, &uri, Some((&t, "olu")), body).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{method} {uri}");
    }
    assert_eq!(
        stored(&t, &id).await,
        (
            true,
            Some("owner_removed".into()),
            Some("Helper".into()),
            None
        )
    );
    assert_eq!(agent_events(&s, &t).await.len(), before);
}

#[tokio::test]
#[ignore]
async fn removing_a_bot_takes_its_grants_and_unspent_approvals() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    for agent in ["eng-bot", "bob-op"] {
        admin_exec(
            "insert into grants (tenant_id, principal_kind, principal_id, tool, expires_at, granted_by) \
             values ($1, 'agent', $2, 'web.read_page', now() + interval '1 hour', 'ann')",
            &[t.as_str(), agent],
        )
        .await;
    }
    ask(&s, &t, "eng-bot", "cy", json!({ "n": 1 })).await;
    ask(&s, &t, "bob-op", "bob", json!({ "n": 2 })).await;
    let (st, _) = call(&app, "DELETE", &bot("eng-bot"), Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let grants = "select count(*) from grants where tenant_id = $1 and principal_id = $2";
    let approvals =
        "select count(*) from approvals where tenant_id = $1 and agent = $2 and used_at is null";
    assert_eq!(count(&t, grants, "eng-bot").await, 0);
    assert_eq!(count(&t, approvals, "eng-bot").await, 0);
    // Another agent's are untouched.
    assert_eq!(count(&t, grants, "bob-op").await, 1);
    assert_eq!(count(&t, approvals, "bob-op").await, 1);
}

/// An active hourly web schedule of `agent` by `creator`.
async fn schedule(t: &TenantId, agent: &str, creator: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
           target, run_mode, state) \
         values ($1, $2, $3, $4, 'Digest', 'Summarize the day', '0 * * * *', 'UTC', 'web', 'read_only', 'active')",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(agent)
    .bind(creator)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    id
}

#[tokio::test]
#[ignore]
async fn a_paused_or_removed_bot_starts_no_turn_or_scheduled_run() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let sched = schedule(&t, "eng-bot", "cy").await;
    let now = OffsetDateTime::now_utc();
    let hour = now.replace_time(time::Time::from_hms(now.hour(), 0, 0).unwrap());
    let fire = |at: OffsetDateTime| {
        let f = Firing {
            tenant: t.clone(),
            schedule: sched,
            generation: 1,
            scheduled_for: at,
        };
        let s = s.clone();
        async move { apply(&s, &f, at).await.unwrap() }
    };
    let (cy, eng_bot) = (member("cy"), AgentId::parse("eng-bot").unwrap());
    // What starts a turn or a run: whether the member may use the bot, and whether it is off.
    let usable = || async {
        let mut tx = s.begin(&t).await.unwrap();
        let may = store::may_use_agent(&mut tx, &cy, &eng_bot).await.unwrap();
        let off = store::agent_disabled(&mut tx, &eng_bot).await.unwrap();
        tx.commit().await.unwrap();
        (may, off)
    };
    assert_eq!(usable().await, (true, false));
    let (st, _) = call(
        &app,
        "PATCH",
        &bot("eng-bot"),
        Some((&t, "bob")),
        Some(json!({ "paused": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(usable().await, (false, true));
    assert_eq!(fire(hour).await, Fired::SkippedInactive);
    // Resumed, its next firing runs.
    let (st, _) = call(
        &app,
        "PATCH",
        &bot("eng-bot"),
        Some((&t, "bob")),
        Some(json!({ "paused": false })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(usable().await, (true, false));
    assert!(matches!(
        fire(hour + Duration::hours(1)).await,
        Fired::Started(_)
    ));
    sqlx::query("update schedule_runs set finished_at = now() where tenant_id = $1")
        .bind(t.as_str())
        .execute(&admin_pool().await)
        .await
        .unwrap();
    // Removed, it never runs again.
    let (st, _) = call(&app, "DELETE", &bot("eng-bot"), Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(usable().await, (false, true));
    assert_eq!(
        fire(hour + Duration::hours(2)).await,
        Fired::SkippedInactive
    );
}

#[tokio::test]
#[ignore]
async fn each_change_commits_with_its_event_and_audit_row_or_not_at_all() {
    install_poison().await;
    let s = app_store().await;
    let t = org_in(&s, poisoned_tenant()).await;
    let app = app(s.clone());
    // Every outbox insert fails here, so every change fails whole.
    let (st, _) = call(
        &app,
        "POST",
        BOTS,
        Some((&t, "bob")),
        Some(json!({ "name": "Lost" })),
    )
    .await;
    assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
    for body in [
        json!({ "name": "Lost" }),
        json!({ "description": "Lost" }),
        json!({ "paused": true }),
    ] {
        let (st, _) = call(
            &app,
            "PATCH",
            &bot("eng-bot"),
            Some((&t, "bob")),
            Some(body.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
    }
    let (st, _) = call(&app, "DELETE", &bot("eng-bot"), Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::INTERNAL_SERVER_ERROR);
    let bots = "select count(*) from agents where tenant_id = $1 and owner_team = $2";
    assert_eq!(count(&t, bots, "eng").await, 1);
    assert_eq!(
        stored(&t, "eng-bot").await,
        (false, None, Some("Team bot".into()), None)
    );
    assert!(audited(&t).await.is_empty());
}
