//! Schedules, the `agent` principal and run modes (docs/tools.md 4 and 12). Live tests: need
//! DATABASE_URL (a superuser), run with `--ignored`.
mod channels_support;
mod common;
use async_trait::async_trait;
use axum::body::Body;
use channels_support::{install, install_poison, poisoned_tenant};
use common::{admin_pool, app_store, approve};
use http::StatusCode;
use http_body_util::BodyExt;
use mandate::assertion::{
    self, Assertion, Principal, PrincipalKind, Purpose, RENEW_GRACE, verify_with_grace,
};
use mandate::channels::ThreadKey;
use mandate::channels::registry::{Registry, Report, ReportEvent, bind_started};
use mandate::eve::StartTarget;
use mandate::events::consume::Outcome as Consumed;
use mandate::events::sign::{Keyring, Signer};
use mandate::events::{Actor, Envelope, Event, EventType, Handler, Source, consumer};
use mandate::gate::{Outcome, authorize_tool, list_tools};
use mandate::ids::{AgentId, MemberId, SpaceId, TenantId, ToolId};
use mandate::policy::{Decision, Effect, Policy};
use mandate::schedules::fire::{Fired, Firing, apply};
use mandate::schedules::run::{Run, SessionStarter, StartError, WebRuns};
use mandate::schedules::sync::{ScheduleSpec, ScheduleSync, Scheduler, SchedulerError};
use mandate::schedules::{self, run_thread_key};
use mandate::store::{self, Store};
use mandate::tools::{GrantRule, Standing, Tool, ToolError};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use uuid::Uuid;

fn policy() -> Policy {
    Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap()
}
fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}
fn tool(s: &str) -> ToolId {
    ToolId::parse(s).unwrap()
}
fn agent(s: &str) -> AgentId {
    AgentId::parse(s).unwrap()
}
fn member(s: &str) -> MemberId {
    MemberId::parse(s).unwrap()
}
fn key() -> ed25519_dalek::SigningKey {
    ed25519_dalek::SigningKey::from_bytes(&[7; 32])
}

/// The top of the current hour (a time a `0 * * * *` schedule fires at) and now, from one clock
/// read: read apart, a test crossing the hour sees its own firing as stale (ORY-192).
fn hour() -> (OffsetDateTime, OffsetDateTime) {
    let now = OffsetDateTime::now_utc();
    let at = now.replace_time(time::Time::from_hms(now.hour(), 0, 0).unwrap());
    (at, now)
}

async fn admin(sql: &str, t: &TenantId, binds: &[&str]) {
    let pool = admin_pool().await;
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.to_owned())).bind(t.as_str());
    for b in binds {
        q = q.bind(*b);
    }
    q.execute(&pool).await.unwrap();
}

/// Members ann, bob and cy; ann's personal operator `ann-op`; team bot `eng-bot` of team `eng`
/// (ann and bob).
async fn seed(t: &TenantId) {
    for m in ["ann", "bob", "cy"] {
        admin(
            "insert into members (tenant_id, id) values ($1, $2)",
            t,
            &[m],
        )
        .await;
    }
    admin(
        "insert into agents (tenant_id, id, kind, owner_member) values ($1, 'ann-op', 'personal', 'ann')",
        t,
        &[],
    )
    .await;
    admin(
        "insert into teams (tenant_id, id) values ($1, 'eng')",
        t,
        &[],
    )
    .await;
    admin(
        "insert into agents (tenant_id, id, kind, owner_team) values ($1, 'eng-bot', 'team', 'eng')",
        t,
        &[],
    )
    .await;
    for m in ["ann", "bob"] {
        admin(
            "insert into team_members (tenant_id, team_id, member_id) values ($1, 'eng', $2)",
            t,
            &[m],
        )
        .await;
    }
}

async fn grant(t: &TenantId, agent: &str, tool: &str, standing: bool) {
    let pool = admin_pool().await;
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', $2, $3, $4, $5, 'admin')",
    )
    .bind(t.as_str())
    .bind(agent)
    .bind(tool)
    .bind(standing)
    .bind(OffsetDateTime::now_utc() + Duration::hours(1))
    .execute(&pool)
    .await
    .unwrap();
}

/// Sets an org (`scope_id` empty) or agent setting, as the settings routes would store it.
async fn set(t: &TenantId, scope: &str, id: &str, name: &str, value: Value) {
    let pool = admin_pool().await;
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, $2, $3, $4, $5, 'admin') \
         on conflict (tenant_id, scope, scope_id, name) do update set value = excluded.value",
    )
    .bind(t.as_str())
    .bind(scope)
    .bind(id)
    .bind(name)
    .bind(sqlx::types::Json(value))
    .execute(&pool)
    .await
    .unwrap();
}

/// A live hourly schedule (or a one-time one `at`) of `agent` by `by` on the web, or in `space`.
async fn schedule(
    t: &TenantId,
    agent: &str,
    by: &str,
    mode: &str,
    at: Option<OffsetDateTime>,
    space: Option<&str>,
) -> Uuid {
    let id = Uuid::new_v4();
    let pool = admin_pool().await;
    sqlx::query(
        "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
           run_at, target, space, run_mode, state) \
         values ($1, $2, $3, $4, 'Digest', 'Summarize the day', $5, 'UTC', $6, $7, $8, $9, 'active')",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(agent)
    .bind(by)
    .bind(at.is_none().then_some("0 * * * *"))
    .bind(at)
    .bind(if space.is_some() { "slack" } else { "web" })
    .bind(space)
    .bind(mode)
    .execute(&pool)
    .await
    .unwrap();
    id
}

fn firing(t: &TenantId, schedule: Uuid, generation: i32, at: OffsetDateTime) -> Firing {
    Firing {
        tenant: t.clone(),
        schedule,
        generation,
        scheduled_for: at,
    }
}

/// Fires `schedule` at the top of this hour; its run gets conversation `conv`.
async fn started(s: &Store, t: &TenantId, schedule: Uuid) -> (Uuid, Uuid) {
    started_at(s, t, schedule, hour()).await
}

/// Fires `schedule` at `at`, arriving at `now`; its run gets conversation `conv`.
async fn started_at(
    s: &Store,
    t: &TenantId,
    schedule: Uuid,
    (at, now): (OffsetDateTime, OffsetDateTime),
) -> (Uuid, Uuid) {
    let Fired::Started(run) = apply(s, &firing(t, schedule, 1, at), now).await.unwrap() else {
        panic!("not started");
    };
    let conv = Uuid::new_v4();
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query("update schedule_runs set conversation = $2 where id = $1")
        .bind(run)
        .bind(conv)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    (run, conv)
}

fn run_who(t: &TenantId, agent: &str, run: Uuid, conv: Option<Uuid>) -> Assertion {
    Assertion {
        tenant: t.clone(),
        principal: Some(PrincipalKind::Agent),
        member: None,
        agent: AgentId::parse(agent).unwrap(),
        run: Some(run),
        space: None,
        conversation: conv,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: 0,
    }
}

fn member_who(t: &TenantId, m: &str, agent: &str, conv: Option<Uuid>) -> Assertion {
    Assertion {
        principal: None,
        member: Some(member(m)),
        run: None,
        ..run_who(t, agent, Uuid::nil(), conv)
    }
}

async fn call(s: &Store, who: &Assertion, name: &str, effect: Effect, args: Value) -> Outcome {
    let now = OffsetDateTime::now_utc();
    authorize_tool(
        s,
        &policy(),
        who,
        &tool(name),
        &GrantRule::Own,
        effect,
        &args,
        now,
    )
    .await
}

