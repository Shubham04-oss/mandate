//! `helpers.create`, `helpers.list`, `helpers.get`, `helpers.update` and `helpers.delete`
//! (docs/tools.md 19,
//! ORY-229): an agent hands work to helpers that run at the same time, each its own run in its
//! own conversation, acting for the same accountable member at the parent's run mode or
//! stricter. The core caps how many run at once (`agents.helpers_max`); a helper never starts
//! helpers. Each is a pending item, so its end wakes the parent's conversation.
use super::browser::{reject_nul, tool_id};
use super::{GrantRule, Standing, Tool, ToolError};
use crate::api::conversations::{Conversations, Internal};
use crate::assertion::{Assertion, Principal};
use crate::events::{self, Event, TaskOutcome};
use crate::ids::{MemberId, ToolId};
use crate::pending::{self, Kind, New, NewHelper, State};
use crate::policy::{Effect, RunMode};
use crate::schedules::{self, RUN_TTL};
use crate::settings;
use crate::store::{self, Store, Tx};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

const MAX_TITLE_CHARS: usize = 80;
const MAX_TASK_CHARS: usize = 4000;
/// What `helpers.list` shows: the newest the accountable member started through this agent.
const LISTED: i64 = 20;
/// How much of a helper's result the parent reads back.
pub const MAX_RESULT_CHARS: usize = 8000;

fn db(e: impl std::fmt::Display) -> ToolError {
    ToolError::Backend(format!("database: {e}"))
}

fn parse<T: serde::de::DeserializeOwned>(args: &Value) -> Result<T, ToolError> {
    reject_nul(args)?;
    serde_json::from_value(args.clone())
        .map_err(|_| ToolError::InvalidArgs("arguments do not match the schema".into()))
}

