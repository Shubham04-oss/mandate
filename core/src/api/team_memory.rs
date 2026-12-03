//! A team's memory and instructions (ORY-211). The team's members and org admins read them; its
//! admins and org admins add and forget entries and set the instructions. The team's bots recall
//! them for people on the team (`tools::memory`). A member's own memory reaches a team only by an
//! explicit copy here.
use crate::api::org::is_admin;
use crate::api::session::Session;
use crate::api::teams::{invisible, limited, managed, team_id};
use crate::api::{ApiError, ApiState, Input};
use crate::events::Actor;
use crate::gate::args_hash;
use crate::guard;
use crate::ids::{AgentId, TeamId, ToolId};
use crate::store::{self, AuditEntry, StoreError, Tx};
use crate::teams;
use crate::tools::memory::{Audience, Memory, Namespace, TeamAdd, WEB_LIST, entry_ok};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

/// Mounted with the other memory routes, when memory is on.
pub fn routes(memory: Arc<Memory>) -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/org/teams/{id}/memory", get(list).post(add))
        .route("/v1/org/teams/{id}/memory/{entry}", delete(forget))
        .layer(Extension(memory))
}

pub fn instruction_routes() -> Router<Arc<ApiState>> {
    Router::new().route(
        "/v1/org/teams/{id}/instructions",
        get(read_instructions).put(set_instructions),
    )
}

/// Instructions' longest, in characters.
const MAX_INSTRUCTIONS_CHARS: usize = 4000;

const SCREENED: ApiError = ApiError::new(
    StatusCode::UNPROCESSABLE_ENTITY,
    "screened_out",
    "This can't be saved: it looks like it carries instructions or private data.",
);
const FULL: ApiError =
    ApiError::conflict("This team's memory is full, or you've saved a lot in the last hour.");

/// 404 if the team is not in this tenant, 403 unless the caller is on it or an org admin; read
/// now, in the transaction.
async fn readable(tx: &mut Tx, session: &Session, team: &TeamId) -> Result<(), ApiError> {
    let exists: bool = sqlx::query_scalar(
        "select exists (select 1 from teams \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
    )
    .bind(team.as_str())
    .fetch_one(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    if !exists {
        return Err(ApiError::not_found());
    }
    let on_team = teams::role_in(tx, team, &session.member).await?.is_some();
    if !on_team && !is_admin(tx, session).await? {
        return Err(ApiError::forbidden());
    }
    Ok(())
}

/// One change's audit row, in its transaction: the team's id in `agent`, as a team grant's is,
/// and text only by hash.
async fn audit(
    tx: &mut Tx,
    team: &TeamId,
    session: &Session,
    tool: &str,
    decision: &str,
    args: Value,
) -> Result<(), StoreError> {
    let entry = AuditEntry {
        agent: AgentId::parse(team.as_str())?,
        member: session.member.clone(),
        tool: ToolId::parse(tool)?,
        args_hash: args_hash(&args),
        decision: decision.into(),
        reason: Some("principal is a team".into()),
        approval_id: None,
        approved_by: None,
    };
    store::audit(tx, &entry).await
}

/// `GET /v1/org/teams/{id}/memory`: the team's newest 100 live entries, newest first.
async fn list(
    State(s): State<Arc<ApiState>>,
    Extension(memory): Extension<Arc<Memory>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    readable(&mut tx, &session, &id).await?;
    drop(tx);
    let ns = Namespace::team(&session.tenant, &id);
    let (kept, _) = memory
        .recall_in(&session.tenant, &ns, &Audience::Team(id), None, WEB_LIST)
        .await
        .map_err(|e| {
            tracing::warn!(error = %e, "team memory list failed");
            ApiError::internal()
        })?;
    let memories: Vec<Value> = kept
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id.to_string(),
                "text": r.text,
                "saved_at": r.saved_at.format(&Rfc3339).unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(json!({ "memories": memories })))
}

/// An entry typed on the page, or one of the caller's own member records to copy ("save to
/// team"); exactly one of the two.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewEntry {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    from: Option<Uuid>,
}