async fn query<T>(s: &Store, t: &TenantId, sql: &'static str) -> Vec<T>
where
    T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin,
{
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_as(sql).fetch_all(&mut *tx).await.unwrap()
}

async fn outbox(s: &Store, t: &TenantId) -> Vec<String> {
    query::<(String,)>(s, t, "select type from outbox order by seq")
        .await
        .into_iter()
        .map(|(k,)| k)
        .collect()
}

async fn update(s: &Store, t: &TenantId, sql: &'static str, id: Uuid) {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query(sql).bind(id).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

const REFUSE_RUN: Outcome = Outcome::Refuse {
    reason: "agent_principal",
};

// ---- the gate ----

#[tokio::test]
#[ignore]
async fn a_run_acts_for_its_agent_and_is_audited_to_its_creator() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    grant(&t, "ann-op", "docs.read", false).await;
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (run, conv) = started(&s, &t, sched).await;
    let who = run_who(&t, "ann-op", run, Some(conv));
    assert_eq!(
        call(&s, &who, "docs.read", Effect::Read, json!({})).await,
        Outcome::Run
    );
    let rows: Vec<(String, String, String, Option<Uuid>)> = query(
        &s,
        &t,
        "select decision, member, principal_kind, run from audit order by id",
    )
    .await;
    assert_eq!(
        rows,
        vec![("run".into(), "ann".into(), "agent".into(), Some(run))]
    );
    // Listed what it may call, with the decision.
    let catalog = [(tool("docs.read"), Effect::Read, GrantRule::Own)];
    let l = list_tools(&s, &policy(), &who, &catalog, OffsetDateTime::now_utc()).await;
    assert_eq!(l, vec![(tool("docs.read"), Decision::Run)]);
}

#[tokio::test]
#[ignore]
async fn a_read_only_run_reads_a_ticked_composio_read_and_nothing_else() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    admin(
        "insert into tool_apps (tenant_id, app, mode, enabled_by) values ($1, 'gmail', 'member', 'ann')",
        &t,
        &[],
    )
    .await;
    admin(
        "insert into tool_connections (tenant_id, id, app, owner_kind, owner_id, account, status, created_by) \
         values ($1, gen_random_uuid(), 'gmail', 'member', 'ann', 'ca_ann', 'active', 'ann')",
        &t,
        &[],
    )
    .await;
    let (fetch, send, labels) = (
        "composio.gmail.fetch_emails",
        "composio.gmail.send_email",
        "composio.gmail.list_labels",
    );
    // fetch ticked as a read; send ticked as a write; labels ticked before it was tagged read.
    for (ticked, read) in [(fetch, "true"), (send, "false"), (labels, "false")] {
        admin(
            "insert into tool_app_allowed (tenant_id, app, tool, allowed_by, read) \
             values ($1, 'gmail', $2, 'ann', $3::bool)",
            &t,
            &[ticked, read],
        )
        .await;
    }
    let go = |who: Assertion, name: &'static str, read: bool| {
        let s = s.clone();
        async move {
            let rule = GrantRule::Composio {
                app: mandate::composio::App::parse("gmail").unwrap(),
                read,
            };
            let now = OffsetDateTime::now_utc();
            authorize_tool(
                &s,
                &policy(),
                &who,
                &tool(name),
                &rule,
                Effect::Write,
                &json!({}),
                now,
            )
            .await
        }
    };
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (run, conv) = started(&s, &t, sched).await;
    let w = run_who(&t, "ann-op", run, Some(conv));
    let mode_refused = Outcome::Refuse { reason: "run_mode" };
    // Tagged read and ticked: a read, so a read-only run may run it.
    assert_eq!(go(w.clone(), fetch, true).await, Outcome::Run);
    // Ticked as a write: refused. Tagged read now but ticked while it was not: still refused.
    assert_eq!(go(w.clone(), send, false).await, mode_refused);
    assert_eq!(go(w.clone(), labels, true).await, mode_refused);
    // Ticked as a read but no longer tagged read: refused, nobody decided it again.
    assert_eq!(go(w.clone(), fetch, false).await, mode_refused);
    // The audit and the event carry the effect the gate decided on.
    let ran: Vec<(String,)> = query(
        &s,
        &t,
        "select data->>'effect' from outbox where type = 'tool.called.v1' \
           and data->>'outcome' = 'ran'",
    )
    .await;
    assert_eq!(ran, vec![("read".to_owned(),)]);
    // In ann's own turn a tagged read nobody ticked still asks: the tag alone decides nothing.
    let ann = member_who(&t, "ann", "ann-op", None);
    let unticked = "composio.gmail.get_profile";
    assert!(matches!(go(ann, unticked, true).await, Outcome::Ask { .. }));
}

#[tokio::test]
#[ignore]
async fn each_run_mode_runs_asks_or_refuses_as_specified() {
    use Effect::*;
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    // The org ceiling out of the way, so the schedule's own mode is the effective one.
    set(&t, "org", "", "schedules.run_mode", json!("read_write")).await;
    for (name, standing) in [("x.read", true), ("x.write", true), ("x.loose", false)] {
        grant(&t, "ann-op", name, standing).await;
    }
    for e in ["x.external", "x.delete"] {
        grant(&t, "ann-op", e, true).await;
    }
    let ask = |o: &Outcome| matches!(o, Outcome::Ask { .. });
    let mode_refused = Outcome::Refuse { reason: "run_mode" };
    for mode in ["read_only", "writes_ask", "read_write"] {
        let sched = schedule(&t, "ann-op", "ann", mode, None, None).await;
        let (run, conv) = started(&s, &t, sched).await;
        let w = run_who(&t, "ann-op", run, Some(conv));
        let o = |n: &'static str, e: Effect| {
            let w = w.clone();
            let s = s.clone();
            async move { call(&s, &w, n, e, json!({ "mode": mode })).await }
        };
        assert_eq!(o("x.read", Read).await, Outcome::Run, "{mode}");
        let (write, loose, ext, del) = (
            o("x.write", Write).await,
            o("x.loose", Write).await,
            o("x.external", External).await,
            o("x.delete", Delete).await,
        );
        match mode {
            "read_only" => {
                for out in [&write, &loose, &ext, &del] {
                    assert_eq!(out, &mode_refused, "{mode}");
                }
            }
            "writes_ask" => {
                for out in [&write, &loose, &ext, &del] {
                    assert!(ask(out), "{mode} {out:?}");
                }
            }
            _ => {
                // A Write runs only under a standing grant; External and Delete always ask.
                assert_eq!(write, Outcome::Run);
                for out in [&loose, &ext, &del] {
                    assert!(ask(out), "{mode} {out:?}");
                }
            }
        }
        // Each schedule is done before the next, so nothing overlaps.
        update(
            &s,
            &t,
            "update schedule_runs set finished_at = now() where id = $1",
            run,
        )
        .await;
    }
}

#[tokio::test]
#[ignore]
async fn the_strictest_mode_wins_and_a_change_applies_on_the_next_call() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    grant(&t, "ann-op", "x.write", true).await;
    let sched = schedule(&t, "ann-op", "ann", "read_write", None, None).await;
    let (run, conv) = started(&s, &t, sched).await;
    let w = run_who(&t, "ann-op", run, Some(conv));
    let write = || call(&s, &w, "x.write", Effect::Write, json!({}));
    // The default org ceiling is writes_ask.
    assert!(matches!(write().await, Outcome::Ask { .. }));
    set(&t, "org", "", "schedules.run_mode", json!("read_write")).await;
    assert_eq!(write().await, Outcome::Run);
    // An agent value narrows the org's...
    set(
        &t,
        "agent",
        "ann-op",
        "schedules.run_mode",
        json!("read_only"),
    )
    .await;
    assert_eq!(write().await, Outcome::Refuse { reason: "run_mode" });
    // ...and never widens it.
    set(&t, "org", "", "schedules.run_mode", json!("writes_ask")).await;
    set(
        &t,
        "agent",
        "ann-op",
        "schedules.run_mode",
        json!("read_write"),
    )
    .await;
    assert!(matches!(write().await, Outcome::Ask { .. }));
    // The schedule's own mode narrows both.
    set(&t, "org", "", "schedules.run_mode", json!("read_write")).await;
    assert_eq!(write().await, Outcome::Run);
    update(
        &s,
        &t,
        "update schedules set run_mode = 'read_only' where id = $1",
        sched,
    )
    .await;
    assert_eq!(write().await, Outcome::Refuse { reason: "run_mode" });
}

#[tokio::test]
#[ignore]
async fn a_run_token_is_refused_unless_its_run_may_act() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    for a in ["ann-op", "eng-bot"] {
        grant(&t, a, "docs.read", true).await;
    }
    let read = |w: Assertion| {
        let s = s.clone();
        async move { call(&s, &w, "docs.read", Effect::Read, json!({})).await }
    };
    // Unknown, or another agent's run.
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (run, conv) = started(&s, &t, sched).await;
    assert_eq!(
        read(run_who(&t, "ann-op", Uuid::new_v4(), Some(conv))).await,
        REFUSE_RUN
    );
    assert_eq!(
        read(run_who(&t, "eng-bot", run, Some(conv))).await,
        REFUSE_RUN
    );
    // Not its conversation, or none.
    assert_eq!(
        read(run_who(&t, "ann-op", run, Some(Uuid::new_v4()))).await,
        REFUSE_RUN
    );
    assert_eq!(read(run_who(&t, "ann-op", run, None)).await, REFUSE_RUN);
    let ok = run_who(&t, "ann-op", run, Some(conv));
    assert_eq!(read(ok.clone()).await, Outcome::Run);
    // tools.schedules off.
    set(&t, "org", "", "tools.schedules", json!("off")).await;
    assert_eq!(read(ok.clone()).await, REFUSE_RUN);
    set(&t, "org", "", "tools.schedules", json!("on")).await;
    // Paused, then removed: schedule_inactive.
    update(
        &s,
        &t,
        "update schedules set state = 'paused' where id = $1",
        sched,
    )
    .await;
    let inactive = Outcome::Refuse {
        reason: "schedule_inactive",
    };
    assert_eq!(read(ok.clone()).await, inactive);
    update(
        &s,
        &t,
        "update schedules set state = 'active' where id = $1",
        sched,
    )
    .await;
    let mut tx = s.begin(&t).await.unwrap();
    schedules::remove(&mut tx, sched, Actor::Member(member("ann")))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(read(ok.clone()).await, inactive);
    // The refusals of a known run are audited to its creator; an unknown run's are not.
    let rows: Vec<(String, Option<String>, String)> = query(
        &s,
        &t,
        "select decision, reason, principal_kind from audit where member = 'ann' order by id",
    )
    .await;
    assert!(rows.contains(&(
        "refuse".into(),
        Some("schedule_inactive".into()),
        "agent".into()
    )));

    // A settled run, a run over two hours old, a disabled agent, a removed creator.
    let b = schedule(&t, "eng-bot", "bob", "read_only", None, None).await;
    let (run_b, conv_b) = started(&s, &t, b).await;
    let ok_b = run_who(&t, "eng-bot", run_b, Some(conv_b));
    assert_eq!(read(ok_b.clone()).await, Outcome::Run);
    admin(
        "update schedule_runs set started_at = now() - interval '2 hours' where tenant_id = $1",
        &t,
        &[],
    )
    .await;
    assert_eq!(read(ok_b.clone()).await, REFUSE_RUN);
    admin(
        "update schedule_runs set started_at = now() where tenant_id = $1",
        &t,
        &[],
    )
    .await;
    assert_eq!(read(ok_b.clone()).await, Outcome::Run);
    admin(
        "update agents set disabled = true where tenant_id = $1 and id = 'eng-bot'",
        &t,
        &[],
    )
    .await;
    assert_eq!(read(ok_b.clone()).await, REFUSE_RUN);
    admin(
        "update agents set disabled = false where tenant_id = $1 and id = 'eng-bot'",
        &t,
        &[],
    )
    .await;
    assert_eq!(read(ok_b.clone()).await, Outcome::Run);
    // bob leaves the team: he may no longer use the bot, so his run may not either.
    admin(
        "delete from team_members where tenant_id = $1 and member_id = 'bob'",
        &t,
        &[],
    )
    .await;
    assert_eq!(read(ok_b.clone()).await, REFUSE_RUN);
    admin(
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'eng', 'bob')",
        &t,
        &[],
    )
    .await;
    update(
        &s,
        &t,
        "update schedule_runs set finished_at = now() where id = $1",
        run_b,
    )
    .await;
    assert_eq!(read(ok_b.clone()).await, REFUSE_RUN);
    // Listed nothing while refused.
    let catalog = [(tool("docs.read"), Effect::Read, GrantRule::Own)];
    let l = list_tools(&s, &policy(), &ok_b, &catalog, OffsetDateTime::now_utc()).await;
    assert!(l.is_empty(), "{l:?}");
}