fn ts(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

fn text(s: &str, max: usize, what: &str) -> Result<String, ToolError> {
    let s = s.trim();
    if s.is_empty() || s.chars().count() > max {
        return Err(ToolError::InvalidArgs(format!(
            "{what} must be 1 to {max} characters"
        )));
    }
    Ok(s.to_owned())
}

/// Who a helper call acts for, and at what mode a new helper would run: the speaker at the
/// agent's run-mode ceiling, or a schedule's or trigger's run's creator at that run's mode. A
/// helper's own run gets `Err("helper_depth")`: helpers never start or manage helpers.
async fn parent(
    tx: &mut Tx,
    who: &Assertion,
) -> Result<(MemberId, Option<Uuid>, RunMode), ToolError> {
    match who.principal() {
        Some(Principal::Member(m)) => {
            if !store::may_use_agent(tx, &m, &who.agent).await.map_err(db)? {
                return Err(ToolError::Refused("guest"));
            }
            // Depth by conversation too: no turn inside a helper's own conversation starts more.
            if let Some(conv) = who.conversation {
                let inside: bool = sqlx::query_scalar(
                    "select exists (select 1 from helpers \
                     where tenant_id = current_setting('mandate.tenant', true) and conversation = $1)",
                )
                .bind(conv)
                .fetch_one(&mut **tx)
                .await
                .map_err(db)?;
                if inside {
                    return Err(ToolError::Refused("helper_depth"));
                }
            }
            // A member's turn has no mode of its own; its unattended helpers get the ceiling.
            let mode = schedules::effective_mode(tx, &who.agent, RunMode::ReadWrite)
                .await
                .map_err(db)?;
            Ok((m, None, mode))
        }
        Some(Principal::Agent { run }) => {
            if is_helper(tx, run).await? {
                return Err(ToolError::Refused("helper_depth"));
            }
            // An agent thread's answering side only reads and replies (ORY-232).
            if crate::pending::threads::load(tx, run, false)
                .await
                .map_err(db)?
                .is_some()
            {
                return Err(ToolError::Refused("agent_thread"));
            }
            let live = schedules::live_run(tx, &who.agent, run, OffsetDateTime::now_utc())
                .await
                .map_err(db)?
                .map_err(|r| ToolError::Refused(r.reason))?;
            let mode = schedules::effective_mode(tx, &who.agent, live.run_mode)
                .await
                .map_err(db)?;
            Ok((live.creator, Some(run), mode))
        }
        None => Err(ToolError::Refused("agent_principal")),
    }
}

async fn is_helper(tx: &mut Tx, run: Uuid) -> Result<bool, ToolError> {
    sqlx::query_scalar(
        "select exists (select 1 from helpers \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
    )
    .bind(run)
    .fetch_one(&mut **tx)
    .await
    .map_err(db)
}

/// What a helper's conversation starts with: who asked, the task, and that nobody can be asked.
pub fn note(title: &str, mode: RunMode, task: &str) -> String {
    format!(
        "Helper task \"{title}\" ({}), from the agent you help. Do this task, then end with a \
         short report of what you found or did; that report goes back to it. You have nobody to \
         ask and cannot start helpers. Task: {task}",
        mode.as_str()
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateArgs {
    title: String,
    task: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateArgs {
    helper: Uuid,
    instructions: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdArgs {
    helper: Uuid,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Create,
    List,
    Get,
    Update,
    Delete,
}

pub struct HelperTool {
    id: ToolId,
    op: Op,
    store: Store,
}

/// A helper this caller may manage: one the accountable member started through this agent, from
/// this same conversation, so another run or space of theirs can't read or steer it.
#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    title: String,
    state: String,
    result: Option<String>,
    created_at: OffsetDateTime,
    expires_at: OffsetDateTime,
}

const ROW: &str = "select h.id, h.title, p.state, h.result, p.created_at, p.expires_at \
     from helpers h join pending_items p on p.tenant_id = h.tenant_id and p.id = h.id \
     where h.tenant_id = current_setting('mandate.tenant', true) and p.agent = $1 \
     and p.requested_by = $2 and p.conversation = $3";

fn shown(r: &Row, now: OffsetDateTime) -> Value {
    let state = State::parse(&r.state)
        .map(|s| s.at(r.expires_at, now))
        .unwrap_or(State::Failed);
    let result: Option<String> = r
        .result
        .as_deref()
        .map(|t| t.chars().take(MAX_RESULT_CHARS).collect());
    json!({
        "helper": r.id.to_string(),
        "title": r.title,
        "state": state.as_str(),
        "result": result,
        "started_at": ts(r.created_at),
    })
}

/// The conversation a helper call manages helpers of: the one they were started from.
fn here(who: &Assertion) -> Result<Uuid, ToolError> {
    who.conversation
        .ok_or(ToolError::Refused("no_conversation"))
}

async fn mine(tx: &mut Tx, who: &Assertion, member: &MemberId, id: Uuid) -> Result<Row, ToolError> {
    let row: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{ROW} and h.id = $4 for update of p"
    )))
    .bind(who.agent.as_str())
    .bind(member.as_str())
    .bind(here(who)?)
    .bind(id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(db)?;
    // Another member's, another agent's or another conversation's is reported as absent.
    row.ok_or(ToolError::Refused("not_found"))
}

fn check(op: Op, args: &Value) -> Result<(), ToolError> {
    match op {
        Op::Create => parse::<CreateArgs>(args).map(drop),
        Op::List => parse::<Empty>(args).map(drop),
        Op::Get => parse::<IdArgs>(args).map(drop),
        Op::Update => parse::<UpdateArgs>(args).map(drop),
        Op::Delete => parse::<IdArgs>(args).map(drop),
    }
}

impl HelperTool {
    async fn create(&self, who: &Assertion, a: CreateArgs) -> Result<Value, ToolError> {
        let title = text(&a.title, MAX_TITLE_CHARS, "title")?;
        let task = text(&a.task, MAX_TASK_CHARS, "task")?;
        // Its end wakes this conversation; without one nothing would hear back.
        let parent_conv = here(who)?;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let (member, parent_run, mode) = parent(&mut tx, who).await?;
        let max = settings::helpers_max(&mut tx).await.map_err(db)?;
        // One create per conversation at a time, so two at once cannot both pass the cap. The cap
        // is per conversation, which is per run: a run's turns all speak in its own conversation.
        sqlx::query("select pg_advisory_xact_lock(hashtextextended('helpers:' || $1, 0))")
            .bind(parent_conv.to_string())
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        let running: i64 = sqlx::query_scalar(
            "select count(*) from helpers h join pending_items p \
               on p.tenant_id = h.tenant_id and p.id = h.id \
             where h.tenant_id = current_setting('mandate.tenant', true) and p.conversation = $1 \
             and p.state in ('waiting', 'working') and p.expires_at > now()",
        )
        .bind(parent_conv)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if running >= i64::from(max) {
            return Err(ToolError::Refused("helper_limit"));
        }
        let now = OffsetDateTime::now_utc();
        let id = Uuid::new_v4();
        // A run's helper never outlives the run's own deadline.
        let expires_at = match parent_run {
            Some(run) => schedules::run_deadline(&mut tx, run)
                .await
                .map_err(db)?
                .map_or(now + RUN_TTL, |d| d.min(now + RUN_TTL)),
            None => now + RUN_TTL,
        };
        if expires_at <= now {
            return Err(ToolError::Refused("agent_principal"));
        }
        let body = note(&title, mode, &task);
        // The helper's conversation is its own run's: its turns act as the agent principal.
        let opened = Conversations::open_internal(
            &mut tx,
            &Internal {
                member: &member,
                agent: &who.agent,
                title: &title,
                note: &body,
                origin_request: None,
                run: Some(id),
            },
        )
        .await
        .map_err(db)?;
        let item = New {
            id,
            kind: Kind::ToolTask,
            agent: &who.agent,
            requested_by: &member,
            conversation: Some(parent_conv),
            space: who.space.as_ref(),
            expires_at,
        };
        let helper = NewHelper {
            parent_run,
            conversation: opened.id,
            title: &title,
            task: &task,
            run_mode: mode,
        };
        pending::create_helper(&mut tx, &item, &helper)
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        let mut out = pending::result(id, Kind::ToolTask, expires_at);
        out["helper"] = json!(id.to_string());
        out["run_mode"] = json!(mode.as_str());
        Ok(out)
    }

    async fn list(&self, who: &Assertion) -> Result<Value, ToolError> {
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let (member, ..) = parent(&mut tx, who).await?;
        let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "{ROW} order by p.created_at desc limit {LISTED}"
        )))
        .bind(who.agent.as_str())
        .bind(member.as_str())
        .bind(here(who)?)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        let now = OffsetDateTime::now_utc();
        Ok(json!({ "helpers": rows.iter().map(|r| shown(r, now)).collect::<Vec<_>>() }))
    }

    async fn get(&self, who: &Assertion, a: IdArgs) -> Result<Value, ToolError> {
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let (member, ..) = parent(&mut tx, who).await?;
        let r = mine(&mut tx, who, &member, a.helper).await?;
        Ok(shown(&r, OffsetDateTime::now_utc()))
    }

    async fn update(&self, who: &Assertion, a: UpdateArgs) -> Result<Value, ToolError> {
        let instructions = text(&a.instructions, MAX_TASK_CHARS, "instructions")?;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let (member, ..) = parent(&mut tx, who).await?;
        let r = mine(&mut tx, who, &member, a.helper).await?;
        let now = OffsetDateTime::now_utc();
        let open = State::parse(&r.state).is_some_and(|s| s.at(r.expires_at, now).is_open());
        if !open {
            return Err(ToolError::Refused("finished"));
        }
        sqlx::query(
            "update helpers set note = $2 \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(r.id)
        .bind(&instructions)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        // The `helper-run` consumer hands it to the helper's session (ORY-70).
        events::publish(&mut tx, Event::ToolTaskUpdated { task: r.id })
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(json!({ "helper": r.id.to_string(), "updated": true }))
    }

    async fn delete(&self, who: &Assertion, a: IdArgs) -> Result<Value, ToolError> {
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let (member, ..) = parent(&mut tx, who).await?;
        let r = mine(&mut tx, who, &member, a.helper).await?;
        // Its authority ends in this transaction; `helper-run` then stops its session.
        let ended = pending::end_helper(&mut tx, r.id, TaskOutcome::Cancelled, None)
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(json!({ "helper": r.id.to_string(), "cancelled": ended }))
    }
}

