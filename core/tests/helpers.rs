//! Helper agents (docs/tools.md 19, ORY-229). Live tests: need DATABASE_URL (a superuser), run
//! with `--ignored`. No eve: the tools, the gate and the settle step run against Postgres only.
mod common;
use common::{admin_pool, app_store};
use mandate::api::conversations::helper_settled;
use mandate::assertion::{Assertion, PrincipalKind};
use mandate::events::{Event, TaskOutcome};
use mandate::gate::{Outcome, authorize_tool};
use mandate::ids::{AgentId, MemberId, TenantId, ToolId};
use mandate::pending::{self, sweep, wake};
use mandate::policy::{Effect, Policy};
use mandate::schedules::fire::{Fired, Firing, apply};
use mandate::schedules::{self, run as sched_run};
use mandate::store::Store;
use mandate::tools::helpers::tools;
use mandate::tools::{GrantRule, Tool, ToolError};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use time::OffsetDateTime;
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

async fn admin(sql: &str, t: &TenantId, binds: &[&str]) {
    let pool = admin_pool().await;
    let mut q = sqlx::query(sqlx::AssertSqlSafe(sql.to_owned())).bind(t.as_str());
    for b in binds {
        q = q.bind(*b);
    }
    q.execute(&pool).await.unwrap();
}

/// Members ann and bob, each with a personal agent (`ann-op`, `bob-op`); ann's may read docs.
async fn seed(t: &TenantId) {
    for m in ["ann", "bob"] {
        admin(
            "insert into members (tenant_id, id) values ($1, $2)",
            t,
            &[m],
        )
        .await;
        admin(
            "insert into agents (tenant_id, id, kind, owner_member) values ($1, $2 || '-op', 'personal', $2)",
            t,
            &[m],
        )
        .await;
    }
    for (tool, standing) in [("docs.read", "false"), ("docs.write", "true")] {
        admin(
            "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
             values ($1, 'agent', 'ann-op', $2, $3::bool, now() + interval '1 hour', 'admin')",
            t,
            &[tool, standing],
        )
        .await;
    }
}

async fn set(t: &TenantId, name: &str, value: Value) {
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'org', '', $2, $3, 'admin') \
         on conflict (tenant_id, scope, scope_id, name) do update set value = excluded.value",
    )
    .bind(t.as_str())
    .bind(name)
    .bind(sqlx::types::Json(value))
    .execute(&admin_pool().await)
    .await
    .unwrap();
}

fn member_who(t: &TenantId, m: &str, agent: &str, conv: Uuid) -> Assertion {
    Assertion {
        tenant: t.clone(),
        principal: None,
        member: Some(MemberId::parse(m).unwrap()),
        agent: AgentId::parse(agent).unwrap(),
        run: None,
        space: None,
        conversation: Some(conv),
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: 0,
    }
}

fn run_who(t: &TenantId, agent: &str, run: Uuid, conv: Uuid) -> Assertion {
    Assertion {
        principal: Some(PrincipalKind::Agent),
        member: None,
        run: Some(run),
        ..member_who(t, "ann", agent, conv)
    }
}

struct World {
    store: Store,
    tools: Vec<Arc<dyn Tool>>,
}

impl World {
    async fn new() -> World {
        let store = app_store().await;
        World {
            tools: tools(store.clone()),
            store,
        }
    }

    async fn call(&self, id: &str, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let tool = self.tools.iter().find(|t| t.id().as_str() == id).unwrap();
        tool.call(who, args).await
    }

    /// Starts a helper for `who`; returns its id (its run) and its own conversation.
    async fn create(&self, who: &Assertion, title: &str) -> (Uuid, Uuid) {
        let out = self
            .call(
                "helpers.create",
                who,
                json!({ "title": title, "task": "Read the launch doc" }),
            )
            .await
            .unwrap();
        let id: Uuid = out["helper"].as_str().unwrap().parse().unwrap();
        let mut tx = self.store.begin(&who.tenant).await.unwrap();
        let conv: Uuid = sqlx::query_scalar("select conversation from helpers where id = $1")
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        (id, conv)
    }

