//! `/v1/schedules`: who sees and changes a schedule, lowering versus raising its mode, and removal
//! (docs/tools.md, sections 7 and 12). Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::{
    WEB, add_member, admin_exec, exec, outbox, personal_agent, sign_in, state, team_agent, tenant,
};
use axum::body::Body;
use common::{admin_pool, app_store};
use http::StatusCode;
use http_body_util::BodyExt;
use mandate::assertion::{Assertion, PrincipalKind};
use mandate::gate::{Outcome, authorize_tool};
use mandate::ids::{AgentId, TenantId, ToolId};
use mandate::policy::{Effect, Policy};
use mandate::schedules::fire::{Fired, Firing, apply};
use mandate::store::Store;
use mandate::tools::GrantRule;
use serde_json::{Value, json};
use std::path::Path;
use time::OffsetDateTime;
use tower::ServiceExt;
use uuid::Uuid;

/// The schedule routes as `main` mounts them, behind the API's layers.
struct App {
    router: axum::Router,
    store: Store,
}

fn app(store: Store) -> App {
    let routes = mandate::api::schedules::routes();
    let router = mandate::api::with_routes(routes, state(store.clone()));
    App { router, store }
}

/// One request as `who` (`None`: no session), with a fresh session; the JSON body or `Null`.
async fn call(
    app: &App,
    method: &str,
    uri: &str,
    who: Option<(&TenantId, &str)>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = http::Request::builder()
        .method(method)
        .uri(uri)
        .header("x-mandate", "1")
        .header(http::header::ORIGIN, WEB);
    if let Some((t, m)) = who {
        let token = sign_in(&app.store, t, m).await;
        req = req.header(http::header::COOKIE, format!("mandate_session={token}"));
    }
    let req = match body {
        Some(b) => req
            .header("content-type", "application/json")
            .body(Body::from(b.to_string())),
        None => req.body(Body::empty()),
    }
    .unwrap();
    let res = app.router.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// Members ann, bob, cy and the admin root; ann's personal operator `ann-op`; team bot `eng-bot`
/// of team `eng` (ann and bob).
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", false).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cy", "Cy Fox", false).await;
    add_member(s, &t, "root", "Root Admin", true).await;
    personal_agent(s, &t, "ann-op", "ann").await;
    team_agent(s, &t, "eng-bot", "eng", &["ann", "bob"]).await;
    t
}

/// The top of the current hour: a time a `0 * * * *` schedule fires at, under an hour old.
fn hour() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    now.replace_time(time::Time::from_hms(now.hour(), 0, 0).unwrap())
}

/// A live hourly web schedule (or a one-time one `at`) of `agent` by `by`.
async fn schedule(
    t: &TenantId,
    agent: &str,
    by: &str,
    mode: &str,
    at: Option<OffsetDateTime>,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
           run_at, target, run_mode, state) \
         values ($1, $2, $3, $4, 'Digest', 'Summarize the day', $5, 'UTC', $6, 'web', $7, 'active')",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(agent)
    .bind(by)
    .bind(at.is_none().then_some("0 * * * *"))
    .bind(at)
    .bind(mode)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    id
}

async fn row(s: &Store, t: &TenantId, id: Uuid) -> (String, String, i32) {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_as("select state, run_mode, generation from schedules where id = $1")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap()
}

fn types(events: &[(String, Value)]) -> Vec<&str> {
    events.iter().map(|(k, _)| k.as_str()).collect()
}