#[async_trait]
impl Tool for HelperTool {
    fn id(&self) -> &ToolId {
        &self.id
    }

    fn description(&self) -> &str {
        match self.op {
            Op::Create => {
                "Start a helper: another session of this agent that works on one task at the \
                 same time as you, with your access or less, and reports back here when done. \
                 Give it a short title and a complete task. Few may run at once."
            }
            Op::List => {
                "List the helpers you started through this agent, newest first, with their state \
                 and, once finished, their report."
            }
            Op::Get => "Read one of your helpers: its state and, once finished, its report.",
            Op::Update => "Send changed instructions to one of your running helpers.",
            Op::Delete => "Stop one of your helpers; it can do nothing more.",
        }
    }

    /// Nothing leaves through these tools: each call a helper makes is decided on its own.
    fn effect(&self, _: &Value) -> Effect {
        Effect::Read
    }

    fn input_schema(&self) -> Value {
        let id = json!({ "type": "string", "format": "uuid" });
        match self.op {
            Op::Create => json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string", "minLength": 1, "maxLength": MAX_TITLE_CHARS },
                    "task": { "type": "string", "minLength": 1, "maxLength": MAX_TASK_CHARS }
                },
                "required": ["title", "task"],
                "additionalProperties": false
            }),
            Op::List => {
                json!({ "type": "object", "properties": {}, "additionalProperties": false })
            }
            Op::Update => json!({
                "type": "object",
                "properties": {
                    "helper": id,
                    "instructions": { "type": "string", "minLength": 1, "maxLength": MAX_TASK_CHARS }
                },
                "required": ["helper", "instructions"],
                "additionalProperties": false
            }),
            Op::Get | Op::Delete => json!({
                "type": "object",
                "properties": { "helper": id },
                "required": ["helper"],
                "additionalProperties": false
            }),
        }
    }

    fn grant(&self) -> GrantRule {
        // On while the cap is above 0; a Read under a granted rule needs no standing.
        GrantRule::Builtin(settings::Name::AgentsHelpersMax, Standing::Never)
    }

    fn idempotent(&self) -> bool {
        matches!(self.op, Op::List | Op::Get | Op::Delete)
    }

    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        check(self.op, args)
    }

    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        match self.op {
            Op::Create => self.create(who, parse(&args)?).await,
            Op::List => self.list(who).await,
            Op::Get => self.get(who, parse(&args)?).await,
            Op::Update => self.update(who, parse(&args)?).await,
            Op::Delete => self.delete(who, parse(&args)?).await,
        }
    }
}

