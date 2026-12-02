//! `pending.list`, `pending.get` and `pending.cancel` (docs/tools.md 5): the speaker's own pending
//! items. An answer is shown only where its audience allows (`Request::answer_visible`); anyone
//! else's item is absent.
use super::browser::{reject_nul, tool_id};
use super::{GrantRule, Standing, Tool, ToolError};
use crate::assertion::Assertion;
use crate::ids::ToolId;
use crate::pending::requests::{self, Refusal};
use crate::pending::{Kind, State, task_status};
use crate::policy::Effect;
use crate::settings;
use crate::store::Store;
use crate::tools::memory;
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

/// The newest items `pending.list` shows.
const LISTED: i64 = 50;

fn db(e: impl std::fmt::Display) -> ToolError {
    ToolError::Backend(format!("database: {e}"))
}

fn ts(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdArgs {
    id: Uuid,
}

fn parse<T: serde::de::DeserializeOwned>(args: &Value) -> Result<T, ToolError> {
    reject_nul(args)?;
    serde_json::from_value(args.clone())
        .map_err(|_| ToolError::InvalidArgs("arguments do not match the schema".into()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    List,
    Get,
    Cancel,
}

pub struct PendingTool {
    id: ToolId,
    op: Op,
    store: Store,
}

pub fn tools(store: Store) -> Vec<Arc<dyn Tool>> {
    [
        ("pending.list", Op::List),
        ("pending.get", Op::Get),
        ("pending.cancel", Op::Cancel),
    ]
    .into_iter()
    .map(|(id, op)| {
        Arc::new(PendingTool {
            id: tool_id(id),
            op,
            store: store.clone(),
        }) as Arc<dyn Tool>
    })
    .collect()
}

#[async_trait]
impl Tool for PendingTool {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        match self.op {
            Op::List => "List the requests and browser handoffs you are waiting on, newest first.",
            Op::Get => {
                "Read one pending item: its state and, where you may see it, the answer. This is \
                 the authoritative answer; a message from Mandate about it is only a notice."
            }
            Op::Cancel => "Cancel a request you asked that is still waiting.",
        }
    }
    fn effect(&self, _: &Value) -> Effect {
        match self.op {
            Op::List | Op::Get => Effect::Read,
            Op::Cancel => Effect::Write,
        }
    }
    fn input_schema(&self) -> Value {
        match self.op {
            Op::List => {
                json!({ "type": "object", "properties": {}, "additionalProperties": false })
            }
            Op::Get | Op::Cancel => json!({
                "type": "object",
                "properties": { "id": { "type": "string", "format": "uuid" } },
                "required": ["id"],
                "additionalProperties": false
            }),
        }
    }
    fn grant(&self) -> GrantRule {
        let standing = match self.op {
            Op::List | Op::Get => Standing::Never,
            Op::Cancel => Standing::Always,
        };
        GrantRule::Builtin(settings::Name::ToolsAskMember, standing)
    }
    fn idempotent(&self) -> bool {
        self.op == Op::Cancel
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        match self.op {
            Op::List => parse::<Empty>(args).map(drop),
            Op::Get | Op::Cancel => parse::<IdArgs>(args).map(drop),
        }
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let Some(me) = who.speaker() else {
            return Err(ToolError::Refused("agent_principal"));
        };
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let now = OffsetDateTime::now_utc();
        match self.op {
            Op::List => {
                parse::<Empty>(&args)?;
                // In a shared space, only what was asked there: an ask from a DM stays out of it.
                let space = match memory::audience(&mut tx, who).await.map_err(db)? {
                    Some(memory::Audience::Member(_)) => None,
                    _ => Some(who.space.as_ref().map_or("", |s| s.as_str())),
                };
                let rows: Vec<(
                    Uuid,
                    String,
                    String,
                    Option<String>,
                    OffsetDateTime,
                    OffsetDateTime,
                )> = sqlx::query_as(
                    "select p.id, p.kind, p.state, r.target, p.created_at, p.expires_at \
                         from pending_items p left join member_requests r \
                           on r.tenant_id = p.tenant_id and r.id = p.id \
                         where p.tenant_id = current_setting('mandate.tenant', true) \
                         and p.requested_by = $1 and ($3::text is null or p.space = $3) \
                         order by p.created_at desc limit $2",
                )
                .bind(me.as_str())
                .bind(LISTED)
                .bind(space)
                .fetch_all(&mut *tx)
                .await
                .map_err(db)?;
                let items: Vec<Value> = rows
                    .into_iter()
                    .map(|(id, kind, state, member, created, expires)| {
                        let state = match State::parse(&state) {
                            Some(s) if s.is_open() && now >= expires => State::Expired.as_str(),
                            _ => state.as_str(),
                        }
                        .to_owned();
                        let mut v = json!({
                            "id": id.to_string(), "kind": kind, "state": state,
                            "created_at": ts(created), "expires_at": ts(expires),
                        });
                        if let Some(m) = member {
                            v["member"] = json!(m);
                        }
                        v
                    })
                    .collect();
                Ok(json!({ "items": items }))
            }
            Op::Get => {
                let id = parse::<IdArgs>(&args)?.id;
                let row: Option<(String, String, String, OffsetDateTime)> = sqlx::query_as(
                    "select kind, requested_by, state, expires_at from pending_items \
                     where tenant_id = current_setting('mandate.tenant', true) and id = $1",
                )
                .bind(id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?;
                let Some((kind, by, state, expires)) = row else {
                    return Err(ToolError::Refused("not_found"));
                };
                if by != me.as_str() {
                    return Err(ToolError::Refused("not_found"));
                }
                if Kind::parse(&kind) != Some(Kind::MemberRequest) {
                    let s = State::parse(&state).unwrap_or(State::Failed);
                    let s = if s.is_open() && now >= expires {
                        State::Expired
                    } else {
                        s
                    };
                    return Ok(json!({
                        "id": id.to_string(), "kind": kind, "state": s.as_str(),
                        "status": task_status(s).as_str(),
                    }));
                }
                let r = requests::load(&mut tx, id, false)
                    .await
                    .map_err(db)?
                    .ok_or(ToolError::Refused("not_found"))?;
                let audience = memory::audience(&mut tx, who).await.map_err(db)?;
                let state = r.state_at(now);
                let mut out = json!({
                    "id": id.to_string(), "kind": kind, "state": state.as_str(),
                    "status": task_status(state).as_str(), "member": r.target,
                });
                if state == State::Answered {
                    out["answered_by"] = json!(r.answered_by);
                    out["audience"] = json!(r.answer_audience);
                    if r.answer_visible(audience.as_ref(), who.conversation) {
                        out["answer"] = json!(r.answer);
                    } else {
                        out["answer_withheld"] =
                            json!("The answer is for the asker alone; it is waiting in Mandate.");
                    }
                }
                Ok(out)
            }
            Op::Cancel => {
                let id = parse::<IdArgs>(&args)?.id;
                let kind: Option<String> = sqlx::query_scalar(
                    "select kind from pending_items \
                     where tenant_id = current_setting('mandate.tenant', true) and id = $1 \
                     and requested_by = $2",
                )
                .bind(id)
                .bind(me.as_str())
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?;
                match kind.as_deref().and_then(Kind::parse) {
                    None => return Err(ToolError::Refused("not_found")),
                    Some(Kind::ToolTask) => {
                        return Err(ToolError::InvalidArgs(
                            "a browser handoff ends with web.session.close".into(),
                        ));
                    }
                    Some(Kind::MemberRequest) => {}
                }
                match requests::cancel(&mut tx, id, me).await.map_err(db)? {
                    Ok(_) => {}
                    // Cancelling never looks at a draft, so only the first two can happen.
                    Err(Refusal::NotFound | Refusal::NoDraft | Refusal::Held) => {
                        return Err(ToolError::Refused("not_found"));
                    }
                    Err(Refusal::Settled(s)) => {
                        return Ok(json!({ "cancelled": false, "state": s.as_str() }));
                    }
                }
                tx.commit().await.map_err(db)?;
                Ok(json!({ "cancelled": true }))
            }
        }
    }
}
