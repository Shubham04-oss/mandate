//! `schedule.create`, `schedule.list` and `schedule.cancel` (docs/tools.md, section 4). The gate
//! has already decided the call (and spent any approval); these act for the accountable member:
//! the speaker, or a run's creator.
use super::browser::{reject_nul, tool_id};
use super::{GrantRule, Standing, Tool, ToolError};
use crate::assertion::{Assertion, Principal};
use crate::channels::ChannelKind;
use crate::events::{self, Actor, Event};
use crate::ids::{MemberId, ToolId};
use crate::policy::{Effect, RunMode};
use crate::schedules::{self, COLUMNS, PER_AGENT, PER_ORG, Schedule, When};
use crate::settings;
use crate::store::{self, ApprovalCall, Store, StoreError, Tx};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

const MAX_TITLE_CHARS: usize = 80;
const MAX_PROMPT_CHARS: usize = 4000;

fn db(e: impl std::fmt::Display) -> ToolError {
    ToolError::Backend(e.to_string())
}

fn parse<T: serde::de::DeserializeOwned>(args: &Value) -> Result<T, ToolError> {
    reject_nul(args)?;
    // serde's text can quote the input; the agent gets ours.
    serde_json::from_value(args.clone())
        .map_err(|_| ToolError::InvalidArgs("arguments do not match the schema".into()))
}