pub fn tools(store: Store) -> Vec<Arc<dyn Tool>> {
    [
        ("helpers.create", Op::Create),
        ("helpers.list", Op::List),
        ("helpers.get", Op::Get),
        ("helpers.update", Op::Update),
        ("helpers.delete", Op::Delete),
    ]
    .into_iter()
    .map(|(name, op)| {
        Arc::new(HelperTool {
            id: tool_id(name),
            op,
            store: store.clone(),
        }) as Arc<dyn Tool>
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn args_are_bounded_and_strict() {
        assert!(check(Op::Create, &json!({ "title": "a", "task": "b" })).is_ok());
        assert!(check(Op::Create, &json!({ "title": "a" })).is_err());
        assert!(
            check(
                Op::Create,
                &json!({ "title": "a", "task": "b", "run_mode": "read_write" })
            )
            .is_err(),
            "a helper's mode is the core's to choose"
        );
        assert!(text(&"x".repeat(81), MAX_TITLE_CHARS, "title").is_err());
        assert!(text("  ", MAX_TITLE_CHARS, "title").is_err());
        assert!(check(Op::Delete, &json!({ "helper": "nope" })).is_err());
        assert!(check(Op::List, &json!({ "x": 1 })).is_err());
        assert!(check(Op::Get, &json!({ "helper": "nope" })).is_err());
    }

    #[test]
    fn the_note_says_nobody_can_be_asked() {
        let n = note("Find flights", RunMode::ReadOnly, "Find two flights");
        assert!(n.contains("read_only") && n.contains("nobody to ask"));
        assert!(n.ends_with("Task: Find two flights"));
    }
}