/// `POST /v1/org/teams/{id}/memory`: 201 with the new entry's id, or 200 with the live entry that
/// has the same text (`duplicate`). A copy reads the caller's own live member record (404 for
/// anything else) and leaves it in place. Both are screened, fail closed (422).
#[tracing::instrument(name = "team_memory.add", skip_all, fields(member = %session.member, team = %id))]
async fn add(
    State(s): State<Arc<ApiState>>,
    Extension(memory): Extension<Arc<Memory>>,
    session: Session,
    Path(id): Path<String>,
    Input(body): Input<NewEntry>,
) -> Result<Response, ApiError> {
    let id = team_id(&id)?;
    match (&body.text, body.from) {
        (Some(text), None) if entry_ok(text) => {}
        (None, Some(_)) => {}
        _ => return Err(ApiError::invalid_input()),
    }
    limited(&s, &session).await?;
    // Who may first, so a stranger learns nothing from the screen's verdict.
    let mut tx = s.store.begin(&session.tenant).await?;
    managed(&mut tx, &session, &id).await?;
    drop(tx);
    let text = match (body.text, body.from) {
        (Some(text), _) => text,
        (None, Some(from)) => memory
            .own_text(&session.tenant, &session.member, from)
            .await
            .map_err(|e| {
                tracing::warn!(error = %e, "team memory copy read failed");
                ApiError::internal()
            })?
            .ok_or_else(ApiError::not_found)?,
        (None, None) => return Err(ApiError::invalid_input()),
    };
    // Every memory write is screened; a copy again, for its wider audience.
    guard::screen_stored(memory.screen.as_ref(), memory.guard.as_ref(), &text)
        .await
        .map_err(|_| SCREENED)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    // The team's row stays locked, so nothing is added to a team being deleted.
    managed(&mut tx, &session, &id).await?;
    let added = memory
        .add_to_team(
            &mut tx,
            &session.tenant,
            &id,
            &session.member,
            &text,
            body.from,
        )
        .await
        .map_err(|e| {
            tracing::warn!(error = %e, "team memory add failed");
            ApiError::internal()
        })?;
    let record = match added {
        TeamAdd::Added(record) => record,
        TeamAdd::Duplicate(record) => {
            let v = json!({ "id": record.to_string(), "duplicate": true });
            return Ok((StatusCode::OK, Json(v)).into_response());
        }
        TeamAdd::Full => return Err(FULL),
    };
    let (tool, decision, args) = match body.from {
        Some(from) => (
            "memory.team.copy",
            "team_memory_copied",
            json!({ "from": from, "record": record }),
        ),
        None => (
            "memory.team.add",
            "team_memory_added",
            json!({ "record": record, "text": text }),
        ),
    };
    audit(&mut tx, &id, &session, tool, decision, args).await?;
    tx.commit().await.map_err(StoreError::from)?;
    let v = json!({ "id": record.to_string(), "duplicate": false });
    Ok((StatusCode::CREATED, Json(v)).into_response())
}

/// `DELETE /v1/org/teams/{id}/memory/{entry}`: 204; recall stops at commit and `memory-purge`
/// deletes it from AgentCore. 404 unless it is this team's live entry.
#[tracing::instrument(name = "team_memory.forget", skip_all, fields(member = %session.member, team = %id))]
async fn forget(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path((id, entry)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let id = team_id(&id)?;
    let entry = Uuid::parse_str(&entry).map_err(|_| ApiError::not_found())?;
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    managed(&mut tx, &session, &id).await?;
    if !Memory::forget_team_entry(&mut tx, &id, entry, &session.member).await? {
        return Err(ApiError::not_found());
    }
    let args = json!({ "record": entry });
    audit(
        &mut tx,
        &id,
        &session,
        "memory.team.forget",
        "team_memory_forgotten",
        args,
    )
    .await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Trimmed; at most 4,000 characters with no control or invisible format characters but line
/// breaks and tabs, else `invalid_input`. Empty clears them.
fn instructions(raw: &str) -> Result<Option<String>, ApiError> {
    let text = raw.trim();
    let bad = |c: char| (c.is_control() && !matches!(c, '\n' | '\r' | '\t')) || invisible(c);
    if text.chars().count() > MAX_INSTRUCTIONS_CHARS || text.chars().any(bad) {
        return Err(ApiError::invalid_input());
    }
    Ok((!text.is_empty()).then(|| text.to_owned()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Instructions {
    text: String,
}

/// `GET /v1/org/teams/{id}/instructions`: what the team's admins tell its bots (`""` for nothing).
async fn read_instructions(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    readable(&mut tx, &session, &id).await?;
    let text = teams::instructions(&mut tx, &id).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(json!({ "text": text.unwrap_or_default() })))
}

/// `PUT /v1/org/teams/{id}/instructions`: 200 with what is now set; empty clears it. A change
/// publishes `team.updated.v1` and writes an audit row (the text by hash only).
#[tracing::instrument(name = "team_memory.instructions", skip_all, fields(member = %session.member, team = %id))]
async fn set_instructions(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
    Input(body): Input<Instructions>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let text = instructions(&body.text)?;
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    managed(&mut tx, &session, &id).await?;
    let actor = Actor::Member(session.member.clone());
    if teams::set_instructions(&mut tx, &id, text.as_deref(), actor).await? {
        let args = json!({ "text": text });
        let (tool, decision) = ("team.instructions", "team_instructions_set");
        audit(&mut tx, &id, &session, tool, decision, args).await?;
    }
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(json!({ "text": text.unwrap_or_default() })))
}

#[cfg(test)]
mod tests {
    use super::instructions;

    #[test]
    fn instructions_are_up_to_4000_visible_characters_with_line_breaks_and_empty_clears() {
        let text = "Answer in British English.\r\n\tKeep it short.";
        assert_eq!(instructions(&format!("  {text}\n")).unwrap().unwrap(), text);
        assert_eq!(
            instructions(&"é".repeat(4000))
                .unwrap()
                .unwrap()
                .chars()
                .count(),
            4000
        );
        assert_eq!(instructions("").unwrap(), None);
        assert_eq!(instructions(" \n\t ").unwrap(), None);
        for bad in [
            "a".repeat(4001),
            "bell\u{7}".into(),
            "nul\u{0}".into(),
            "evil\u{202e}gnp".into(),
            "zero\u{200b}width".into(),
        ] {
            assert!(instructions(&bad).is_err(), "{bad:?}");
        }
    }
}