fn rfc3339(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

/// The member a call acts for: the speaker, or the creator of the run's schedule (the gate has
/// checked the run is live for this agent).
async fn accountable(tx: &mut Tx, who: &Assertion) -> Result<MemberId, ToolError> {
    match who.principal() {
        Some(Principal::Member(m)) => Ok(m),
        Some(Principal::Agent { run }) => {
            let by: Option<String> = sqlx::query_scalar(
                "select s.created_by from schedule_runs r join schedules s \
                   on s.tenant_id = r.tenant_id and s.id = r.schedule \
                 where r.tenant_id = current_setting('mandate.tenant', true) and r.id = $1 \
                 and s.agent = $2",
            )
            .bind(run)
            .bind(who.agent.as_str())
            .fetch_optional(&mut **tx)
            .await
            .map_err(db)?;
            let by = by.ok_or(ToolError::Refused("agent_principal"))?;
            MemberId::parse(&by).map_err(db)
        }
        None => Err(ToolError::Refused("agent_principal")),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateArgs {
    title: String,
    prompt: String,
    when: Value,
    #[serde(default)]
    run_mode: Option<RunMode>,
}

struct Create {
    title: String,
    prompt: String,
    when: When,
    run_mode: RunMode,
}

fn create_args(args: &Value, now: OffsetDateTime) -> Result<Create, ToolError> {
    let a: CreateArgs = parse(args)?;
    let title = a.title.trim();
    let prompt = a.prompt.trim();
    let n = |s: &str| s.chars().count();
    if title.is_empty() || n(title) > MAX_TITLE_CHARS {
        return Err(ToolError::InvalidArgs(
            "title must be 1 to 80 characters".into(),
        ));
    }
    if prompt.is_empty() || n(prompt) > MAX_PROMPT_CHARS {
        return Err(ToolError::InvalidArgs(
            "prompt must be 1 to 4000 characters".into(),
        ));
    }
    let when = When::parse(&a.when, now).map_err(|e| ToolError::InvalidArgs(e.to_string()))?;
    Ok(Create {
        title: title.to_owned(),
        prompt: prompt.to_owned(),
        when,
        // A new schedule reads only unless its creator asked (and its approval showed) more.
        run_mode: a.run_mode.unwrap_or(RunMode::ReadOnly),
    })
}

/// `schedule.create`: a Write whose standing is `schedules.creation` (asks by default), so the
/// approval a decider gave binds the exact title, prompt, timing, mode and conversation.
pub struct CreateTool {
    id: ToolId,
    store: Store,
}

#[async_trait]
impl Tool for CreateTool {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Create a recurring (cron and IANA time zone, at most hourly) or one-time run of this \
         agent with a task prompt, in this conversation's place. A run has nobody to ask, so its \
         run_mode (default read_only) limits what it may do. Usually needs approval."
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::Write
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "title": { "type": "string", "minLength": 1, "maxLength": MAX_TITLE_CHARS },
                "prompt": { "type": "string", "minLength": 1, "maxLength": MAX_PROMPT_CHARS },
                "when": {
                    "oneOf": [
                        {
                            "type": "object",
                            "properties": {
                                "cron": { "type": "string", "description": "5 fields" },
                                "timezone": { "type": "string", "description": "IANA zone" }
                            },
                            "required": ["cron", "timezone"],
                            "additionalProperties": false
                        },
                        {
                            "type": "object",
                            "properties": { "at": { "type": "string", "format": "date-time" } },
                            "required": ["at"],
                            "additionalProperties": false
                        }
                    ]
                },
                "run_mode": { "type": "string", "enum": ["read_only", "writes_ask", "read_write"] }
            },
            "required": ["title", "prompt", "when"],
            "additionalProperties": false
        })
    }
    fn grant(&self) -> GrantRule {
        GrantRule::Builtin(
            settings::Name::ToolsSchedules,
            Standing::Setting(settings::Name::SchedulesCreation),
        )
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        create_args(args, OffsetDateTime::now_utc()).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let now = OffsetDateTime::now_utc();
        let c = create_args(&args, now)?;
        // Standing work is a person's to create; a run cannot make more runs.
        let member = who.speaker().ok_or(ToolError::Refused("agent_principal"))?;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        if !store::may_use_agent(&mut tx, member, &who.agent)
            .await
            .map_err(db)?
        {
            return Err(ToolError::Refused("guest"));
        }
        let (target, space) = match &who.space {
            None => (ChannelKind::Web, None),
            Some(space) => {
                let kind: Option<String> = sqlx::query_scalar(
                    "select i.kind from channel_spaces s join channel_installations i \
                       on i.tenant_id = s.tenant_id and i.id = s.installation \
                     where s.tenant_id = current_setting('mandate.tenant', true) and s.id = $1 \
                     and i.disabled_at is null",
                )
                .bind(space.as_str())
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?;
                // WhatsApp and SMS targets are not in this phase (tools.md 4.1).
                if kind.as_deref() != Some("slack") {
                    return Err(ToolError::Refused("not_available"));
                }
                (ChannelKind::Slack, Some(space.clone()))
            }
        };
        // One create per tenant at a time, so concurrent ones cannot pass the caps together.
        sqlx::query(
            "select pg_advisory_xact_lock(hashtextextended('schedule.create:' \
               || current_setting('mandate.tenant', true), 0))",
        )
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let (agent_n, org_n): (i64, i64) = sqlx::query_as(
            "select count(*) filter (where agent = $1), count(*) from schedules \
             where tenant_id = current_setting('mandate.tenant', true) and state <> 'removed'",
        )
        .bind(who.agent.as_str())
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if agent_n >= PER_AGENT || org_n >= PER_ORG {
            return Err(ToolError::Refused("limit"));
        }
        // The approval the gate spent on this call, read from the `run` audit row it just
        // committed for it: none when it ran under standing. An approval links one schedule only.
        let binding = ApprovalCall {
            agent: &who.agent,
            member,
            tool: &self.id,
            args: &args,
            conversation: who.conversation,
        }
        .binding();
        let approval: Option<Uuid> = sqlx::query_scalar(
            "select a.id from approvals a where a.tenant_id = current_setting('mandate.tenant', true) \
             and a.agent = $1 and a.binding = $2 and a.used_at is not null \
             and a.id = (select u.approval_id from audit u \
               where u.tenant_id = current_setting('mandate.tenant', true) and u.agent = $1 \
               and u.member = $3 and u.tool = $4 and u.args_hash = $5 and u.decision = 'run' \
               and u.principal_kind = 'member' order by u.id desc limit 1) \
             and not exists (select 1 from schedules s where s.tenant_id = a.tenant_id \
               and s.approval = a.id)",
        )
        .bind(who.agent.as_str())
        .bind(binding.as_slice())
        .bind(member.as_str())
        .bind(self.id.as_str())
        .bind(crate::gate::args_hash(&args).as_slice())
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let id = Uuid::new_v4();
        let (cron, timezone, run_at) = match &c.when {
            When::Cron { cron, timezone } => (Some(cron.clone()), timezone.clone(), None),
            When::At(at) => (None, "UTC".to_owned(), Some(*at)),
        };
        sqlx::query(
            "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
               run_at, target, space, run_mode, state, approval) \
             values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, \
               'active', $12)",
        )
        .bind(id)
        .bind(who.agent.as_str())
        .bind(member.as_str())
        .bind(&c.title)
        .bind(&c.prompt)
        .bind(cron)
        .bind(timezone)
        .bind(run_at)
        .bind(target.as_str())
        .bind(space.as_ref().map(|s| s.as_str()))
        .bind(c.run_mode.as_str())
        .bind(approval)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let event = Event::ScheduleCreated {
            schedule: id,
            agent: who.agent.clone(),
            by: member.clone(),
            run_mode: c.run_mode,
            target,
        };
        events::publish(&mut tx, event).await.map_err(db)?;
        let effective = schedules::effective_mode(&mut tx, &who.agent, c.run_mode)
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(json!({
            "schedule": id.to_string(),
            "next_run_at": c.when.next_after(now).map(rfc3339),
            "run_mode": effective,
        }))
    }
}