fn ids(v: &Value) -> Vec<String> {
    v["schedules"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
#[ignore]
async fn only_its_creator_a_decider_or_an_admin_sees_or_changes_a_schedule() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let own = schedule(&t, "ann-op", "ann", "read_only", None).await;
    let team = schedule(&t, "eng-bot", "ann", "read_only", None).await;
    let uri = |id: Uuid| format!("/v1/schedules/{id}");
    // bob decides for eng-bot, not for ann's operator; cy decides for neither.
    for (who, id) in [("bob", own), ("cy", own), ("cy", team)] {
        let w = Some((&t, who));
        assert_eq!(
            call(&app, "GET", &uri(id), w, None).await.0,
            StatusCode::NOT_FOUND
        );
        let pause = json!({ "state": "paused" });
        assert_eq!(
            call(&app, "PATCH", &uri(id), w, Some(pause)).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            call(&app, "DELETE", &uri(id), w, None).await.0,
            StatusCode::NOT_FOUND
        );
    }
    assert_eq!(
        row(&s, &t, own).await,
        ("active".into(), "read_only".into(), 1)
    );
    assert_eq!(
        row(&s, &t, team).await,
        ("active".into(), "read_only".into(), 1)
    );
    assert!(outbox(&s, &t).await.is_empty());
    // Lists: theirs and their agents'; an admin sees all.
    let list = |who| {
        let app = &app;
        let t = &t;
        async move {
            ids(&call(app, "GET", "/v1/schedules", Some((t, who)), None)
                .await
                .1)
        }
    };
    assert_eq!(list("cy").await, Vec::<String>::new());
    assert_eq!(list("bob").await, vec![team.to_string()]);
    let mut all = vec![own.to_string(), team.to_string()];
    all.sort();
    let mut seen = list("ann").await;
    seen.sort();
    assert_eq!(seen, all);
    let mut seen = list("root").await;
    seen.sort();
    assert_eq!(seen, all);
    // The decider, the creator and an admin read it.
    for (who, id) in [("bob", team), ("ann", own), ("root", own)] {
        let (status, v) = call(&app, "GET", &uri(id), Some((&t, who)), None).await;
        assert_eq!(status, StatusCode::OK, "{who}");
        assert_eq!(v["id"], id.to_string());
        assert_eq!(v["state"], "active");
        assert_eq!(v["runs"], json!([]));
    }
    // Another tenant's member of the same id, and an id that is no uuid, find nothing.
    let other = org(&s).await;
    assert_eq!(
        call(&app, "GET", &uri(own), Some((&other, "ann")), None)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&app, "GET", "/v1/schedules/nope", Some((&t, "ann")), None)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&app, "GET", "/v1/schedules", None, None).await.0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
#[ignore]
async fn once_a_team_chooses_approvers_only_they_decide_its_bots_schedules() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    // cy joins eng; eng turns to approvers with bob alone, as the teams route does.
    exec(
        &s,
        &t,
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'eng', 'cy')",
        &[],
    )
    .await;
    exec(
        &s,
        &t,
        "update teams set approvals = 'approvers' where tenant_id = $1 and id = 'eng'",
        &[],
    )
    .await;
    exec(
        &s,
        &t,
        "update team_members set approver = true where tenant_id = $1 and team_id = 'eng' and member_id = 'bob'",
        &[],
    )
    .await;
    let id = schedule(&t, "eng-bot", "ann", "read_only", None).await;
    let uri = format!("/v1/schedules/{id}");
    let pause = json!({ "state": "paused" });
    assert_eq!(
        call(&app, "PATCH", &uri, Some((&t, "bob")), Some(pause))
            .await
            .0,
        StatusCode::NO_CONTENT
    );
    // cy, a member but no approver, neither reads, resumes nor removes ann's schedule.
    let cy = Some((&t, "cy"));
    assert_eq!(
        call(&app, "GET", &uri, cy, None).await.0,
        StatusCode::NOT_FOUND
    );
    let resume = json!({ "state": "active" });
    assert_eq!(
        call(&app, "PATCH", &uri, cy, Some(resume)).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(&app, "DELETE", &uri, cy, None).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(row(&s, &t, id).await.0, "paused");
    let list = |who| {
        let app = &app;
        let t = &t;
        async move {
            ids(&call(app, "GET", "/v1/schedules", Some((t, who)), None)
                .await
                .1)
        }
    };
    assert_eq!(list("cy").await, Vec::<String>::new());
    assert_eq!(list("bob").await, vec![id.to_string()]);
    assert_eq!(
        call(&app, "GET", &uri, Some((&t, "bob")), None).await.0,
        StatusCode::OK
    );
}