    async fn gate(&self, who: &Assertion, tool: &str, effect: Effect) -> Outcome {
        authorize_tool(
            &self.store,
            &policy(),
            who,
            &ToolId::parse(tool).unwrap(),
            &GrantRule::Own,
            effect,
            &json!({}),
            OffsetDateTime::now_utc(),
        )
        .await
    }

    async fn rows<T>(&self, t: &TenantId, sql: &'static str) -> Vec<T>
    where
        T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin,
    {
        let mut tx = self.store.begin(t).await.unwrap();
        sqlx::query_as(sql).fetch_all(&mut *tx).await.unwrap()
    }

    async fn outbox(&self, t: &TenantId) -> Vec<String> {
        self.rows::<(String,)>(t, "select type from outbox order by seq")
            .await
            .into_iter()
            .map(|(k,)| k)
            .collect()
    }
}

fn refused(r: Result<Value, ToolError>) -> &'static str {
    match r {
        Err(ToolError::Refused(reason)) => reason,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

const REFUSE_RUN: Outcome = Outcome::Refuse {
    reason: "agent_principal",
};

#[tokio::test]
#[ignore]
async fn a_helper_is_its_own_run_for_the_same_member_at_the_ceiling() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let parent = Uuid::new_v4();
    let ann = member_who(&t, "ann", "ann-op", parent);
    let out = w
        .call(
            "helpers.create",
            &ann,
            json!({ "title": "Launch notes", "task": "Read the launch doc" }),
        )
        .await
        .unwrap();
    // A member's turn has no mode; its helper gets the schedules.run_mode ceiling (writes_ask).
    assert_eq!(out["run_mode"], "writes_ask");
    let id: Uuid = out["helper"].as_str().unwrap().parse().unwrap();
    let (kind, by, conv, state): (String, String, Option<Uuid>, String) = w
        .rows(
            &t,
            "select kind, requested_by, conversation, state from pending_items",
        )
        .await
        .remove(0);
    assert_eq!(
        (kind.as_str(), by.as_str(), conv, state.as_str()),
        ("tool_task", "ann", Some(parent), "waiting")
    );
    // Its own conversation is its run's, for ann.
    let (member, run): (String, Option<Uuid>) = w
        .rows(
            &t,
            "select c.member, c.schedule_run from conversations c join helpers h on h.conversation = c.id",
        )
        .await
        .remove(0);
    assert_eq!((member.as_str(), run), ("ann", Some(id)));
    assert!(
        w.outbox(&t)
            .await
            .contains(&"tool_task.created.v1".to_owned())
    );
    // The helper's run token acts for ann through ann-op: a read runs, a standing write asks.
    let (_, hconv) = w
        .rows::<(Uuid, Uuid)>(&t, "select id, conversation from helpers")
        .await
        .remove(0);
    let helper = run_who(&t, "ann-op", id, hconv);
    assert_eq!(
        w.gate(&helper, "docs.read", Effect::Read).await,
        Outcome::Run
    );
    assert!(matches!(
        w.gate(&helper, "docs.write", Effect::Write).await,
        Outcome::Ask { .. }
    ));
    // Another agent cannot use its run.
    let other = run_who(&t, "bob-op", id, hconv);
    assert_eq!(w.gate(&other, "docs.read", Effect::Read).await, REFUSE_RUN);
}

#[tokio::test]
#[ignore]
async fn the_org_cap_limits_open_helpers_and_zero_turns_them_off() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    set(&t, "agents.helpers_max", json!(2)).await;
    let ann = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    let (first, _) = w.create(&ann, "One").await;
    w.create(&ann, "Two").await;
    let third = w
        .call(
            "helpers.create",
            &ann,
            json!({ "title": "Three", "task": "x" }),
        )
        .await;
    assert_eq!(refused(third), "helper_limit");
    // A finished helper frees its place.
    w.call("helpers.delete", &ann, json!({ "helper": first }))
        .await
        .unwrap();
    w.create(&ann, "Three").await;
    // Another conversation counts its own.
    w.create(
        &member_who(&t, "ann", "ann-op", Uuid::new_v4()),
        "Elsewhere",
    )
    .await;
    // Off: no new helper, and running ones lose their authority at once.
    let (live, live_conv) = w
        .create(&member_who(&t, "ann", "ann-op", Uuid::new_v4()), "Live")
        .await;
    set(&t, "agents.helpers_max", json!(0)).await;
    let r = w
        .call(
            "helpers.create",
            &ann,
            json!({ "title": "Four", "task": "x" }),
        )
        .await;
    assert_eq!(refused(r), "helper_limit");
    assert_eq!(
        w.gate(
            &run_who(&t, "ann-op", live, live_conv),
            "docs.read",
            Effect::Read
        )
        .await,
        REFUSE_RUN
    );
}