/// `schedule.list`: this agent's schedules the accountable member may see, each with its
/// effective run mode.
pub struct ListTool {
    id: ToolId,
    store: Store,
}

/// The agent's live schedules `member` may see: all of them for a decider, else their own.
async fn visible(
    tx: &mut Tx,
    who: &Assertion,
    member: &MemberId,
) -> Result<Vec<Schedule>, StoreError> {
    let all = schedules::decides(tx, member, &who.agent).await?;
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {COLUMNS} from schedules where tenant_id = current_setting('mandate.tenant', true) \
         and agent = $1 and state <> 'removed' and ($2 or created_by = $3) order by created_at, id"
    )))
    .bind(who.agent.as_str())
    .bind(all)
    .bind(member.as_str())
    .fetch_all(&mut **tx)
    .await?;
    rows.iter().map(Schedule::from_row).collect()
}

#[async_trait]
impl Tool for ListTool {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "List this agent's schedules you may see, with their timing, effective run mode, state \
         and next run."
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::Read
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }
    fn grant(&self) -> GrantRule {
        GrantRule::Builtin(settings::Name::ToolsSchedules, Standing::Never)
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Empty {}
        parse::<Empty>(args).map(drop)
    }
    async fn call(&self, who: &Assertion, _: Value) -> Result<Value, ToolError> {
        let now = OffsetDateTime::now_utc();
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let member = accountable(&mut tx, who).await?;
        let mut out = vec![];
        for s in visible(&mut tx, who, &member).await.map_err(db)? {
            let mode = schedules::effective_mode(&mut tx, &s.agent, s.run_mode)
                .await
                .map_err(db)?;
            out.push(json!({
                "id": s.id.to_string(),
                "title": s.title,
                "when": s.when.to_json(),
                "run_mode": mode,
                "state": s.state,
                "next_run_at": s.next_run_at(now).map(rfc3339),
            }));
        }
        Ok(json!({ "schedules": out }))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CancelArgs {
    schedule: Uuid,
}

/// `schedule.cancel`: removes one schedule its creator or a decider of the agent may change;
/// removing only narrows, so it runs without asking.
pub struct CancelTool {
    id: ToolId,
    store: Store,
}

#[async_trait]
impl Tool for CancelTool {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Remove one of this agent's schedules; it never runs again."
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::Write
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "schedule": { "type": "string", "format": "uuid" } },
            "required": ["schedule"],
            "additionalProperties": false
        })
    }
    fn grant(&self) -> GrantRule {
        GrantRule::Builtin(settings::Name::ToolsSchedules, Standing::Always)
    }
    fn idempotent(&self) -> bool {
        true
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        parse::<CancelArgs>(args).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let a: CancelArgs = parse(&args)?;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let member = accountable(&mut tx, who).await?;
        let s = schedules::load(&mut tx, a.schedule, true)
            .await
            .map_err(db)?;
        // Another agent's, or one this member may not change, is reported as absent.
        let Some(s) = s.filter(|s| s.agent == who.agent) else {
            return Err(ToolError::Refused("not_found"));
        };
        if !schedules::may_manage(&mut tx, &member, false, &s)
            .await
            .map_err(db)?
        {
            return Err(ToolError::Refused("not_found"));
        }
        schedules::remove(&mut tx, s.id, Actor::Member(member))
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(json!({ "removed": true }))
    }
}

pub fn tools(store: Store) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(CreateTool {
            id: tool_id("schedule.create"),
            store: store.clone(),
        }),
        Arc::new(ListTool {
            id: tool_id("schedule.list"),
            store: store.clone(),
        }),
        Arc::new(CancelTool {
            id: tool_id("schedule.cancel"),
            store,
        }),
    ]
}