#[tokio::test]
#[ignore]
async fn a_schedule_names_its_creator() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let id = schedule(&t, "eng-bot", "ann", "read_only", None).await;
    let ann = json!({ "id": "ann", "name": "Ann Lee" });
    // A decider of the agent sees who made it, in the list and on its own.
    let (_, v) = call(&app, "GET", "/v1/schedules", Some((&t, "bob")), None).await;
    assert_eq!(v["schedules"][0]["created_by"], ann, "{v}");
    let (_, v) = call(
        &app,
        "GET",
        &format!("/v1/schedules/{id}"),
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(v["created_by"], ann, "{v}");
    // A creator no longer in the org has no name; another tenant's same id lends none.
    let other = org(&s).await;
    let gone = schedule(&t, "eng-bot", "cy", "read_only", None).await;
    admin_exec(
        "delete from members where tenant_id = $1 and id = 'cy'",
        &[t.as_str()],
    )
    .await;
    let (_, v) = call(&app, "GET", "/v1/schedules", Some((&t, "root")), None).await;
    let row = v["schedules"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == gone.to_string())
        .unwrap();
    assert_eq!(row["created_by"], json!({ "id": "cy", "name": null }));
    assert!(
        call(&app, "GET", "/v1/schedules", Some((&other, "root")), None)
            .await
            .1["schedules"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
#[ignore]
async fn patch_pauses_resumes_and_lowers_but_never_raises() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let id = schedule(&t, "eng-bot", "ann", "writes_ask", None).await;
    let uri = format!("/v1/schedules/{id}");
    let patch = |who: &'static str, body: Value| {
        let (app, t, uri) = (&app, &t, &uri);
        async move { call(app, "PATCH", uri, Some((t, who)), Some(body)).await }
    };
    // Nobody raises it, not even its creator or an admin.
    for who in ["ann", "root"] {
        let (status, v) = patch(who, json!({ "run_mode": "read_write" })).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(v["error"]["code"], "higher_mode");
    }
    // A raise with a pause changes nothing either.
    let both = json!({ "run_mode": "read_write", "state": "paused" });
    assert_eq!(patch("ann", both).await.0, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        row(&s, &t, id).await,
        ("active".into(), "writes_ask".into(), 1)
    );
    assert!(outbox(&s, &t).await.is_empty());
    // A decider lowers it: one event naming only the mode.
    assert_eq!(
        patch("bob", json!({ "run_mode": "read_only" })).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        row(&s, &t, id).await,
        ("active".into(), "read_only".into(), 2)
    );
    let events = outbox(&s, &t).await;
    assert_eq!(types(&events), vec!["schedule.updated.v1"]);
    assert_eq!(
        events[0].1,
        json!({ "schedule": id, "by": "bob", "run_mode": "read_only" })
    );
    // Back up to where it was is still a raise.
    let (status, v) = patch("ann", json!({ "run_mode": "writes_ask" })).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(v["error"]["code"], "higher_mode");
    // Nothing to change, or the same values: no event, no new generation.
    for body in [
        json!({}),
        json!({ "run_mode": "read_only", "state": "active" }),
    ] {
        assert_eq!(patch("ann", body).await.0, StatusCode::NO_CONTENT);
    }
    assert_eq!(row(&s, &t, id).await.2, 2);
    assert_eq!(outbox(&s, &t).await.len(), 1);
    // Pause, then resume: each its own event; a paused schedule has no next run.
    assert_eq!(
        patch("ann", json!({ "state": "paused" })).await.0,
        StatusCode::NO_CONTENT
    );
    let (_, v) = call(&app, "GET", &uri, Some((&t, "ann")), None).await;
    assert_eq!(
        (v["state"].clone(), v["next_run_at"].clone()),
        (json!("paused"), Value::Null)
    );
    assert_eq!(
        patch("root", json!({ "state": "active" })).await.0,
        StatusCode::NO_CONTENT
    );
    let events = outbox(&s, &t).await;
    assert_eq!(
        events[1..]
            .iter()
            .map(|(_, d)| d.clone())
            .collect::<Vec<_>>(),
        vec![
            json!({ "schedule": id, "by": "ann", "state": "paused" }),
            json!({ "schedule": id, "by": "root", "state": "active" }),
        ]
    );
    assert_eq!(
        row(&s, &t, id).await,
        ("active".into(), "read_only".into(), 4)
    );
    // Removal is not a PATCH state, and unknown fields are refused.
    for body in [
        json!({ "state": "removed" }),
        json!({ "run_mode": "admin" }),
        json!({ "title": "x" }),
    ] {
        let status = patch("ann", body.clone()).await.0;
        assert!(
            status.is_client_error() && status != StatusCode::NOT_FOUND,
            "{body}: {status}"
        );
    }
    assert_eq!(outbox(&s, &t).await.len(), 3);
}

#[tokio::test]
#[ignore]
async fn delete_removes_once_and_a_removed_schedule_changes_no_more() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let id = schedule(&t, "ann-op", "ann", "read_only", None).await;
    let uri = format!("/v1/schedules/{id}");
    let ann = Some((&t, "ann"));
    assert_eq!(
        call(&app, "DELETE", &uri, ann, None).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        row(&s, &t, id).await,
        ("removed".into(), "read_only".into(), 2)
    );
    let events = outbox(&s, &t).await;
    assert_eq!(
        events,
        vec![(
            "schedule.removed.v1".to_owned(),
            json!({ "schedule": id, "actor": { "kind": "member", "id": "ann" } })
        )]
    );
    // Again: 204, and nothing more is published or bumped.
    assert_eq!(
        call(&app, "DELETE", &uri, ann, None).await.0,
        StatusCode::NO_CONTENT
    );
    let (status, v) = call(&app, "PATCH", &uri, ann, Some(json!({ "state": "active" }))).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(v["error"]["code"].is_string());
    assert_eq!(
        row(&s, &t, id).await,
        ("removed".into(), "read_only".into(), 2)
    );
    assert_eq!(outbox(&s, &t).await.len(), 1);
    // Still readable by its creator, gone from the list.
    let (status, v) = call(&app, "GET", &uri, ann, None).await;
    assert_eq!(
        (status, v["state"].clone()),
        (StatusCode::OK, json!("removed"))
    );
    assert_eq!(v["next_run_at"], Value::Null);
    let (_, v) = call(&app, "GET", "/v1/schedules", ann, None).await;
    assert_eq!(v["schedules"], json!([]));
}