#[tokio::test]
#[ignore]
async fn a_helper_never_manages_helpers_and_a_guest_never_starts_one() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let ann = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    let (id, conv) = w.create(&ann, "One").await;
    let helper = run_who(&t, "ann-op", id, conv);
    for (tool, args) in [
        ("helpers.create", json!({ "title": "Deeper", "task": "x" })),
        ("helpers.list", json!({})),
        ("helpers.delete", json!({ "helper": id })),
    ] {
        assert_eq!(
            refused(w.call(tool, &helper, args).await),
            "helper_depth",
            "{tool}"
        );
    }
    // bob may not use ann's personal agent.
    let bob = member_who(&t, "bob", "ann-op", Uuid::new_v4());
    let r = w
        .call("helpers.create", &bob, json!({ "title": "x", "task": "x" }))
        .await;
    assert_eq!(refused(r), "guest");
    // No conversation, nobody to wake.
    let mut lone = ann.clone();
    lone.conversation = None;
    let r = w
        .call(
            "helpers.create",
            &lone,
            json!({ "title": "x", "task": "x" }),
        )
        .await;
    assert_eq!(refused(r), "no_conversation");
}

#[tokio::test]
#[ignore]
async fn a_scheduled_runs_helper_takes_the_runs_mode_and_its_creator() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let sched = Uuid::new_v4();
    sqlx::query(
        "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
           target, run_mode, state) \
         values ($1, $2, 'ann-op', 'ann', 'Digest', 'Summarize', '0 * * * *', 'UTC', 'web', 'read_only', 'active')",
    )
    .bind(t.as_str())
    .bind(sched)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let now = OffsetDateTime::now_utc();
    let at = now.replace_time(time::Time::from_hms(now.hour(), 0, 0).unwrap());
    let firing = Firing {
        tenant: t.clone(),
        schedule: sched,
        generation: 1,
        scheduled_for: at,
    };
    let Fired::Started(run) = apply(&w.store, &firing, now).await.unwrap() else {
        panic!("not started");
    };
    let (run_conv,): (Option<Uuid>,) = w
        .rows(&t, "select conversation from schedule_runs")
        .await
        .remove(0);
    let parent = run_who(&t, "ann-op", run, run_conv.expect("the run's conversation"));
    let out = w
        .call(
            "helpers.create",
            &parent,
            json!({ "title": "Digest part", "task": "x" }),
        )
        .await
        .unwrap();
    assert_eq!(out["run_mode"], "read_only");
    let id: Uuid = out["helper"].as_str().unwrap().parse().unwrap();
    let (by, parent_run): (String, Option<Uuid>) = w
        .rows(
            &t,
            "select p.requested_by, h.parent_run from helpers h join pending_items p on p.id = h.id",
        )
        .await
        .remove(0);
    assert_eq!((by.as_str(), parent_run), ("ann", Some(run)));
    let (_, hconv) = w
        .rows::<(Uuid, Uuid)>(&t, "select id, conversation from helpers")
        .await
        .remove(0);
    // Never wider than its parent: a read-only run's helper cannot write.
    let helper = run_who(&t, "ann-op", id, hconv);
    assert_eq!(
        w.gate(&helper, "docs.read", Effect::Read).await,
        Outcome::Run
    );
    assert!(matches!(
        w.gate(&helper, "docs.write", Effect::Write).await,
        Outcome::Refuse { .. }
    ));
    // The parent run lists and manages it.
    let listed = w.call("helpers.list", &parent, json!({})).await.unwrap();
    assert_eq!(listed["helpers"][0]["helper"], id.to_string());
    // Its end wakes the parent as that run, never as ann.
    let mut tx = w.store.begin(&t).await.unwrap();
    pending::end_helper(&mut tx, id, TaskOutcome::Done, Some("done"))
        .await
        .unwrap();
    let done = Event::ToolTaskCompleted {
        task: id,
        outcome: TaskOutcome::Done,
    };
    let wake = wake::plan(&mut tx, &t, &done).await.unwrap().unwrap();
    assert_eq!(wake.run, Some(run));
    tx.rollback().await.unwrap();
    // It never outlives the run's own deadline.
    let (expires, started): (OffsetDateTime, OffsetDateTime) = w
        .rows(
            &t,
            "select p.expires_at, r.started_at from helpers h \
             join pending_items p on p.id = h.id join schedule_runs r on r.id = h.parent_run",
        )
        .await
        .remove(0);
    assert!(expires <= started + time::Duration::hours(2));
    // The run's turn settling leaves the run open while its helper works, so the helper's end
    // can still wake it; once no helper works, it ends.
    let rc = run_conv.expect("the run's conversation");
    let mut tx = w.store.begin(&t).await.unwrap();
    assert!(!schedules::finish_run(&mut tx, rc).await.unwrap());
    tx.commit().await.unwrap();
    assert_eq!(
        w.gate(&helper, "docs.read", Effect::Read).await,
        Outcome::Run
    );
    let mut tx = w.store.begin(&t).await.unwrap();
    pending::end_helper(&mut tx, id, TaskOutcome::Done, Some("done"))
        .await
        .unwrap();
    assert!(wake::plan(&mut tx, &t, &done).await.unwrap().is_ok());
    // Ended but not yet woken (it finished mid-turn): the run still waits for that wake.
    assert!(!schedules::finish_run(&mut tx, rc).await.unwrap());
    // A wake that will never land releases it; a delivered one lets the next settle end it.
    assert!(schedules::close_run(&mut tx, run, false).await.unwrap());
    tx.rollback().await.unwrap();
    let mut tx = w.store.begin(&t).await.unwrap();
    pending::end_helper(&mut tx, id, TaskOutcome::Done, Some("done"))
        .await
        .unwrap();
    pending::mark_resumed(&mut tx, id).await.unwrap();
    assert!(schedules::finish_run(&mut tx, rc).await.unwrap());
    tx.rollback().await.unwrap();
    // Pausing the schedule stops its helpers at once, and its run is no longer woken.
    sqlx::query("update schedules set state = 'paused' where id = $1")
        .bind(sched)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    assert_eq!(
        w.gate(&helper, "docs.read", Effect::Read).await,
        Outcome::Refuse {
            reason: "schedule_inactive"
        }
    );
    let mut tx = w.store.begin(&t).await.unwrap();
    pending::end_helper(&mut tx, id, TaskOutcome::Done, None)
        .await
        .unwrap();
    assert!(wake::plan(&mut tx, &t, &done).await.unwrap().is_err());
}