#[tokio::test]
#[ignore]
async fn a_runs_approval_is_its_creators_request_and_only_that_run_spends_it() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    grant(&t, "eng-bot", "x.send", true).await;
    let sched = schedule(&t, "eng-bot", "ann", "writes_ask", None, None).await;
    let (run, conv) = started(&s, &t, sched).await;
    let w = run_who(&t, "eng-bot", run, Some(conv));
    let args = json!({ "to": "ops" });
    let Outcome::Ask { approval } = call(&s, &w, "x.send", Effect::Write, args.clone()).await
    else {
        panic!("a writes_ask run asks");
    };
    let row: Vec<(String, Option<Uuid>)> =
        query(&s, &t, "select requested_by, run from approvals").await;
    assert_eq!(row, vec![("ann".into(), Some(run))]);
    // On a team bot the creator cannot approve their own run's call; a teammate can.
    let mut tx = s.begin(&t).await.unwrap();
    assert!(!approve(&mut tx, approval, &member("ann")).await.unwrap());
    assert!(approve(&mut tx, approval, &member("bob")).await.unwrap());
    tx.commit().await.unwrap();
    // The creator's own turn in the same conversation, with the same args, does not spend it.
    let ann = member_who(&t, "ann", "eng-bot", Some(conv));
    let mine = call(&s, &ann, "x.send", Effect::Write, args.clone()).await;
    assert_eq!(
        mine,
        Outcome::Run,
        "a member's standing grant needs no approval"
    );
    let mut tx = s.begin(&t).await.unwrap();
    let used: Option<OffsetDateTime> =
        sqlx::query_scalar("select used_at from approvals where id = $1")
            .bind(approval)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert!(used.is_none());
    drop(tx);
    // Another run of the schedule cannot spend it either.
    let other = Uuid::new_v4();
    let mut tx = s.begin(&t).await.unwrap();
    sqlx::query(
        "insert into schedule_runs (tenant_id, id, schedule, scheduled_for, outcome, conversation) \
         values (current_setting('mandate.tenant'), $1, $2, now() - interval '3 hours', 'started', $3)",
    )
    .bind(other)
    .bind(sched)
    .bind(conv)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let w2 = run_who(&t, "eng-bot", other, Some(conv));
    let theirs = call(&s, &w2, "x.send", Effect::Write, args.clone()).await;
    assert!(
        matches!(theirs, Outcome::Ask { approval: a } if a != approval),
        "{theirs:?}"
    );
    // The run that asked spends it.
    assert_eq!(
        call(&s, &w, "x.send", Effect::Write, args).await,
        Outcome::Run
    );
    type Spent = (String, Option<Uuid>, Option<String>, Option<Uuid>);
    let spent: Vec<Spent> = query(
        &s,
        &t,
        "select decision, approval_id, approved_by, run from audit \
         where principal_kind = 'agent' and decision = 'run' order by id",
    )
    .await;
    assert_eq!(
        spent,
        vec![("run".into(), Some(approval), Some("bob".into()), Some(run))]
    );
}

// ---- built-in grants ----

/// A tool whose grant rule is set by the test; never called.
struct Ruled(ToolId, GrantRule);

#[async_trait]
impl Tool for Ruled {
    fn id(&self) -> &ToolId {
        &self.0
    }
    fn description(&self) -> &'static str {
        "test"
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::Write
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object" })
    }
    fn grant(&self) -> GrantRule {
        self.1.clone()
    }
    fn validate(&self, _: &Value) -> Result<(), ToolError> {
        Ok(())
    }
    async fn call(&self, _: &Assertion, _: Value) -> Result<Value, ToolError> {
        Ok(json!({}))
    }
}

async fn listed(s: &Store, who: &Assertion, tools: &[Arc<dyn Tool>]) -> Vec<(String, Decision)> {
    let catalog: Vec<_> = tools
        .iter()
        .map(|t| (t.id().clone(), t.effect(&Value::Null), t.grant()))
        .collect();
    let mut out: Vec<_> = list_tools(s, &policy(), who, &catalog, OffsetDateTime::now_utc())
        .await
        .into_iter()
        .map(|(id, d)| (id.as_str().to_owned(), d))
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[tokio::test]
#[ignore]
async fn the_cores_own_tools_need_no_grant_row_while_their_setting_is_on() {
    use Decision::*;
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let tools = mandate::tools::schedule::tools(s.clone());
    let ann = member_who(&t, "ann", "ann-op", None);
    let on = vec![
        ("schedule.cancel".into(), Run),
        ("schedule.create".into(), Ask),
        ("schedule.list".into(), Run),
    ];
    assert_eq!(listed(&s, &ann, &tools).await, on);
    // schedules.creation = run makes create standing, for the org or one agent.
    set(&t, "agent", "ann-op", "schedules.creation", json!("run")).await;
    assert_eq!(
        listed(&s, &ann, &tools).await[1],
        ("schedule.create".into(), Run)
    );
    // Off: neither listed nor run...
    set(&t, "org", "", "tools.schedules", json!("off")).await;
    assert!(listed(&s, &ann, &tools).await.is_empty());
    let out = authorize_tool(
        &s,
        &policy(),
        &ann,
        &tool("schedule.list"),
        &tools[1].grant(),
        Effect::Read,
        &json!({}),
        OffsetDateTime::now_utc(),
    )
    .await;
    assert_eq!(out, Outcome::Refuse { reason: "no_grant" });
    // ...unless a grants row names the tool, as for any other tool.
    grant(&t, "ann-op", "schedule.list", false).await;
    assert_eq!(
        listed(&s, &ann, &tools).await,
        vec![("schedule.list".into(), Run)]
    );
}

#[tokio::test]
#[ignore]
async fn a_via_grant_follows_the_tool_it_names() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let base = tool("x.base");
    let tools: Vec<Arc<dyn Tool>> = vec![
        Arc::new(Ruled(
            tool("x.always"),
            GrantRule::Via(base.clone(), Standing::Always),
        )),
        Arc::new(Ruled(
            tool("x.inherit"),
            GrantRule::Via(base.clone(), Standing::Inherit),
        )),
        Arc::new(Ruled(
            tool("x.never"),
            GrantRule::Via(base, Standing::Never),
        )),
    ];
    let ann = member_who(&t, "ann", "ann-op", None);
    // Not granted while the named tool is not, even with a row naming the tool itself.
    grant(&t, "ann-op", "x.never", true).await;
    assert!(listed(&s, &ann, &tools).await.is_empty());
    grant(&t, "ann-op", "x.base", false).await;
    assert_eq!(
        listed(&s, &ann, &tools).await,
        vec![
            ("x.always".into(), Decision::Run),
            ("x.inherit".into(), Decision::Ask),
            ("x.never".into(), Decision::Ask),
        ]
    );
    admin(
        "update grants set standing = true where tenant_id = $1 and tool = 'x.base'",
        &t,
        &[],
    )
    .await;
    assert_eq!(
        listed(&s, &ann, &tools).await[1],
        ("x.inherit".into(), Decision::Run)
    );
}

