//! Sharing a chat into a team (ORY-208). A chat stays private until its owner shares it into a
//! team they belong to; that team's current members then read it, read-only
//! (`conversations::READER`). The owner, or that team's admins, unshare it. Each change writes an
//! audit row and publishes its event (ids only) in its transaction.
use crate::api::conversations::{READER, change_limited, conversation_id, conversation_json};
use crate::api::session::Session;
use crate::api::teams::team_id;
use crate::api::{ApiError, ApiState, Input};
use crate::events::{self, Event};
use crate::gate::args_hash;
use crate::ids::{AgentId, TeamId, ToolId};
use crate::store::{self, AuditEntry, StoreError, Tx};
use crate::teams::{self, TeamRole};
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, post};
use axum::{Json, Router};
use http::StatusCode;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

pub fn routes() -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/conversations/{id}/shares", post(share))
        .route("/v1/conversations/{id}/shares/{team}", delete(unshare))
}

// A channel thread holds other people's words, which only they may choose to show a team.
const NOT_WEB: ApiError = ApiError::conflict("Only a web chat can be shared.");

/// The chat's owner, agent and channel.
struct Chat {
    owner: String,
    agent: String,
    channel: String,
}

/// The chat the caller may read, locked so two changes to it never publish crossed events; 404
/// for anyone else, another tenant included.
async fn readable(tx: &mut Tx, id: Uuid, session: &Session) -> Result<Chat, ApiError> {
    let row: Option<(String, String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select c.member, c.agent, c.channel from conversations c \
         where c.tenant_id = current_setting('mandate.tenant', true) and c.id = $1 and {READER} \
         for update of c"
    )))
    .bind(id)
    .bind(session.member.as_str())
    .fetch_optional(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    let (owner, agent, channel) = row.ok_or_else(ApiError::not_found)?;
    Ok(Chat {
        owner,
        agent,
        channel,
    })
}

/// One change's audit row, in its transaction: not a call's decision, so Activity leaves it out.
async fn audit(
    tx: &mut Tx,
    chat: &Chat,
    session: &Session,
    (tool, decision): (&str, &str),
    id: Uuid,
    team: &TeamId,
) -> Result<(), StoreError> {
    let entry = AuditEntry {
        agent: AgentId::parse(&chat.agent)?,
        member: session.member.clone(),
        tool: ToolId::parse(tool)?,
        args_hash: args_hash(&json!({ "conversation": id, "team": team })),
        decision: decision.into(),
        reason: None,
        approval_id: None,
        approved_by: None,
    };
    store::audit(tx, &entry).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ShareBody {
    team: TeamId,
}

/// `POST /v1/conversations/{id}/shares` with `{ team }`: the owner shares their web chat into a
/// team they are in. 201 with the chat, or 200 if it already was; 403 for another reader or a
/// team they are not in, 404 for a chat they can't read or a team not in this org, 409 for a
/// channel thread.
#[tracing::instrument(name = "conversations.share", skip_all, fields(member = %session.member, team = %body.team))]
async fn share(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Path(raw): Path<String>,
    Input(body): Input<ShareBody>,
) -> Result<Response, ApiError> {
    let id = conversation_id(&raw)?;
    change_limited(&api, &session).await?;
    let mut tx = api.store.begin(&session.tenant).await?;
    let chat = readable(&mut tx, id, &session).await?;
    if chat.owner != session.member.as_str() {
        return Err(ApiError::forbidden());
    }
    if chat.channel != "web" {
        return Err(NOT_WEB);
    }
    // Waits for a delete of the team under way, then finds it gone; a later delete waits for
    // this commit and takes the share with it.
    let team: Option<i32> = sqlx::query_scalar(
        "select 1 from teams where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 for key share",
    )
    .bind(body.team.as_str())
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    if team.is_none() {
        return Err(ApiError::not_found());
    }
    if teams::role_in(&mut tx, &body.team, &session.member)
        .await?
        .is_none()
    {
        return Err(ApiError::forbidden());
    }
    let added = sqlx::query(
        "insert into conversation_shares (tenant_id, conversation, team, shared_by) \
         values (current_setting('mandate.tenant'), $1, $2, $3) on conflict do nothing",
    )
    .bind(id)
    .bind(body.team.as_str())
    .bind(session.member.as_str())
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?
    .rows_affected()
        == 1;
    if added {
        let what = ("conversation.share", "conversation_shared");
        audit(&mut tx, &chat, &session, what, id, &body.team).await?;
        let event = Event::ConversationShared {
            conversation: id,
            team: body.team.clone(),
            by: session.member.clone(),
        };
        events::publish(&mut tx, event).await?;
    }
    let v = conversation_json(&mut tx, id, &session.member).await?;
    tx.commit().await.map_err(StoreError::from)?;
    let status = if added {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(v)).into_response())
}

/// `DELETE /v1/conversations/{id}/shares/{team}`: 204; the team's members stop reading it at
/// once. The owner or that team's admins only (403); 404 if it isn't shared into that team or the
/// caller can't read it.
#[tracing::instrument(name = "conversations.unshare", skip_all, fields(member = %session.member, team = %team))]
async fn unshare(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Path((raw, team)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let id = conversation_id(&raw)?;
    let team = team_id(&team)?;
    change_limited(&api, &session).await?;
    let mut tx = api.store.begin(&session.tenant).await?;
    let chat = readable(&mut tx, id, &session).await?;
    let owner = chat.owner == session.member.as_str();
    if !owner && teams::role_in(&mut tx, &team, &session.member).await? != Some(TeamRole::Admin) {
        return Err(ApiError::forbidden());
    }
    let gone = sqlx::query(
        "delete from conversation_shares where tenant_id = current_setting('mandate.tenant', true) \
         and conversation = $1 and team = $2",
    )
    .bind(id)
    .bind(team.as_str())
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?
    .rows_affected();
    if gone == 0 {
        return Err(ApiError::not_found());
    }
    let what = ("conversation.unshare", "conversation_unshared");
    audit(&mut tx, &chat, &session, what, id, &team).await?;
    let event = Event::ConversationUnshared {
        conversation: id,
        team,
        by: session.member.clone(),
    };
    events::publish(&mut tx, event).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(StatusCode::NO_CONTENT)
}