#[tokio::test]
#[ignore]
async fn the_sweep_expires_a_helper_and_nothing_inside_one_starts_more() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let ann = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    let (id, conv) = w.create(&ann, "One").await;
    // ann's own turn inside the helper's conversation cannot start a second level.
    let inside = member_who(&t, "ann", "ann-op", conv);
    let r = w
        .call(
            "helpers.create",
            &inside,
            json!({ "title": "x", "task": "x" }),
        )
        .await;
    assert_eq!(refused(r), "helper_depth");
    let mut tx = w.store.begin(&t).await.unwrap();
    let later = OffsetDateTime::now_utc() + time::Duration::hours(3);
    assert_eq!(
        sweep::expire_helpers(&mut tx, later).await.unwrap(),
        vec![id]
    );
    tx.commit().await.unwrap();
    let (state,): (String,) = w
        .rows(&t, "select state from pending_items")
        .await
        .remove(0);
    assert_eq!(state, "expired");
    assert!(
        w.outbox(&t)
            .await
            .contains(&"tool_task.completed.v1".to_owned())
    );
}

#[tokio::test]
#[ignore]
async fn the_parent_lists_updates_and_deletes_only_its_members_helpers() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let ann = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    let (id, conv) = w.create(&ann, "One").await;
    let listed = w.call("helpers.list", &ann, json!({})).await.unwrap();
    assert_eq!(listed["helpers"][0]["state"], "waiting");
    assert_eq!(listed["helpers"][0]["title"], "One");
    w.call(
        "helpers.update",
        &ann,
        json!({ "helper": id, "instructions": "Only the pricing part" }),
    )
    .await
    .unwrap();
    let (note,): (Option<String>,) = w.rows(&t, "select note from helpers").await.remove(0);
    assert_eq!(note.as_deref(), Some("Only the pricing part"));
    assert!(
        w.outbox(&t)
            .await
            .contains(&"tool_task.updated.v1".to_owned())
    );
    // Another tenant's ann and bob's own agent see nothing.
    let t2 = tenant();
    seed(&t2).await;
    for stranger in [
        member_who(&t2, "ann", "ann-op", Uuid::new_v4()),
        member_who(&t, "bob", "bob-op", Uuid::new_v4()),
    ] {
        let r = w
            .call("helpers.delete", &stranger, json!({ "helper": id }))
            .await;
        assert_eq!(refused(r), "not_found");
        let l = w.call("helpers.list", &stranger, json!({})).await.unwrap();
        assert_eq!(l["helpers"], json!([]));
    }
    // Deleted: its authority ends in that transaction, and it cannot be changed again.
    let out = w
        .call("helpers.delete", &ann, json!({ "helper": id }))
        .await
        .unwrap();
    assert_eq!(out["cancelled"], true);
    assert_eq!(
        w.gate(&run_who(&t, "ann-op", id, conv), "docs.read", Effect::Read)
            .await,
        REFUSE_RUN
    );
    let r = w
        .call(
            "helpers.update",
            &ann,
            json!({ "helper": id, "instructions": "x" }),
        )
        .await;
    assert_eq!(refused(r), "finished");
    let ended: Vec<(String,)> = w
        .rows(
            &t,
            "select type from outbox where type = 'tool_task.completed.v1'",
        )
        .await;
    assert_eq!(ended.len(), 1);
}

