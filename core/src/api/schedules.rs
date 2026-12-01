//! `/v1/schedules`: list, read, pause, resume, lower the mode, remove (docs/tools.md, section 7).
//! The creator, a decider of the agent or an org admin may change a schedule; nobody raises its
//! mode (a wider schedule is a new, approved `schedule.create`). Anything a caller may not see is
//! 404.
use super::session::Session;
use super::{ApiError, ApiState, Input};
use crate::events::{self, Actor, Event, ScheduleState};
use crate::policy::RunMode;
use crate::schedules::{self, COLUMNS, Schedule};
use crate::store::{StoreError, Tx};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

pub fn routes() -> Router<Arc<ApiState>> {
    Router::new().route("/v1/schedules", get(list)).route(
        "/v1/schedules/{id}",
        get(get_one).patch(patch).delete(remove),
    )
}

fn rfc3339(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

async fn view(tx: &mut Tx, s: &Schedule, now: OffsetDateTime) -> Result<Value, StoreError> {
    let effective = schedules::effective_mode(tx, &s.agent, s.run_mode).await?;
    Ok(json!({
        "id": s.id.to_string(),
        "agent": s.agent.as_str(),
        "created_by": {
            "id": s.created_by.as_str(),
            "name": super::requests::name(tx, "members", s.created_by.as_str()).await?,
        },
        "title": s.title,
        "prompt": s.prompt,
        "when": s.when.to_json(),
        "target": if s.space.is_some() { "slack" } else { "web" },
        "run_mode": s.run_mode,
        "effective_run_mode": effective,
        "state": s.state,
        "next_run_at": s.next_run_at(now).map(rfc3339),
        "created_at": rfc3339(s.created_at),
    }))
}

/// Theirs, and those of agents they decide for; an org admin sees all.
async fn list(State(api): State<Arc<ApiState>>, session: Session) -> Result<Json<Value>, ApiError> {
    let now = OffsetDateTime::now_utc();
    let mut tx = api.store.begin(&session.tenant).await?;
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {COLUMNS} from schedules s where s.tenant_id = current_setting('mandate.tenant', true) \
         and s.state <> 'removed' and ($1 or s.created_by = $2 or exists (select 1 from agents g \
           where g.tenant_id = s.tenant_id and g.id = s.agent and (g.owner_member = $2 \
             or exists (select 1 from team_members tm where tm.tenant_id = g.tenant_id \
               and tm.team_id = g.owner_team and tm.member_id = $2)))) \
         order by s.created_at desc, s.id"
    )))
    .bind(session.is_admin())
    .bind(session.member.as_str())
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let mut out = vec![];
    for r in &rows {
        out.push(view(&mut tx, &Schedule::from_row(r)?, now).await?);
    }
    Ok(Json(json!({ "schedules": out })))
}

/// The schedule `raw` if this session may manage it (`for update` when `lock`).
async fn visible(
    tx: &mut Tx,
    session: &Session,
    raw: &str,
    lock: bool,
) -> Result<Schedule, ApiError> {
    let id = Uuid::parse_str(raw).map_err(|_| ApiError::not_found())?;
    let s = schedules::load(tx, id, lock)
        .await?
        .ok_or(ApiError::not_found())?;
    if !schedules::may_manage(tx, &session.member, session.is_admin(), &s).await? {
        return Err(ApiError::not_found());
    }
    Ok(s)
}

/// The schedule and its last 20 runs.
async fn get_one(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = api.store.begin(&session.tenant).await?;
    let s = visible(&mut tx, &session, &raw, false).await?;
    let mut v = view(&mut tx, &s, OffsetDateTime::now_utc()).await?;
    type RunRow = (
        Uuid,
        OffsetDateTime,
        String,
        Option<Uuid>,
        OffsetDateTime,
        Option<OffsetDateTime>,
    );
    let runs: Vec<RunRow> = sqlx::query_as(
        "select id, scheduled_for, outcome, conversation, started_at, finished_at from schedule_runs \
         where tenant_id = current_setting('mandate.tenant', true) and schedule = $1 \
         order by started_at desc, id limit 20",
    )
    .bind(s.id)
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    v["runs"] = runs
        .into_iter()
        .map(|(id, at, outcome, conversation, started, finished)| {
            json!({
                "id": id.to_string(),
                "scheduled_for": rfc3339(at),
                "outcome": outcome,
                "conversation": conversation.map(|c| c.to_string()),
                "started_at": rfc3339(started),
                "finished_at": finished.map(rfc3339),
            })
        })
        .collect();
    Ok(Json(v))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PatchBody {
    #[serde(default)]
    state: Option<ScheduleState>,
    #[serde(default)]
    run_mode: Option<RunMode>,
}

const RAISED: ApiError = ApiError::new(
    StatusCode::UNPROCESSABLE_ENTITY,
    "higher_mode",
    "A schedule's run mode can only be lowered.",
);

/// Pauses, resumes or lowers the mode; `schedule.updated.v1` names only what changed.
async fn patch(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Path(raw): Path<String>,
    Input(body): Input<PatchBody>,
) -> Result<StatusCode, ApiError> {
    let mut tx = api.store.begin(&session.tenant).await?;
    let s = visible(&mut tx, &session, &raw, true).await?;
    if s.state == "removed" {
        return Err(ApiError::conflict("This schedule was removed."));
    }
    if body.run_mode.is_some_and(|m| m > s.run_mode) {
        return Err(RAISED);
    }
    let current = if s.state == "paused" {
        ScheduleState::Paused
    } else {
        ScheduleState::Active
    };
    let state = body.state.filter(|st| *st != current);
    let run_mode = body.run_mode.filter(|m| *m != s.run_mode);
    if state.is_none() && run_mode.is_none() {
        return Ok(StatusCode::NO_CONTENT);
    }
    let state_s = state.map(|st| match st {
        ScheduleState::Active => "active",
        ScheduleState::Paused => "paused",
    });
    sqlx::query(
        "update schedules set state = coalesce($2, state), run_mode = coalesce($3, run_mode), \
           generation = generation + 1, updated_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(s.id)
    .bind(state_s)
    .bind(run_mode.map(RunMode::as_str))
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let event = Event::ScheduleUpdated {
        schedule: s.id,
        by: session.member.clone(),
        state,
        run_mode,
    };
    events::publish(&mut tx, event).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Removes it now: no run starts and no run's call passes the gate after commit.
async fn remove(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<StatusCode, ApiError> {
    let mut tx = api.store.begin(&session.tenant).await?;
    let s = visible(&mut tx, &session, &raw, true).await?;
    schedules::remove(&mut tx, s.id, Actor::Member(session.member.clone())).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(StatusCode::NO_CONTENT)
}