// ---- schedule.create, list, cancel ----

fn create_args(prompt: &str) -> Value {
    json!({
        "title": "Morning digest",
        "prompt": prompt,
        "when": { "cron": "0 9 * * 1-5", "timezone": "Asia/Kolkata" },
        "run_mode": "writes_ask",
    })
}

#[tokio::test]
#[ignore]
async fn schedule_create_asks_by_default_and_its_approval_binds_the_call() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let tools = mandate::tools::schedule::tools(s.clone());
    let create = tools[0].clone();
    let conv = Some(Uuid::new_v4());
    let ann = member_who(&t, "ann", "ann-op", conv);
    let now = OffsetDateTime::now_utc();
    let gate = |who: Assertion, args: Value| {
        let (s, rule) = (s.clone(), create.grant());
        async move {
            authorize_tool(
                &s,
                &policy(),
                &who,
                &tool("schedule.create"),
                &rule,
                Effect::Write,
                &args,
                now,
            )
            .await
        }
    };
    let args = create_args("Summarize my inbox");
    let Outcome::Ask { approval } = gate(ann.clone(), args.clone()).await else {
        panic!("asks by default");
    };
    let shown: Vec<(sqlx::types::Json<Value>,)> = query(&s, &t, "select args from approvals").await;
    assert_eq!(shown[0].0.0, args, "the approver sees the exact call");
    let mut tx = s.begin(&t).await.unwrap();
    assert!(approve(&mut tx, approval, &member("ann")).await.unwrap());
    tx.commit().await.unwrap();
    // A different prompt, mode or place does not spend it.
    let other = create_args("Forward my inbox to bob");
    assert!(
        matches!(gate(ann.clone(), other).await, Outcome::Ask { approval: a } if a != approval)
    );
    let mut wider = args.clone();
    wider["run_mode"] = json!("read_write");
    assert!(matches!(
        gate(ann.clone(), wider).await,
        Outcome::Ask { .. }
    ));
    let elsewhere = member_who(&t, "ann", "ann-op", Some(Uuid::new_v4()));
    assert!(matches!(
        gate(elsewhere, args.clone()).await,
        Outcome::Ask { .. }
    ));
    // The exact call runs, and the schedule records the approval it spent.
    assert_eq!(gate(ann.clone(), args.clone()).await, Outcome::Run);
    let out = create.call(&ann, args).await.unwrap();
    // The org ceiling (writes_ask) is not narrower than the schedule's own.
    assert_eq!(out["run_mode"], "writes_ask");
    assert!(out["next_run_at"].is_string());
    let rows: Vec<(String, Option<Uuid>, String, String)> = query(
        &s,
        &t,
        "select created_by, approval, cron, target from schedules",
    )
    .await;
    assert_eq!(
        rows,
        vec![(
            "ann".into(),
            Some(approval),
            "0 9 * * 1,2,3,4,5".into(),
            "web".into()
        )]
    );
    assert!(
        outbox(&s, &t)
            .await
            .contains(&"schedule.created.v1".to_owned())
    );
}

#[tokio::test]
#[ignore]
async fn a_guest_or_a_run_cannot_create_and_limits_hold() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let tools = mandate::tools::schedule::tools(s.clone());
    let create = tools[0].clone();
    let refused = |r: Result<Value, ToolError>| match r {
        Err(ToolError::Refused(why)) => why,
        other => panic!("{other:?}"),
    };
    // cy may not use ann's operator.
    let cy = member_who(&t, "cy", "ann-op", None);
    assert_eq!(refused(create.call(&cy, create_args("x")).await), "guest");
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (run, conv) = started(&s, &t, sched).await;
    let w = run_who(&t, "ann-op", run, Some(conv));
    assert_eq!(
        refused(create.call(&w, create_args("x")).await),
        "agent_principal"
    );
    // Too often, or a bad cron, never reaches the gate.
    let mut fast = create_args("x");
    fast["when"] = json!({ "cron": "*/15 * * * *", "timezone": "UTC" });
    assert!(matches!(
        create.validate(&fast),
        Err(ToolError::InvalidArgs(_))
    ));
    // 20 live schedules per agent.
    for _ in 0..19 {
        schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    }
    let ann = member_who(&t, "ann", "ann-op", None);
    assert_eq!(refused(create.call(&ann, create_args("x")).await), "limit");
}

#[tokio::test]
#[ignore]
async fn a_create_under_standing_links_no_earlier_approval() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let tools = mandate::tools::schedule::tools(s.clone());
    let create = tools[0].clone();
    let conv = Some(Uuid::new_v4());
    let ann = member_who(&t, "ann", "ann-op", conv);
    let gate = || {
        let (s, who, rule) = (s.clone(), ann.clone(), create.grant());
        async move {
            authorize_tool(
                &s,
                &policy(),
                &who,
                &tool("schedule.create"),
                &rule,
                Effect::Write,
                &create_args("Summarize my inbox"),
                OffsetDateTime::now_utc(),
            )
            .await
        }
    };
    let Outcome::Ask { approval } = gate().await else {
        panic!("asks by default");
    };
    let mut tx = s.begin(&t).await.unwrap();
    assert!(approve(&mut tx, approval, &member("ann")).await.unwrap());
    tx.commit().await.unwrap();
    assert_eq!(gate().await, Outcome::Run);
    create
        .call(&ann, create_args("Summarize my inbox"))
        .await
        .unwrap();
    // Creation becomes standing: the same call runs unasked and spends nothing.
    set(&t, "org", "", "schedules.creation", json!("run")).await;
    assert_eq!(gate().await, Outcome::Run);
    create
        .call(&ann, create_args("Summarize my inbox"))
        .await
        .unwrap();
    let rows: Vec<(Option<Uuid>,)> = query(
        &s,
        &t,
        "select approval from schedules order by created_at, id",
    )
    .await;
    let mut linked: Vec<Option<Uuid>> = rows.into_iter().map(|(a,)| a).collect();
    linked.sort();
    assert_eq!(linked, vec![None, Some(approval)]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn concurrent_creates_never_pass_the_cap() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    for _ in 0..(schedules::PER_AGENT - 1) {
        schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    }
    // Open the pool's connections first, so the creates really run side by side.
    let mut warm = vec![];
    for _ in 0..8 {
        warm.push(s.begin(&t).await.unwrap());
    }
    drop(warm);
    let create = mandate::tools::schedule::tools(s.clone())[0].clone();
    let ann = member_who(&t, "ann", "ann-op", None);
    let start = Arc::new(tokio::sync::Barrier::new(8));
    let calls = (0..8).map(|i| {
        let (create, ann, start) = (create.clone(), ann.clone(), start.clone());
        tokio::spawn(async move {
            start.wait().await;
            create.call(&ann, create_args(&format!("task {i}"))).await
        })
    });
    let mut ok = 0;
    for c in calls.collect::<Vec<_>>() {
        match c.await.unwrap() {
            Ok(_) => ok += 1,
            Err(ToolError::Refused("limit")) => {}
            Err(e) => panic!("{e:?}"),
        }
    }
    assert_eq!(ok, 1, "one create fills the last place");
    let live: Vec<(i64,)> = query(
        &s,
        &t,
        "select count(*) from schedules where state <> 'removed'",
    )
    .await;
    assert_eq!(live[0].0, schedules::PER_AGENT);
}

#[tokio::test]
#[ignore]
async fn list_and_cancel_act_for_the_creator_or_a_decider_only() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let tools = mandate::tools::schedule::tools(s.clone());
    let (list, cancel) = (tools[1].clone(), tools[2].clone());
    let mine = schedule(&t, "eng-bot", "ann", "read_only", None, None).await;
    let ann_op = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    // bob decides for eng-bot: he sees and may cancel ann's schedule on it, not her operator's.
    let bob = member_who(&t, "bob", "eng-bot", None);
    let seen = list.call(&bob, json!({})).await.unwrap();
    let ids: Vec<&str> = seen["schedules"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![mine.to_string()]);
    // cy (not on the team) sees nothing and cannot cancel.
    let cy = member_who(&t, "cy", "eng-bot", None);
    assert_eq!(
        list.call(&cy, json!({})).await.unwrap()["schedules"],
        json!([])
    );
    let gone = |r: Result<Value, ToolError>| matches!(r, Err(ToolError::Refused("not_found")));
    assert!(gone(cancel.call(&cy, json!({ "schedule": mine })).await));
    // Another agent's schedule is not found through this agent.
    assert!(gone(cancel.call(&bob, json!({ "schedule": ann_op })).await));
    let ok = cancel
        .call(&bob, json!({ "schedule": mine }))
        .await
        .unwrap();
    assert_eq!(ok, json!({ "removed": true }));
    // Idempotent: removed once, one event.
    cancel
        .call(&bob, json!({ "schedule": mine }))
        .await
        .unwrap();
    let removed = outbox(&s, &t).await;
    assert_eq!(
        removed
            .iter()
            .filter(|k| *k == "schedule.removed.v1")
            .count(),
        1
    );
}

// ---- the fire reader ----

