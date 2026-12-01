//! A team's bots (ORY-193). Org owners and admins, and the team's admins, create, rename,
//! describe, pause, resume and remove them; any team member or org admin reads them. A new bot
//! has no grants: admins grant through `/v1/grants`.
use crate::api::agents::{AGENT_COLS, AGENT_JOINS, agent_name, agent_view};
use crate::api::org::is_admin;
use crate::api::session::Session;
use crate::api::teams::{invisible, limited, managed, team_id};
use crate::api::{ApiError, ApiState, Input};
use crate::events::{self, Actor, AgentChange, AgentOff, Event};
use crate::gate::args_hash;
use crate::ids::{AgentId, TeamId, ToolId};
use crate::store::{self, AuditEntry, StoreError, Tx};
use crate::teams;
use axum::Json;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch};
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/org/teams/{id}/agents", get(list).post(create))
        .route(
            "/v1/org/teams/{id}/agents/{agent}",
            patch(update).delete(remove),
        )
}

/// A description's longest, in characters.
const MAX_DESCRIPTION_CHARS: usize = 280;

// Only an `admin` stop reaches this: a deleted team's bots (`owner_removed`) are not found.
const NOT_PAUSED: ApiError =
    ApiError::conflict("This bot was turned off outside its team, so it can't be resumed here.");

/// Whitespace collapsed; at most 280 characters with no control or invisible format characters,
/// else `invalid_input`. Empty clears it.
fn description(raw: &str) -> Result<Option<String>, ApiError> {
    let d = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if d.chars().count() > MAX_DESCRIPTION_CHARS
        || d.chars().any(|c| c.is_control() || invisible(c))
    {
        return Err(ApiError::invalid_input());
    }
    Ok((!d.is_empty()).then_some(d))
}

fn agent_id(raw: &str) -> Result<AgentId, ApiError> {
    AgentId::parse(raw).map_err(|_| ApiError::not_found())
}

/// The agent as the routes show it.
async fn view(tx: &mut Tx, agent: &AgentId) -> Result<Value, ApiError> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {AGENT_COLS} from agents g {AGENT_JOINS} \
         where g.tenant_id = current_setting('mandate.tenant', true) and g.id = $1"
    )))
    .bind(agent.as_str())
    .fetch_one(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    Ok(agent_view(&row, agent.as_str()).map_err(StoreError::from)?)
}

/// Whether a team bot is on, and why not.
struct Bot {
    disabled: bool,
    reason: Option<String>,
}

/// The team's bot, its row locked so changes to one bot never interleave; `None` if it is not
/// this team's or was removed.
async fn bot(tx: &mut Tx, team: &TeamId, agent: &AgentId) -> Result<Option<Bot>, StoreError> {
    let row: Option<(bool, Option<String>)> = sqlx::query_as(
        "select disabled, disabled_reason from agents \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 \
         and kind = 'team' and owner_team = $2 and disabled_reason is distinct from 'removed' \
         for update",
    )
    .bind(agent.as_str())
    .bind(team.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(disabled, reason)| Bot { disabled, reason }))
}

/// One change's audit row, in its transaction; text only by hash, as the rename's is.
async fn audit(
    tx: &mut Tx,
    agent: &AgentId,
    session: &Session,
    tool: &str,
    decision: &str,
    args: Value,
) -> Result<(), StoreError> {
    let entry = AuditEntry {
        agent: agent.clone(),
        member: session.member.clone(),
        tool: ToolId::parse(tool)?,
        args_hash: args_hash(&args),
        // Not a call's decision, so Activity's feed leaves it out.
        decision: decision.into(),
        reason: None,
        approval_id: None,
        approved_by: None,
    };
    store::audit(tx, &entry).await
}

fn actor(session: &Session) -> Actor {
    Actor::Member(session.member.clone())
}

