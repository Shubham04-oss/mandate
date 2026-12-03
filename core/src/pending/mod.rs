//! Pending items: long-running work the core holds as a row, never as an open MCP call
//! (docs/tools.md 5). A tool answers `Pending` at once; the terminal transition publishes its event
//! in the same transaction; `agent-resume` wakes the conversation that asked.
pub mod notify;
pub mod requests;
pub mod sources;
pub mod sweep;
pub mod threads;
pub mod wake;

use crate::events::{self, Actor, Event, TaskKind, TaskOutcome};
use crate::ids::{AgentId, MemberId, SpaceId};
use crate::store::{StoreError, Tx};
use serde_json::{Value, json};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    MemberRequest,
    ToolTask,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::MemberRequest => "member_request",
            Kind::ToolTask => "tool_task",
        }
    }

    pub fn parse(s: &str) -> Option<Kind> {
        [Kind::MemberRequest, Kind::ToolTask]
            .into_iter()
            .find(|k| k.as_str() == s)
    }
}

/// An item's state (docs/tools.md 5.1); `waiting` and `working` are open, the rest final.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Waiting,
    Working,
    Answered,
    Declined,
    Done,
    Failed,
    Expired,
    Cancelled,
}

const STATES: [State; 8] = [
    State::Waiting,
    State::Working,
    State::Answered,
    State::Declined,
    State::Done,
    State::Failed,
    State::Expired,
    State::Cancelled,
];

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::Waiting => "waiting",
            State::Working => "working",
            State::Answered => "answered",
            State::Declined => "declined",
            State::Done => "done",
            State::Failed => "failed",
            State::Expired => "expired",
            State::Cancelled => "cancelled",
        }
    }

    pub fn parse(s: &str) -> Option<State> {
        STATES.into_iter().find(|x| x.as_str() == s)
    }

    pub fn is_open(self) -> bool {
        matches!(self, State::Waiting | State::Working)
    }

    /// This stored state as anyone should see it at `now`: open past `expires_at` is expired,
    /// whether or not the sweep has got to it.
    pub fn at(self, expires_at: OffsetDateTime, now: OffsetDateTime) -> State {
        if self.is_open() && now >= expires_at {
            State::Expired
        } else {
            self
        }
    }
}

/// An MCP Tasks status (`io.modelcontextprotocol/tasks`), for the seam of docs/tools.md 5.6.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TaskStatus {
    Working,
    Completed,
    Failed,
    Cancelled,
}

impl TaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            TaskStatus::Working => "working",
            TaskStatus::Completed => "completed",
            TaskStatus::Failed => "failed",
            TaskStatus::Cancelled => "cancelled",
        }
    }
}

/// What `tasks/get` would answer for an item in `s`: the whole MCP Tasks mapping, in one place.
pub fn task_status(s: State) -> TaskStatus {
    match s {
        State::Waiting | State::Working => TaskStatus::Working,
        State::Answered | State::Done => TaskStatus::Completed,
        State::Declined | State::Failed => TaskStatus::Failed,
        State::Expired | State::Cancelled => TaskStatus::Cancelled,
    }
}

fn ts(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

/// The `Pending` tool result (docs/tools.md 2.3): the turn goes on, the answer arrives later.
pub fn result(id: Uuid, kind: Kind, expires_at: OffsetDateTime) -> Value {
    json!({
        "status": "pending",
        "pending": id.to_string(),
        "kind": kind.as_str(),
        "expires_at": ts(expires_at),
    })
}

/// The id a `Pending` result names, for `_meta["mandate/pending"]` where the MCP layer sets it.
pub fn pending_id(result: &Value) -> Option<&str> {
    (result["status"] == "pending")
        .then(|| result["pending"].as_str())
        .flatten()
}

/// A new item, before its detail row.
pub struct New<'a> {
    pub id: Uuid,
    pub kind: Kind,
    pub agent: &'a AgentId,
    pub requested_by: &'a MemberId,
    pub conversation: Option<Uuid>,
    pub space: Option<&'a SpaceId>,
    pub expires_at: OffsetDateTime,
}