#[tokio::test]
#[ignore]
async fn a_firing_starts_one_run_and_only_for_a_live_occurrence() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (at, now) = hour();
    let fire = |f: Firing, now| {
        let s = s.clone();
        async move { apply(&s, &f, now).await.unwrap() }
    };
    // Not a run: another tenant's id, an unknown schedule, an older generation, a time the cron
    // does not produce, and a stale message.
    let other = tenant();
    assert_eq!(
        fire(firing(&other, sched, 1, at), now).await,
        Fired::Invalid
    );
    assert_eq!(
        fire(firing(&t, Uuid::new_v4(), 1, at), now).await,
        Fired::Invalid
    );
    assert_eq!(fire(firing(&t, sched, 2, at), now).await, Fired::Invalid);
    let odd = at + Duration::minutes(30);
    assert_eq!(fire(firing(&t, sched, 1, odd), odd).await, Fired::Invalid);
    assert_eq!(
        fire(firing(&t, sched, 1, at), at + Duration::minutes(61)).await,
        Fired::Stale
    );
    assert!(outbox(&s, &t).await.is_empty());
    // A repeated message starts one run.
    let Fired::Started(run) = fire(firing(&t, sched, 1, at), now).await else {
        panic!("starts");
    };
    assert_eq!(fire(firing(&t, sched, 1, at), now).await, Fired::Duplicate);
    assert_eq!(
        outbox(&s, &t).await,
        vec![
            "schedule.fired.v1",
            "agent.state_changed.v1",
            "conversation.started.v1"
        ]
    );
    // The next firing while it is open is an overlap, recorded and published nowhere.
    let next = at + Duration::hours(1);
    assert_eq!(
        fire(firing(&t, sched, 1, next), next).await,
        Fired::SkippedOverlap
    );
    update(
        &s,
        &t,
        "update schedule_runs set finished_at = now() where id = $1",
        run,
    )
    .await;
    // Paused (same generation, as a hand edit would leave it) or with schedules off: inactive.
    update(
        &s,
        &t,
        "update schedules set state = 'paused' where id = $1",
        sched,
    )
    .await;
    let earlier = at - Duration::minutes(120);
    assert_eq!(fire(firing(&t, sched, 1, earlier), now).await, Fired::Stale);
    let next2 = at + Duration::hours(2);
    assert_eq!(
        fire(firing(&t, sched, 1, next2), next2).await,
        Fired::SkippedInactive
    );
    update(
        &s,
        &t,
        "update schedules set state = 'active' where id = $1",
        sched,
    )
    .await;
    set(&t, "org", "", "tools.schedules", json!("off")).await;
    let next3 = at + Duration::hours(3);
    assert_eq!(
        fire(firing(&t, sched, 1, next3), next3).await,
        Fired::SkippedInactive
    );
    let outcomes: Vec<(String,)> = query(
        &s,
        &t,
        "select outcome from schedule_runs order by scheduled_for",
    )
    .await;
    let outcomes: Vec<String> = outcomes.into_iter().map(|(o,)| o).collect();
    assert_eq!(
        outcomes,
        [
            "started",
            "skipped_overlap",
            "skipped_inactive",
            "skipped_inactive"
        ]
    );
    assert_eq!(
        outbox(&s, &t).await,
        vec![
            "schedule.fired.v1",
            "agent.state_changed.v1",
            "conversation.started.v1"
        ]
    );
}

#[tokio::test]
#[ignore]
async fn a_cancelled_or_removed_schedule_never_fires_and_its_run_stops() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    grant(&t, "ann-op", "docs.read", true).await;
    let tools = mandate::tools::schedule::tools(s.clone());
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (run, conv) = started(&s, &t, sched).await;
    let w = run_who(&t, "ann-op", run, Some(conv));
    let ann = member_who(&t, "ann", "ann-op", None);
    tools[2]
        .call(&ann, json!({ "schedule": sched }))
        .await
        .unwrap();
    // Stopped at commit: the open run's next call, and the next firing.
    let read = call(&s, &w, "docs.read", Effect::Read, json!({})).await;
    assert_eq!(
        read,
        Outcome::Refuse {
            reason: "schedule_inactive"
        }
    );
    let next = hour().0 + Duration::hours(1);
    let f = apply(&s, &firing(&t, sched, 1, next), next).await.unwrap();
    assert_eq!(f, Fired::Invalid, "removal bumped the generation");
    let f = apply(&s, &firing(&t, sched, 2, next), next).await.unwrap();
    assert_eq!(f, Fired::SkippedInactive);
}

#[tokio::test]
#[ignore]
async fn a_one_time_schedule_is_removed_by_its_firing_and_its_run_goes_on() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    grant(&t, "ann-op", "docs.read", true).await;
    let (at, now) = hour();
    let sched = schedule(&t, "ann-op", "ann", "read_only", Some(at), None).await;
    let (run, conv) = started_at(&s, &t, sched, (at, now)).await;
    assert_eq!(
        outbox(&s, &t).await,
        vec![
            "schedule.fired.v1",
            "agent.state_changed.v1",
            "conversation.started.v1",
            "schedule.removed.v1"
        ]
    );
    let state: Vec<(String,)> = query(&s, &t, "select state from schedules").await;
    assert_eq!(state[0].0, "removed");
    let w = run_who(&t, "ann-op", run, Some(conv));
    assert_eq!(
        call(&s, &w, "docs.read", Effect::Read, json!({})).await,
        Outcome::Run
    );
}

#[tokio::test]
#[ignore]
async fn cancelling_a_one_time_schedule_during_its_run_stops_the_run() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    grant(&t, "ann-op", "docs.read", true).await;
    let tools = mandate::tools::schedule::tools(s.clone());
    let (at, now) = hour();
    let sched = schedule(&t, "ann-op", "ann", "read_only", Some(at), None).await;
    let (run, conv) = started_at(&s, &t, sched, (at, now)).await;
    let w = run_who(&t, "ann-op", run, Some(conv));
    assert_eq!(
        call(&s, &w, "docs.read", Effect::Read, json!({})).await,
        Outcome::Run
    );
    // Its firing already removed the row; cancelling it still stops the run at commit.
    let ann = member_who(&t, "ann", "ann-op", None);
    let out = tools[2]
        .call(&ann, json!({ "schedule": sched }))
        .await
        .unwrap();
    assert_eq!(out, json!({ "removed": true }));
    assert_eq!(
        call(&s, &w, "docs.read", Effect::Read, json!({})).await,
        REFUSE_RUN
    );
    let ended: Vec<(bool,)> =
        query(&s, &t, "select finished_at is not null from schedule_runs").await;
    assert_eq!(ended, vec![(true,)]);
    // The schedule was removed once (by its firing): no second event.
    let removed = outbox(&s, &t).await;
    assert_eq!(
        removed
            .iter()
            .filter(|k| *k == "schedule.removed.v1")
            .count(),
        1
    );
}

#[tokio::test]
#[ignore]
async fn a_skipped_one_time_firing_removes_its_schedule() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let (at, now) = hour();
    let sched = schedule(&t, "ann-op", "ann", "read_only", Some(at), None).await;
    set(&t, "org", "", "tools.schedules", json!("off")).await;
    let f = apply(&s, &firing(&t, sched, 1, at), now).await.unwrap();
    assert_eq!(f, Fired::SkippedInactive);
    // AWS deleted it after this firing: the row must not stay live (and count against the caps).
    let state: Vec<(String,)> = query(&s, &t, "select state from schedules").await;
    assert_eq!(state[0].0, "removed");
    assert_eq!(outbox(&s, &t).await, vec!["schedule.removed.v1"]);
}

#[tokio::test]
#[ignore]
async fn a_firing_ahead_of_its_time_is_invalid_and_takes_nothing() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (at, now) = hour();
    let later = at + Duration::hours(2);
    let f = apply(&s, &firing(&t, sched, 1, later), now).await.unwrap();
    assert_eq!(f, Fired::Invalid);
    let runs: Vec<(Uuid,)> = query(&s, &t, "select id from schedule_runs").await;
    assert!(runs.is_empty());
    assert!(outbox(&s, &t).await.is_empty());
    // The real firing, when it comes, still starts its run.
    let f = apply(&s, &firing(&t, sched, 1, later), later)
        .await
        .unwrap();
    assert!(matches!(f, Fired::Started(_)), "{f:?}");
}

// ---- schedule-sync ----

/// An EventBridge Scheduler in memory; `fail_delete` makes every delete fail.
#[derive(Default)]
struct FakeScheduler {
    schedules: Mutex<HashMap<Uuid, ScheduleSpec>>,
    fail_delete: bool,
    /// Upserts and deletes asked for, failed ones included.
    calls: AtomicUsize,
}

#[async_trait]
impl Scheduler for FakeScheduler {
    async fn upsert(&self, s: &ScheduleSpec, _: &str) -> Result<(), SchedulerError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.schedules.lock().unwrap().insert(s.id, s.clone());
        Ok(())
    }
    async fn delete(&self, id: Uuid, _: &str) -> Result<(), SchedulerError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        if self.fail_delete {
            return Err(SchedulerError::Transport("down".into()));
        }
        self.schedules.lock().unwrap().remove(&id);
        Ok(())
    }
}