fn policy() -> Policy {
    Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap()
}

/// A read by run `run` of `ann-op`, through the gate.
async fn run_reads(s: &Store, t: &TenantId, run: Uuid, conv: Option<Uuid>) -> Outcome {
    let who = Assertion {
        tenant: t.clone(),
        principal: Some(PrincipalKind::Agent),
        member: None,
        agent: AgentId::parse("ann-op").unwrap(),
        run: Some(run),
        space: None,
        conversation: conv,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: 0,
    };
    authorize_tool(
        s,
        &policy(),
        &who,
        &ToolId::parse("docs.read").unwrap(),
        &GrantRule::Own,
        Effect::Read,
        &json!({}),
        OffsetDateTime::now_utc(),
    )
    .await
}

#[tokio::test]
#[ignore]
async fn deleting_a_one_time_schedule_during_its_run_stops_the_run() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    admin_exec(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'ann-op', 'docs.read', true, now() + interval '1 hour', 'root')",
        &[t.as_str()],
    )
    .await;
    let at = hour();
    let id = schedule(&t, "ann-op", "ann", "read_only", Some(at)).await;
    let firing = Firing {
        tenant: t.clone(),
        schedule: id,
        generation: 1,
        scheduled_for: at,
    };
    let Fired::Started(run) = apply(&s, &firing, OffsetDateTime::now_utc()).await.unwrap() else {
        panic!("not started");
    };
    let mut tx = s.begin(&t).await.unwrap();
    let conv: Option<Uuid> =
        sqlx::query_scalar("select conversation from schedule_runs where id = $1")
            .bind(run)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    drop(tx);
    assert_eq!(run_reads(&s, &t, run, conv).await, Outcome::Run);
    // The firing removed the row; the creator's DELETE still stops the run at commit.
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("/v1/schedules/{id}"),
            Some((&t, "ann")),
            None
        )
        .await
        .0,
        StatusCode::NO_CONTENT
    );
    assert!(matches!(
        run_reads(&s, &t, run, conv).await,
        Outcome::Refuse { .. }
    ));
    let (_, v) = call(
        &app,
        "GET",
        &format!("/v1/schedules/{id}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert!(v["runs"][0]["finished_at"].is_string(), "{v}");
    // One removal, by the firing: the DELETE publishes nothing.
    let removed = outbox(&s, &t).await;
    let removed: Vec<&str> = types(&removed)
        .into_iter()
        .filter(|k| *k == "schedule.removed.v1")
        .collect();
    assert_eq!(removed.len(), 1);
}