/// Inserts the generic row, `waiting`; the caller adds the detail row and the event in this
/// transaction.
pub async fn create(tx: &mut Tx, n: &New<'_>) -> Result<(), StoreError> {
    sqlx::query(
        "insert into pending_items (tenant_id, id, kind, agent, requested_by, conversation, space, \
         state, expires_at) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, 'waiting', $7)",
    )
    .bind(n.id)
    .bind(n.kind.as_str())
    .bind(n.agent.as_str())
    .bind(n.requested_by.as_str())
    .bind(n.conversation)
    .bind(n.space.map(SpaceId::as_str))
    .bind(n.expires_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Moves an open item to `to`; false when it is already settled (or absent), so the first
/// transition wins and the rest are told so. `working` is not a settlement.
pub async fn transition(tx: &mut Tx, id: Uuid, to: State) -> Result<bool, StoreError> {
    let from: &[&str] = if to == State::Working {
        &["waiting"]
    } else {
        &["waiting", "working"]
    };
    Ok(sqlx::query(
        "update pending_items set state = $2, \
           settled_at = case when $2 = 'working' then settled_at else now() end \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 \
         and state = any($3)",
    )
    .bind(id)
    .bind(to.as_str())
    .bind(from)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        == 1)
}

/// The item's state, locked; `None` when this tenant has no such item.
pub async fn lock_state(tx: &mut Tx, id: Uuid) -> Result<Option<State>, StoreError> {
    let s: Option<String> = sqlx::query_scalar(
        "select state from pending_items \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 for update",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(s.as_deref().and_then(State::parse))
}

/// A browser handoff (docs/tools.md 5.3): the item, its `tool_tasks` row and
/// `tool_task.created.v1`, in the caller's transaction.
pub async fn create_handoff(
    tx: &mut Tx,
    n: &New<'_>,
    browser_session: Uuid,
) -> Result<(), StoreError> {
    create(tx, n).await?;
    sqlx::query(
        "insert into tool_tasks (tenant_id, id, kind, browser_session) \
         values (current_setting('mandate.tenant'), $1, 'browser_handoff', $2)",
    )
    .bind(n.id)
    .bind(browser_session)
    .execute(&mut **tx)
    .await?;
    let event = Event::ToolTaskCreated {
        task: n.id,
        kind: TaskKind::BrowserHandoff,
        agent: n.agent.clone(),
    };
    events::publish(tx, event).await
}

/// A helper agent's task (ORY-229): the item, its `helpers` row and `tool_task.created.v1`, in the
/// caller's transaction. The helper's id is also its run id.
pub async fn create_helper(tx: &mut Tx, n: &New<'_>, h: &NewHelper<'_>) -> Result<(), StoreError> {
    create(tx, n).await?;
    sqlx::query(
        "insert into helpers (tenant_id, id, parent_run, conversation, title, task, run_mode) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6)",
    )
    .bind(n.id)
    .bind(h.parent_run)
    .bind(h.conversation)
    .bind(h.title)
    .bind(h.task)
    .bind(h.run_mode.as_str())
    .execute(&mut **tx)
    .await?;
    let event = Event::ToolTaskCreated {
        task: n.id,
        kind: TaskKind::Helper,
        agent: n.agent.clone(),
    };
    events::publish(tx, event).await
}

/// The helper's own fields, beside its item.
pub struct NewHelper<'a> {
    pub parent_run: Option<Uuid>,
    pub conversation: Uuid,
    pub title: &'a str,
    pub task: &'a str,
    pub run_mode: crate::policy::RunMode,
}

/// Ends helper `id` with `outcome` and its `result` (the last guarded message, if any): the item,
/// the helper's authority (`finished_at`), its audit row and `tool_task.completed.v1` in one
/// transaction. False when it had already ended.
pub async fn end_helper(
    tx: &mut Tx,
    id: Uuid,
    outcome: TaskOutcome,
    result: Option<&str>,
) -> Result<bool, StoreError> {
    if !transition(tx, id, outcome_state(outcome)).await? {
        return Ok(false);
    }
    sqlx::query(
        "update helpers set finished_at = coalesce(finished_at, now()), result = coalesce($2, result) \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .bind(result)
    .execute(&mut **tx)
    .await?;
    let (agent, member, conversation): (String, String, Option<Uuid>) = sqlx::query_as(
        "select agent, requested_by, conversation from pending_items \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;
    // Audited as the helper's own run, in its parent's conversation; the result by hash only.
    let entry = crate::store::AuditEntry {
        agent: AgentId::parse(&agent)?,
        member: MemberId::parse(&member)?,
        tool: crate::ids::ToolId::parse("helpers.end")?,
        args_hash: crate::gate::args_hash(&json!({ "helper": id.to_string() })),
        decision: outcome_state(outcome).as_str().into(),
        reason: None,
        approval_id: None,
        approved_by: None,
    };
    crate::store::audit_as(tx, &entry, None, Some(id), conversation).await?;
    events::publish(tx, Event::ToolTaskCompleted { task: id, outcome }).await?;
    Ok(true)
}

/// Cancels every open helper started from `conversation`, or by run `run`: a parent that is
/// cancelled, finished or failed takes its helpers' authority with it, in its transaction.
pub async fn cancel_helpers(
    tx: &mut Tx,
    conversation: Option<Uuid>,
    run: Option<Uuid>,
) -> Result<(), StoreError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "select p.id from helpers h join pending_items p on p.tenant_id = h.tenant_id and p.id = h.id \
         where h.tenant_id = current_setting('mandate.tenant', true) \
         and (p.conversation = $1 or h.parent_run = $2) and p.state in ('waiting', 'working') \
         order by p.id for update of p",
    )
    .bind(conversation)
    .bind(run)
    .fetch_all(&mut **tx)
    .await?;
    for id in ids {
        end_helper(tx, id, TaskOutcome::Cancelled, None).await?;
    }
    Ok(())
}

fn outcome_state(o: TaskOutcome) -> State {
    match o {
        TaskOutcome::Done => State::Done,
        TaskOutcome::Cancelled => State::Cancelled,
        TaskOutcome::Expired => State::Expired,
        TaskOutcome::Failed => State::Failed,
    }
}

/// Ends the session's open handoff task, if it has one, with `outcome` and publishes
/// `tool_task.completed.v1`, in the transaction that changes the session. Returns the task.
pub async fn end_handoff(
    tx: &mut Tx,
    browser_session: Uuid,
    outcome: TaskOutcome,
) -> Result<Option<Uuid>, StoreError> {
    let to = outcome_state(outcome);
    let task: Option<Uuid> = sqlx::query_scalar(
        "update pending_items p set state = $2, settled_at = now() from tool_tasks t \
         where p.tenant_id = current_setting('mandate.tenant', true) \
         and t.tenant_id = p.tenant_id and t.id = p.id and t.browser_session = $1 \
         and p.state in ('waiting', 'working') returning p.id",
    )
    .bind(browser_session)
    .bind(to.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(task) = task {
        events::publish(tx, Event::ToolTaskCompleted { task, outcome }).await?;
    }
    Ok(task)
}

/// In a member's removal transaction: everything they asked or were asked is cancelled at
/// commit, each with its event, so nothing they left behind can still be answered or wake.
pub async fn cancel_for_member(tx: &mut Tx, member: &MemberId) -> Result<(), StoreError> {
    let requests: Vec<Uuid> = sqlx::query_scalar(
        "update pending_items p set state = 'cancelled', settled_at = now() \
         where p.tenant_id = current_setting('mandate.tenant', true) and p.kind = 'member_request' \
         and p.state in ('waiting', 'working') \
         and (p.requested_by = $1 or exists (select 1 from member_requests r \
           where r.tenant_id = p.tenant_id and r.id = p.id and r.target = $1)) \
         returning p.id",
    )
    .bind(member.as_str())
    .fetch_all(&mut **tx)
    .await?;
    for request in requests {
        let actor = Actor::Directory;
        events::publish(tx, Event::MemberRequestCancelled { request, actor }).await?;
    }
    let tasks: Vec<Uuid> = sqlx::query_scalar(
        "update pending_items set state = 'cancelled', settled_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and kind = 'tool_task' \
         and state in ('waiting', 'working') and requested_by = $1 returning id",
    )
    .bind(member.as_str())
    .fetch_all(&mut **tx)
    .await?;
    for task in tasks {
        let outcome = TaskOutcome::Cancelled;
        events::publish(tx, Event::ToolTaskCompleted { task, outcome }).await?;
    }
    // Agent threads asked or answered for them end too (ORY-232).
    threads::cancel_for_member(tx, member).await
}

/// Records that the wake was delivered (bookkeeping: no event); false if it already was.
pub async fn mark_resumed(tx: &mut Tx, id: Uuid) -> Result<bool, StoreError> {
    let n = sqlx::query(
        "update pending_items set resumed_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and resumed_at is null",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    Ok(n == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_state_maps_to_one_mcp_task_status() {
        let want = [
            (State::Waiting, TaskStatus::Working),
            (State::Working, TaskStatus::Working),
            (State::Answered, TaskStatus::Completed),
            (State::Done, TaskStatus::Completed),
            (State::Declined, TaskStatus::Failed),
            (State::Failed, TaskStatus::Failed),
            (State::Expired, TaskStatus::Cancelled),
            (State::Cancelled, TaskStatus::Cancelled),
        ];
        assert_eq!(want.len(), STATES.len());
        for (s, t) in want {
            assert_eq!(task_status(s), t, "{s:?}");
            assert_eq!(State::parse(s.as_str()), Some(s));
            assert_eq!(s.is_open(), t == TaskStatus::Working);
        }
        assert_eq!(State::parse("pending"), None);
    }

    #[test]
    fn a_pending_result_names_its_item() {
        let id = Uuid::from_u128(7);
        let r = result(id, Kind::ToolTask, OffsetDateTime::UNIX_EPOCH);
        assert_eq!(r["status"], "pending");
        assert_eq!(r["kind"], "tool_task");
        assert_eq!(r["expires_at"], "1970-01-01T00:00:00Z");
        assert_eq!(pending_id(&r), Some(id.to_string().as_str()));
        assert_eq!(pending_id(&json!({ "pending": "x" })), None);
        assert_eq!(Kind::parse("member_request"), Some(Kind::MemberRequest));
    }
}