#[tokio::test]
#[ignore]
async fn arguments_out_of_bounds_are_invalid() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let ann = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    for args in [
        json!({ "title": "", "task": "x" }),
        json!({ "title": "x".repeat(81), "task": "x" }),
        json!({ "title": "x", "task": "x".repeat(4001) }),
        json!({ "title": "x", "task": "x", "extra": 1 }),
    ] {
        assert!(matches!(
            w.call("helpers.create", &ann, args).await,
            Err(ToolError::InvalidArgs(_))
        ));
    }
}

/// A helper's turn settling ends it with its last message as the report, unless changed
/// instructions wait; the parent is woken by `tool_task.completed.v1`.
#[tokio::test]
#[ignore]
async fn a_settled_turn_ends_the_helper_with_its_last_message() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let ann = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    let (id, conv) = w.create(&ann, "One").await;
    let mut tx = w.store.begin(&t).await.unwrap();
    for (seq, text) in [(100, "first draft"), (101, "The launch is on Friday.")] {
        sqlx::query(
            "insert into conversation_events (tenant_id, conversation, seq, kind, data) \
             values (current_setting('mandate.tenant'), $1, $2, 'message', $3)",
        )
        .bind(conv)
        .bind(seq as i64)
        .bind(json!({ "role": "assistant", "text": text }))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    // Waiting instructions keep it going: the next turn takes them.
    sqlx::query("update helpers set note = 'more' where id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    helper_settled(&mut tx, conv, false).await.unwrap();
    let (state,): (String,) = sqlx::query_as("select state from pending_items where id = $1")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(state, "waiting");
    // The waiting note is handed out again, now that the helper is idle.
    let (updated,): (i64,) =
        sqlx::query_as("select count(*) from outbox where type = 'tool_task.updated.v1'")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(updated, 1);
    sqlx::query("update helpers set note = null where id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    helper_settled(&mut tx, conv, false).await.unwrap();
    tx.commit().await.unwrap();
    let (state, result, finished): (String, Option<String>, bool) = w
        .rows(
            &t,
            "select p.state, h.result, h.finished_at is not null \
             from helpers h join pending_items p on p.id = h.id",
        )
        .await
        .remove(0);
    assert_eq!(
        (state.as_str(), result.as_deref(), finished),
        ("done", Some("The launch is on Friday."), true)
    );
    assert_eq!(
        w.gate(&run_who(&t, "ann-op", id, conv), "docs.read", Effect::Read)
            .await,
        REFUSE_RUN
    );
}

#[tokio::test]
#[ignore]
async fn only_the_conversation_that_started_a_helper_sees_or_steers_it() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let ann = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    let (id, _) = w.create(&ann, "Private").await;
    let got = w
        .call("helpers.get", &ann, json!({ "helper": id }))
        .await
        .unwrap();
    assert_eq!(got["title"], "Private");
    // Ann's other conversation (another chat, a run, a shared space) through the same agent.
    let elsewhere = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    assert_eq!(
        w.call("helpers.list", &elsewhere, json!({})).await.unwrap()["helpers"],
        json!([])
    );
    for (tool, args) in [
        ("helpers.get", json!({ "helper": id })),
        (
            "helpers.update",
            json!({ "helper": id, "instructions": "x" }),
        ),
        ("helpers.delete", json!({ "helper": id })),
    ] {
        assert_eq!(refused(w.call(tool, &elsewhere, args).await), "not_found");
    }
    let none = Assertion {
        conversation: None,
        ..ann.clone()
    };
    assert_eq!(
        refused(w.call("helpers.list", &none, json!({})).await),
        "no_conversation"
    );
}

#[tokio::test]
#[ignore]
async fn a_failed_or_finished_parent_ends_its_helpers_audited() {
    let w = World::new().await;
    let t = tenant();
    seed(&t).await;
    let ann = member_who(&t, "ann", "ann-op", Uuid::new_v4());
    let (a, aconv) = w.create(&ann, "One").await;
    let (b, _) = w.create(&ann, "Two").await;
    let mut tx = w.store.begin(&t).await.unwrap();
    pending::cancel_helpers(&mut tx, ann.conversation, None)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let states: Vec<(String,)> = w
        .rows(&t, "select state from pending_items order by id")
        .await;
    assert!(states.iter().all(|(s,)| s == "cancelled"), "{states:?}");
    assert_eq!(
        w.gate(&run_who(&t, "ann-op", a, aconv), "docs.read", Effect::Read)
            .await,
        REFUSE_RUN
    );
    // Each end is audited as the helper's own run, in its parent's conversation.
    let audited: Vec<(Option<Uuid>, String, Option<Uuid>)> = w
        .rows(
            &t,
            "select run, decision, conversation from audit where tool = 'helpers.end' order by run",
        )
        .await;
    let mut want = vec![a, b];
    want.sort();
    assert_eq!(
        audited.iter().map(|r| r.0.unwrap()).collect::<Vec<_>>(),
        want
    );
    assert!(
        audited
            .iter()
            .all(|r| r.1 == "cancelled" && r.2 == ann.conversation)
    );
    // A scheduled run that fails takes its helpers with it.
    let sched = Uuid::new_v4();
    sqlx::query(
        "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
           target, run_mode, state) \
         values ($1, $2, 'ann-op', 'ann', 'Digest', 'Summarize', '0 * * * *', 'UTC', 'web', 'read_only', 'active')",
    )
    .bind(t.as_str())
    .bind(sched)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let now = OffsetDateTime::now_utc();
    let firing = Firing {
        tenant: t.clone(),
        schedule: sched,
        generation: 1,
        scheduled_for: now.replace_time(time::Time::from_hms(now.hour(), 0, 0).unwrap()),
    };
    let Fired::Started(run) = apply(&w.store, &firing, now).await.unwrap() else {
        panic!("not started");
    };
    let (rc,): (Option<Uuid>,) = w
        .rows(&t, "select conversation from schedule_runs")
        .await
        .remove(0);
    let (c, _) = w
        .create(&run_who(&t, "ann-op", run, rc.unwrap()), "Three")
        .await;
    let mut tx = w.store.begin(&t).await.unwrap();
    sched_run::fail(&mut tx, run).await.unwrap();
    tx.commit().await.unwrap();
    let mut tx = w.store.begin(&t).await.unwrap();
    let (state,): (String,) = sqlx::query_as("select state from pending_items where id = $1")
        .bind(c)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(state, "cancelled");
}