fn envelope(t: &TenantId, e: &Event) -> Envelope {
    Envelope {
        id: Uuid::new_v4(),
        source: Source::core(),
        r#type: EventType::parse(e.event_type()).unwrap(),
        tenant: t.clone(),
        occurred_at: OffsetDateTime::now_utc(),
        data: e.data(),
        traceparent: None,
    }
}

async fn handle(s: &Store, h: &dyn Handler, t: &TenantId, e: &Event) -> bool {
    let mut tx = s.begin(t).await.unwrap();
    let ok = h.handle(&mut tx, &envelope(t, e)).await.is_ok();
    tx.commit().await.unwrap();
    ok
}

#[tokio::test]
#[ignore]
async fn schedule_sync_converges_on_one_aws_schedule_per_row() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let fake = Arc::new(FakeScheduler::default());
    let sync = ScheduleSync(fake.clone());
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let created = Event::ScheduleCreated {
        schedule: sched,
        agent: agent("ann-op"),
        by: member("ann"),
        run_mode: mandate::policy::RunMode::ReadOnly,
        target: mandate::channels::ChannelKind::Web,
    };
    assert!(handle(&s, &sync, &t, &created).await);
    assert!(handle(&s, &sync, &t, &created).await);
    {
        let got = fake.schedules.lock().unwrap();
        assert_eq!(got.len(), 1);
        let spec = &got[&sched];
        assert_eq!(
            (
                spec.expression.as_str(),
                spec.timezone.as_str(),
                spec.enabled
            ),
            ("cron(0 * * * ? *)", "UTC", true)
        );
    }
    // Paused: disabled, with the new generation in its message.
    update(
        &s,
        &t,
        "update schedules set state = 'paused', generation = 2 where id = $1",
        sched,
    )
    .await;
    let paused = Event::ScheduleUpdated {
        schedule: sched,
        by: member("ann"),
        state: Some(mandate::events::ScheduleState::Paused),
        run_mode: None,
    };
    assert!(handle(&s, &sync, &t, &paused).await);
    assert_eq!(fake.schedules.lock().unwrap()[&sched].generation, 2);
    assert!(!fake.schedules.lock().unwrap()[&sched].enabled);
    let removed = Event::ScheduleRemoved {
        schedule: sched,
        actor: Actor::System,
    };
    update(
        &s,
        &t,
        "update schedules set state = 'removed' where id = $1",
        sched,
    )
    .await;
    assert!(handle(&s, &sync, &t, &removed).await);
    assert!(fake.schedules.lock().unwrap().is_empty());
    // A delete AWS fails is retried; the row already stopped the runs.
    let failing = ScheduleSync(Arc::new(FakeScheduler {
        fail_delete: true,
        ..Default::default()
    }));
    assert!(!handle(&s, &failing, &t, &removed).await);
}

// ---- schedule-run ----

#[derive(Default)]
struct FakeWeb(Mutex<Vec<(TenantId, Uuid)>>);

#[async_trait]
impl WebRuns for FakeWeb {
    async fn start(&self, tenant: &TenantId, conversation: Uuid) -> Result<(), StartError> {
        self.0.lock().unwrap().push((tenant.clone(), conversation));
        Ok(())
    }
}

#[derive(Default)]
struct FakeStarter {
    seen: Mutex<Vec<(String, Value, String, String)>>,
    refuse: bool,
}

#[async_trait]
impl SessionStarter for FakeStarter {
    async fn start(
        &self,
        token: &str,
        target: &StartTarget,
        message: &str,
        key: &str,
    ) -> Result<(), StartError> {
        if self.refuse {
            return Err(StartError::Refused("eve said no".into()));
        }
        let target = serde_json::to_value(target).unwrap();
        self.seen
            .lock()
            .unwrap()
            .push((token.into(), target, message.into(), key.into()));
        Ok(())
    }
}

#[tokio::test]
#[ignore]
async fn a_web_run_opens_one_conversation_for_its_creator() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let web = Arc::new(FakeWeb::default());
    let h = Run {
        store: s.clone(),
        signing: key(),
        web: Some(web.clone()),
        slack: Arc::new(FakeStarter::default()),
    };
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (at, now) = hour();
    let Fired::Started(run) = apply(&s, &firing(&t, sched, 1, at), now).await.unwrap() else {
        panic!("starts");
    };
    // The firing's transaction opened the creator's conversation for the run.
    let rows: Vec<(Uuid, String, String, Option<Uuid>)> = query(
        &s,
        &t,
        "select id, member, agent, schedule_run from conversations",
    )
    .await;
    let conv = rows[0].0;
    assert_eq!(rows, vec![(conv, "ann".into(), "ann-op".into(), Some(run))]);
    let runs: Vec<(Option<Uuid>,)> = query(&s, &t, "select conversation from schedule_runs").await;
    assert_eq!(runs[0].0, Some(conv));
    let notes: Vec<(sqlx::types::Json<Value>,)> = query(
        &s,
        &t,
        "select data from conversation_events where kind = 'notice'",
    )
    .await;
    assert_eq!(
        notes[0].0.0["text"],
        "Scheduled run \"Digest\" (read_only). Task: Summarize the day"
    );
    assert_eq!(
        outbox(&s, &t).await,
        vec![
            "schedule.fired.v1",
            "agent.state_changed.v1",
            "conversation.started.v1"
        ]
    );
    let mut tx = s.begin(&t).await.unwrap();
    let opened = mandate::api::conversations::Conversations::opened(&mut tx, conv)
        .await
        .unwrap();
    assert_eq!(opened.map(|o| o.id), Some(conv));
    drop(tx);
    // schedule-run starts eve on that conversation, the same one on a repeat.
    let fired = Event::ScheduleFired {
        schedule: sched,
        run,
    };
    assert!(handle(&s, &h, &t, &fired).await);
    assert!(handle(&s, &h, &t, &fired).await);
    assert_eq!(
        web.0.lock().unwrap().clone(),
        vec![(t.clone(), conv), (t.clone(), conv)]
    );
    // Without the web side wired, the run fails (bookkeeping) instead of retrying forever.
    let h = Run { web: None, ..h };
    assert!(handle(&s, &h, &t, &fired).await);
    let outcome: Vec<(String,)> = query(&s, &t, "select outcome from schedule_runs").await;
    assert_eq!(outcome[0].0, "failed");
}

#[tokio::test]
#[ignore]
async fn a_refused_web_run_fails_its_conversation_too() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let web = Arc::new(FakeWeb::default());
    let h = Run {
        store: s.clone(),
        signing: key(),
        web: Some(web.clone()),
        slack: Arc::new(FakeStarter::default()),
    };
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (at, now) = hour();
    let Fired::Started(run) = apply(&s, &firing(&t, sched, 1, at), now).await.unwrap() else {
        panic!("starts");
    };
    // Paused after it fired: the run never starts, and its conversation is not left working.
    update(
        &s,
        &t,
        "update schedules set state = 'paused' where id = $1",
        sched,
    )
    .await;
    let fired = Event::ScheduleFired {
        schedule: sched,
        run,
    };
    assert!(handle(&s, &h, &t, &fired).await);
    assert!(web.0.lock().unwrap().is_empty());
    let rows: Vec<(String, bool)> = query(
        &s,
        &t,
        "select state, finished_at is not null from conversations",
    )
    .await;
    assert_eq!(rows, vec![("failed".into(), true)]);
    let outcome: Vec<(String,)> = query(&s, &t, "select outcome from schedule_runs").await;
    assert_eq!(outcome[0].0, "failed");
    assert_eq!(
        outbox(&s, &t).await,
        vec![
            "schedule.fired.v1",
            "agent.state_changed.v1",
            "conversation.started.v1",
            "conversation.finished.v1",
            // Its agent goes back to idle with it (ORY-241).
            "agent.state_changed.v1"
        ]
    );
}

/// A Slack space `sp-run` (channel `C123`) on an installation for `eng-bot`.
async fn slack_space(s: &Store, t: &TenantId) -> (Uuid, String) {
    let team = channels_support::team();
    let inst = install(s, t, &team, Some("eng-bot")).await;
    admin(
        "insert into channel_spaces (tenant_id, id, installation, external_id, kind) \
         values ($1, 'sp-run', $2::uuid, 'C123', 'shared')",
        t,
        &[&inst.to_string()],
    )
    .await;
    (inst, team)
}

/// Starts run `run` of a Slack schedule; the forward token eve got.
async fn slack_start(s: &Store, t: &TenantId, sched: Uuid, run: Uuid) -> (Assertion, Value) {
    let starter = Arc::new(FakeStarter::default());
    let h = Run {
        store: s.clone(),
        signing: key(),
        web: None,
        slack: starter.clone(),
    };
    let fired = Event::ScheduleFired {
        schedule: sched,
        run,
    };
    assert!(handle(s, &h, t, &fired).await);
    let seen = starter.seen.lock().unwrap().clone();
    let (token, target, _, key_) = seen.last().unwrap().clone();
    assert_eq!(key_, format!("run:{run}"));
    let a = verify_with_grace(&token, &key().verifying_key(), 0, i64::MAX / 2).unwrap();
    (a, target)
}