/// `GET /v1/org/teams/{id}/agents`: the team's bots, paused ones marked so, removed ones gone.
/// Team members and org owners and admins only (403); another org's team is not found.
async fn list(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    // A plain read: listing never waits behind, or blocks, a change to the team.
    let exists: bool = sqlx::query_scalar(
        "select exists (select 1 from teams \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
    )
    .bind(id.as_str())
    .fetch_one(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    if !exists {
        return Err(ApiError::not_found());
    }
    let member = teams::role_in(&mut tx, &id, &session.member)
        .await?
        .is_some();
    if !member && !is_admin(&mut tx, &session).await? {
        return Err(ApiError::forbidden());
    }
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {AGENT_COLS} from agents g {AGENT_JOINS} \
         where g.tenant_id = current_setting('mandate.tenant', true) and g.kind = 'team' \
         and g.owner_team = $1 and g.disabled_reason is distinct from 'removed' \
         order by lower(g.name), g.id"
    )))
    .bind(id.as_str())
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let items = rows
        .iter()
        .map(|r| agent_view(r, ""))
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewBot {
    name: String,
    #[serde(default)]
    description: Option<String>,
}

/// `POST /v1/org/teams/{id}/agents`: 201 with the new bot, enabled and with no grants.
#[tracing::instrument(name = "team_agents.create", skip_all, fields(member = %session.member, team = %id, agent = tracing::field::Empty))]
async fn create(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
    Input(body): Input<NewBot>,
) -> Result<Response, ApiError> {
    let id = team_id(&id)?;
    let name = agent_name(&body.name)?;
    let description = body.description.as_deref().map(description).transpose()?;
    let description = description.flatten();
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    // The team's row stays locked, so a bot is never made for a team being deleted.
    managed(&mut tx, &session, &id).await?;
    let agent =
        AgentId::parse(&format!("bot-{}", Uuid::new_v4().simple())).map_err(StoreError::from)?;
    tracing::Span::current().record("agent", agent.as_str());
    sqlx::query(
        "insert into agents (tenant_id, id, kind, owner_team, name, description) \
         values (current_setting('mandate.tenant'), $1, 'team', $2, $3, $4)",
    )
    .bind(agent.as_str())
    .bind(id.as_str())
    .bind(&name)
    .bind(&description)
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let args = json!({ "name": name, "description": description });
    audit(
        &mut tx,
        &agent,
        &session,
        "agent.create",
        "agent_created",
        args,
    )
    .await?;
    let event = Event::AgentCreated {
        agent: agent.clone(),
        team: id.clone(),
        actor: actor(&session),
    };
    events::publish(&mut tx, event).await?;
    let v = view(&mut tx, &agent).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok((StatusCode::CREATED, Json(v)).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BotPatch {
    #[serde(default)]
    name: Option<String>,
    /// An empty one clears it.
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    paused: Option<bool>,
}

type Query<'q> = sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments>;

/// Runs one update of the locked bot; true if it changed it.
async fn changed(tx: &mut Tx, q: Query<'_>) -> Result<bool, StoreError> {
    Ok(q.execute(&mut **tx).await?.rows_affected() > 0)
}

/// `PATCH /v1/org/teams/{id}/agents/{agent}`: 200 with the bot. Renames, describes, pauses or
/// resumes it; resuming undoes only a pause (409 for a bot an org admin turned off). 404 if it is
/// not this team's bot or was removed.
#[tracing::instrument(name = "team_agents.update", skip_all, fields(member = %session.member, team = %id, agent = %agent))]
async fn update(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path((id, agent)): Path<(String, String)>,
    Input(body): Input<BotPatch>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let agent = agent_id(&agent)?;
    let name = body.name.as_deref().map(agent_name).transpose()?;
    let described = body.description.as_deref().map(description).transpose()?;
    if name.is_none() && described.is_none() && body.paused.is_none() {
        return Err(ApiError::invalid_input());
    }
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    managed(&mut tx, &session, &id).await?;
    let bot = bot(&mut tx, &id, &agent)
        .await?
        .ok_or_else(ApiError::not_found)?;
    // Checked before any change, so a refused resume changes nothing else either.
    if body.paused == Some(false) && bot.disabled && bot.reason.as_deref() != Some("paused") {
        return Err(NOT_PAUSED);
    }
    let a = agent.as_str();
    if let Some(name) = &name {
        let q = sqlx::query(
            "update agents set name = $2 where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1 and name is distinct from $2",
        );
        if changed(&mut tx, q.bind(a).bind(name)).await? {
            let args = json!({ "name": name });
            audit(
                &mut tx,
                &agent,
                &session,
                "agent.rename",
                "agent_renamed",
                args,
            )
            .await?;
            updated(&mut tx, &agent, AgentChange::Renamed, &session).await?;
        }
    }
    if let Some(d) = &described {
        let q = sqlx::query(
            "update agents set description = $2 where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1 and description is distinct from $2",
        );
        if changed(&mut tx, q.bind(a).bind(d)).await? {
            let args = json!({ "description": d });
            audit(
                &mut tx,
                &agent,
                &session,
                "agent.describe",
                "agent_described",
                args,
            )
            .await?;
            updated(&mut tx, &agent, AgentChange::Described, &session).await?;
        }
    }
    match body.paused {
        // A bot already off for another reason keeps that reason.
        Some(true) => {
            let q = sqlx::query(
                "update agents set disabled = true, disabled_reason = 'paused' \
                 where tenant_id = current_setting('mandate.tenant', true) and id = $1 and not disabled",
            );
            if changed(&mut tx, q.bind(a)).await? {
                audit(
                    &mut tx,
                    &agent,
                    &session,
                    "agent.pause",
                    "agent_paused",
                    json!({}),
                )
                .await?;
                let event = Event::AgentDisabled {
                    agent: agent.clone(),
                    reason: AgentOff::Paused,
                    actor: actor(&session),
                };
                events::publish(&mut tx, event).await?;
            }
        }
        Some(false) => {
            let q = sqlx::query(
                "update agents set disabled = false, disabled_reason = null \
                 where tenant_id = current_setting('mandate.tenant', true) and id = $1 \
                 and disabled and disabled_reason = 'paused'",
            );
            if changed(&mut tx, q.bind(a)).await? {
                audit(
                    &mut tx,
                    &agent,
                    &session,
                    "agent.resume",
                    "agent_resumed",
                    json!({}),
                )
                .await?;
                updated(&mut tx, &agent, AgentChange::Resumed, &session).await?;
            }
        }
        None => {}
    }
    let v = view(&mut tx, &agent).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(v))
}

async fn updated(
    tx: &mut Tx,
    agent: &AgentId,
    change: AgentChange,
    session: &Session,
) -> Result<(), StoreError> {
    let event = Event::AgentUpdated {
        agent: agent.clone(),
        change,
        actor: actor(session),
    };
    events::publish(tx, event).await
}

/// `DELETE /v1/org/teams/{id}/agents/{agent}`: 204. The bot is disabled for good and kept, so its
/// audit and conversations still resolve; its grants and unspent approvals go, as a team
/// delete's do. 404 if it is not this team's bot or was already removed.
#[tracing::instrument(name = "team_agents.remove", skip_all, fields(member = %session.member, team = %id, agent = %agent))]
async fn remove(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path((id, agent)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let id = team_id(&id)?;
    let agent = agent_id(&agent)?;
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    managed(&mut tx, &session, &id).await?;
    bot(&mut tx, &id, &agent)
        .await?
        .ok_or_else(ApiError::not_found)?;
    let t = "current_setting('mandate.tenant', true)";
    for q in [
        format!(
            "delete from grants where tenant_id = {t} and principal_kind = 'agent' and principal_id = $1"
        ),
        format!("delete from approvals where tenant_id = {t} and used_at is null and agent = $1"),
        format!(
            "update agents set disabled = true, disabled_reason = 'removed' where tenant_id = {t} and id = $1"
        ),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(q))
            .bind(agent.as_str())
            .execute(&mut *tx)
            .await
            .map_err(StoreError::from)?;
    }
    audit(
        &mut tx,
        &agent,
        &session,
        "agent.remove",
        "agent_removed",
        json!({}),
    )
    .await?;
    let event = Event::AgentDisabled {
        agent: agent.clone(),
        reason: AgentOff::Removed,
        actor: actor(&session),
    };
    events::publish(&mut tx, event).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::description;

    #[test]
    fn descriptions_are_up_to_280_visible_characters_and_empty_clears() {
        assert_eq!(
            description("  Answers  \n billing questions ").unwrap(),
            Some("Answers billing questions".into())
        );
        assert_eq!(
            description("é".repeat(280).as_str())
                .unwrap()
                .unwrap()
                .chars()
                .count(),
            280
        );
        assert_eq!(description("").unwrap(), None);
        assert_eq!(description(" \t ").unwrap(), None);
        for bad in [
            "a".repeat(281),
            "bell\u{7}".into(),
            "evil\u{202e}gnp".into(),
            "zero\u{200b}width".into(),
        ] {
            assert!(description(&bad).is_err(), "{bad:?}");
        }
    }
}