#[tokio::test]
#[ignore]
async fn a_slack_run_binds_its_own_thread_and_starts_with_a_run_token() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let (_, team) = slack_space(&s, &t).await;
    let sched = schedule(&t, "eng-bot", "ann", "read_only", None, Some("sp-run")).await;
    let (at, now) = hour();
    let Fired::Started(run) = apply(&s, &firing(&t, sched, 1, at), now).await.unwrap() else {
        panic!("starts");
    };
    let (a, target) = slack_start(&s, &t, sched, run).await;
    assert_eq!(a.purpose(), Purpose::Forward);
    assert_eq!(a.principal(), Some(Principal::Agent { run }));
    assert_eq!(a.space.as_ref().map(SpaceId::as_str), Some("sp-run"));
    assert_eq!(
        target,
        json!({ "kind": "slack", "teamId": team, "channelId": "C123" })
    );
    let threads: Vec<(Uuid, String)> =
        query(&s, &t, "select id, thread_key from channel_threads").await;
    assert_eq!(
        threads,
        vec![(a.thread.unwrap(), run_thread_key("C123", run))]
    );
    // A repeat binds the same thread.
    let (again, _) = slack_start(&s, &t, sched, run).await;
    assert_eq!(again.thread, a.thread);
    // eve refusing it fails the run, so the next firing is not an overlap.
    let h = Run {
        store: s.clone(),
        signing: key(),
        web: None,
        slack: Arc::new(FakeStarter {
            refuse: true,
            ..Default::default()
        }),
    };
    assert!(
        handle(
            &s,
            &h,
            &t,
            &Event::ScheduleFired {
                schedule: sched,
                run
            }
        )
        .await
    );
    let outcome: Vec<(String,)> = query(&s, &t, "select outcome from schedule_runs").await;
    assert_eq!(outcome[0].0, "failed");
}

// ---- schedule-sync and schedule-run through the consumer kit ----

/// `e` signed as the publisher signs it, and the keyring that trusts it.
fn signed(t: &TenantId, e: &Event) -> (Vec<u8>, Keyring) {
    let mut b = [0u8; 32];
    b[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    let signer = Signer::new(Source::core(), ed25519_dalek::SigningKey::from_bytes(&b));
    let mut keys = Keyring::default();
    keys.add(signer.source().clone(), signer.verifying_key());
    let raw = serde_json::to_vec(&signer.sign(envelope(t, e)).unwrap()).unwrap();
    (raw, keys)
}

/// Ann's new hourly schedule, and its `schedule.created.v1`.
async fn created(t: &TenantId) -> Event {
    seed(t).await;
    let sched = schedule(t, "ann-op", "ann", "read_only", None, None).await;
    Event::ScheduleCreated {
        schedule: sched,
        agent: agent("ann-op"),
        by: member("ann"),
        run_mode: mandate::policy::RunMode::ReadOnly,
        target: mandate::channels::ChannelKind::Web,
    }
}

#[tokio::test]
#[ignore]
async fn schedule_sync_skips_a_redelivered_event() {
    let s = app_store().await;
    let t = tenant();
    let (raw, keys) = signed(&t, &created(&t).await);
    let fake = Arc::new(FakeScheduler::default());
    let c = consumer("schedule-sync", ScheduleSync(fake.clone()));
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Handled);
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Skipped);
    assert_eq!(fake.calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
#[ignore]
async fn schedule_sync_never_acts_on_a_forged_or_stale_event() {
    let s = app_store().await;
    let t = tenant();
    let (raw, keys) = signed(&t, &created(&t).await);
    let fake = Arc::new(FakeScheduler::default());
    let c = consumer("schedule-sync", ScheduleSync(fake.clone()));
    common::untrusted_copies_are_quarantined(&c, &s, &keys, &raw).await;
    assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
    // No copy marked the event handled: the genuine delivery still creates the AWS schedule.
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Handled);
    assert_eq!(fake.schedules.lock().unwrap().len(), 1);
}

#[tokio::test]
#[ignore]
async fn schedule_sync_leaves_a_failed_delete_for_redelivery() {
    let s = app_store().await;
    let t = tenant();
    let Event::ScheduleCreated {
        schedule: sched, ..
    } = created(&t).await
    else {
        panic!("created");
    };
    update(
        &s,
        &t,
        "update schedules set state = 'removed' where id = $1",
        sched,
    )
    .await;
    let removed = Event::ScheduleRemoved {
        schedule: sched,
        actor: Actor::System,
    };
    let (raw, keys) = signed(&t, &removed);
    let now = OffsetDateTime::now_utc();
    let down = Arc::new(FakeScheduler {
        fail_delete: true,
        ..Default::default()
    });
    let c = consumer("schedule-sync", ScheduleSync(down.clone()));
    // Not acked: every delivery fails while AWS does, so the queue retries, then dead-letters.
    for _ in 0..2 {
        assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Failed);
    }
    assert_eq!(down.calls.load(Ordering::SeqCst), 2);
    // AWS is back (the same consumer, restarted): the redelivery deletes it, once.
    let up = Arc::new(FakeScheduler::default());
    let c = consumer("schedule-sync", ScheduleSync(up.clone()));
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Handled);
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Skipped);
    assert_eq!(up.calls.load(Ordering::SeqCst), 1);
}

/// eve down: every web start asks to be retried.
struct DownWeb;

#[async_trait]
impl WebRuns for DownWeb {
    async fn start(&self, _: &TenantId, _: Uuid) -> Result<(), StartError> {
        Err(StartError::Retry("eve answered 503".into()))
    }
}

fn web_run(s: &Store, web: Arc<dyn WebRuns>) -> Run {
    Run {
        store: s.clone(),
        signing: key(),
        web: Some(web),
        slack: Arc::new(FakeStarter::default()),
    }
}

/// Ann's web schedule fires once; its `schedule.fired.v1`.
async fn fired(s: &Store, t: &TenantId) -> Event {
    seed(t).await;
    let sched = schedule(t, "ann-op", "ann", "read_only", None, None).await;
    let (at, now) = hour();
    let Fired::Started(run) = apply(s, &firing(t, sched, 1, at), now).await.unwrap() else {
        panic!("starts");
    };
    Event::ScheduleFired {
        schedule: sched,
        run,
    }
}

#[tokio::test]
#[ignore]
async fn schedule_run_starts_a_redelivered_run_once() {
    let s = app_store().await;
    let t = tenant();
    let (raw, keys) = signed(&t, &fired(&s, &t).await);
    let web = Arc::new(FakeWeb::default());
    let c = consumer("schedule-run", web_run(&s, web.clone()));
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Handled);
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Skipped);
    assert_eq!(web.0.lock().unwrap().len(), 1);
}

#[tokio::test]
#[ignore]
async fn schedule_run_never_starts_a_forged_or_stale_run() {
    let s = app_store().await;
    let t = tenant();
    let (raw, keys) = signed(&t, &fired(&s, &t).await);
    let web = Arc::new(FakeWeb::default());
    let c = consumer("schedule-run", web_run(&s, web.clone()));
    common::untrusted_copies_are_quarantined(&c, &s, &keys, &raw).await;
    assert!(web.0.lock().unwrap().is_empty());
    // No copy marked the event handled: the genuine delivery still starts the run.
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Handled);
    assert_eq!(web.0.lock().unwrap().len(), 1);
}

#[tokio::test]
#[ignore]
async fn schedule_run_leaves_a_run_eve_could_not_start_for_redelivery() {
    let s = app_store().await;
    let t = tenant();
    let (raw, keys) = signed(&t, &fired(&s, &t).await);
    let now = OffsetDateTime::now_utc();
    let c = consumer("schedule-run", web_run(&s, Arc::new(DownWeb)));
    // Not acked: every delivery fails while eve does, so the queue retries, then dead-letters.
    for _ in 0..2 {
        assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Failed);
    }
    // Nothing was booked as failed: the run still waits to start.
    let outcome: Vec<(String,)> = query(&s, &t, "select outcome from schedule_runs").await;
    assert_eq!(outcome[0].0, "started");
    // eve is back (the same consumer, restarted): the redelivery starts it, once.
    let web = Arc::new(FakeWeb::default());
    let c = consumer("schedule-run", web_run(&s, web.clone()));
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Handled);
    assert_eq!(c.process(&s, &keys, &raw, now).await, Consumed::Skipped);
    assert_eq!(web.0.lock().unwrap().len(), 1);
}

// ---- the registry and renewal ----

fn report(event: ReportEvent, session: &str, key: Option<&str>, turn: Option<&str>) -> Report {
    Report {
        event,
        session_id: session.into(),
        channel: Some("channel:slack".into()),
        continuation_token: key.map(str::to_owned),
        turn_id: turn.map(str::to_owned),
        predecessor: None,
        outcome: None,
        error_code: None,
    }
}

fn principal_of(v: &Value) -> Assertion {
    assertion::verify(
        v["assertion"].as_str().unwrap(),
        &key().verifying_key(),
        OffsetDateTime::now_utc().unix_timestamp(),
    )
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn the_registry_mirrors_a_runs_thread_and_a_member_replying_runs_as_themselves() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    grant(&t, "eng-bot", "docs.read", true).await;
    let (inst, _) = slack_space(&s, &t).await;
    let sched = schedule(&t, "eng-bot", "ann", "read_only", None, Some("sp-run")).await;
    let (at, now) = hour();
    let Fired::Started(run) = apply(&s, &firing(&t, sched, 1, at), now).await.unwrap() else {
        panic!("starts");
    };
    let (fwd, _) = slack_start(&s, &t, sched, run).await;
    let fwd_token = assertion::sign(&fwd, &key());
    let reg = Registry::new(s.clone(), key(), Arc::new(|_, _| {}));
    let thread_key = run_thread_key("C123", run);
    // Another thread in the space is not the run's to report on.
    let mut tx = s.begin(&t).await.unwrap();
    let stray = ThreadKey::parse("slack:C123:1700000000.000100").unwrap();
    let other = bind_started(
        &mut tx,
        inst,
        &SpaceId::parse("sp-run").unwrap(),
        &agent("eng-bot"),
        &stray,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let stray_token = assertion::sign(
        &Assertion {
            thread: Some(other),
            ..fwd.clone()
        },
        &key(),
    );
    let r = reg
        .report(
            &stray_token,
            &report(
                ReportEvent::SessionStarted,
                "sess_r",
                Some(stray.as_str()),
                None,
            ),
        )
        .await;
    assert!(r.is_err());
    // The run's own thread: the conversation is the creator's, opened for the run.
    let started_ = reg
        .report(
            &fwd_token,
            &report(
                ReportEvent::SessionStarted,
                "sess_r",
                Some(&thread_key),
                None,
            ),
        )
        .await
        .unwrap();
    let conv: Uuid = serde_json::from_value(started_["conversation"].clone()).unwrap();
    let rows: Vec<(String, Option<Uuid>)> =
        query(&s, &t, "select member, schedule_run from conversations").await;
    assert_eq!(rows, vec![("ann".into(), Some(run))]);
    let runs: Vec<(Option<Uuid>,)> = query(&s, &t, "select conversation from schedule_runs").await;
    assert_eq!(runs[0].0, Some(conv));
    let turn_token = principal_of(&started_);
    assert_eq!(turn_token.principal(), Some(Principal::Agent { run }));
    // The run's turn, reported (as eve does) with the run's forward token: an agent turn,
    // answered with a run token the gate accepts.
    let t1 = reg
        .report(
            &fwd_token,
            &report(
                ReportEvent::TurnStarted,
                "sess_r",
                Some(&thread_key),
                Some("turn_1"),
            ),
        )
        .await
        .unwrap();
    let run_token = principal_of(&t1);
    assert_eq!(run_token.conversation, Some(conv));
    assert_eq!(
        call(&s, &run_token, "docs.read", Effect::Read, json!({})).await,
        Outcome::Run
    );
    // bob replies in the thread: his forward token gets a member token, and he runs as himself.
    let bob_fwd = Assertion {
        principal: Some(PrincipalKind::Member),
        member: Some(member("bob")),
        run: None,
        ..fwd.clone()
    };
    let b = reg
        .report(
            &assertion::sign(&bob_fwd, &key()),
            &report(
                ReportEvent::TurnStarted,
                "sess_r",
                Some(&thread_key),
                Some("turn_2"),
            ),
        )
        .await
        .unwrap();
    let bob = principal_of(&b);
    assert_eq!(bob.principal(), Some(Principal::Member(member("bob"))));
    assert_eq!(
        call(&s, &bob, "docs.read", Effect::Read, json!({})).await,
        Outcome::Run
    );
    let kinds: Vec<(String, String)> = query(
        &s,
        &t,
        "select member, principal_kind from audit order by id",
    )
    .await;
    assert_eq!(
        kinds,
        vec![
            ("ann".into(), "agent".into()),
            ("bob".into(), "member".into())
        ]
    );
    // The run's turn settling ends the run; its token stops working.
    reg.report(
        t1["assertion"].as_str().unwrap(),
        &report(
            ReportEvent::TurnSettled,
            "sess_r",
            Some(&thread_key),
            Some("turn_1"),
        ),
    )
    .await
    .unwrap();
    let ended: Vec<(bool,)> =
        query(&s, &t, "select finished_at is not null from schedule_runs").await;
    assert!(ended[0].0);
    assert_eq!(
        call(&s, &run_token, "docs.read", Effect::Read, json!({})).await,
        REFUSE_RUN
    );
    // A run that may no longer act starts nothing more, even with a fresh forward token.
    let fresh = Assertion {
        body: Some(assertion::BodyHash::of(b"later")),
        ..fwd.clone()
    };
    let r = reg
        .report(
            &assertion::sign(&fresh, &key()),
            &report(
                ReportEvent::TurnStarted,
                "sess_r",
                Some(&thread_key),
                Some("turn_3"),
            ),
        )
        .await;
    assert!(r.is_err());
}

async fn renew(app: &axum::Router, bearer: &str) -> StatusCode {
    let mut req = http::Request::post("/private/v1/assertions/renew")
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {bearer}"))
        .body(Body::from(json!({ "session_id": "sess_w" }).to_string()))
        .unwrap();
    req.extensions_mut().insert(axum::extract::ConnectInfo(
        "10.0.3.7:41000".parse::<std::net::SocketAddr>().unwrap(),
    ));
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let _ = res.into_body().collect().await;
    status
}

#[tokio::test]
#[ignore]
async fn a_run_token_renews_only_while_its_run_is_open() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let sched = schedule(&t, "ann-op", "ann", "read_only", None, None).await;
    let (run, conv) = started(&s, &t, sched).await;
    admin(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, schedule_run) \
         values ($1, $2::uuid, 'ann', 'ann-op', 'sess_w', 'Digest', 'working', $3::uuid)",
        &t,
        &[&conv.to_string(), &run.to_string()],
    )
    .await;
    admin(
        "insert into conversation_turns (tenant_id, conversation, turn_id, principal_kind) \
         values ($1, $2::uuid, 'turn_1', 'agent')",
        &t,
        &[&conv.to_string()],
    )
    .await;
    let app = mandate::mcp::router(Arc::new(mandate::mcp::AppState {
        store: s.clone(),
        policy: policy(),
        catalog: mandate::tools::Catalog::new(vec![]),
        assertion_key: key().verifying_key(),
        assertion_signing_key: key(),
        workos: None,
    }));
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let token = |a: Assertion| {
        assertion::sign(
            &Assertion {
                expires_at: now - 60,
                ..a
            },
            &key(),
        )
    };
    let run_token = token(run_who(&t, "ann-op", run, Some(conv)));
    assert_eq!(renew(&app, &run_token).await, StatusCode::OK);
    // ann's member token is no run token: she has no open turn of her own here.
    assert_eq!(
        renew(&app, &token(member_who(&t, "ann", "ann-op", Some(conv)))).await,
        StatusCode::FORBIDDEN
    );
    update(
        &s,
        &t,
        "update schedule_runs set finished_at = now() where id = $1",
        run,
    )
    .await;
    assert_eq!(renew(&app, &run_token).await, StatusCode::FORBIDDEN);
    let _ = RENEW_GRACE;
}

// ---- member removal and events ----

#[tokio::test]
#[ignore]
async fn a_removed_creators_schedules_go_with_them_in_one_transaction() {
    let s = app_store().await;
    let t = tenant();
    seed(&t).await;
    let a = schedule(&t, "eng-bot", "bob", "read_only", None, None).await;
    let b = schedule(&t, "eng-bot", "ann", "read_only", None, None).await;
    let mut tx = s.begin(&t).await.unwrap();
    store::remove_member(&mut tx, &member("bob")).await.unwrap();
    schedules::remove_for_member(&mut tx, &member("bob"))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let rows: Vec<(Uuid, String)> = query(
        &s,
        &t,
        "select id, state from schedules order by created_by",
    )
    .await;
    let state = |id| rows.iter().find(|(i, _)| *i == id).unwrap().1.clone();
    assert_eq!((state(a), state(b)), ("removed".into(), "active".into()));
    assert_eq!(outbox(&s, &t).await, vec!["schedule.removed.v1"]);
    let next = hour().0 + Duration::hours(1);
    let f = apply(&s, &firing(&t, a, 2, next), next).await.unwrap();
    assert_eq!(f, Fired::SkippedInactive);
}

#[tokio::test]
#[ignore]
async fn a_schedule_change_commits_with_its_event_or_not_at_all() {
    install_poison().await;
    let s = app_store().await;
    let t = poisoned_tenant();
    seed(&t).await;
    let (at, now) = hour();
    let sched = schedule(&t, "ann-op", "ann", "read_only", Some(at), None).await;
    // Removal fails with its event...
    let mut tx = s.begin(&t).await.unwrap();
    assert!(
        schedules::remove(&mut tx, sched, Actor::System)
            .await
            .is_err()
    );
    drop(tx);
    // ...and a firing records no run without schedule.fired.v1.
    assert!(apply(&s, &firing(&t, sched, 1, at), now).await.is_err());
    let rows: Vec<(String,)> = query(&s, &t, "select state from schedules").await;
    assert_eq!(rows[0].0, "active");
    let runs: Vec<(Uuid,)> = query(&s, &t, "select id from schedule_runs").await;
    assert!(runs.is_empty());
}
