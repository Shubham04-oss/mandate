//! "Access as admin" (ORY-213): an org owner or admin opens a member's private chat, read-only,
//! for `ACCESS_FOR`, with a stated reason. Each access is a `conversation_admin_access` row, an
//! audit row and `conversation.admin_accessed.v1`, all in one transaction; the row is also the
//! chat owner's inbox item. Reading under it is `conversations::ADMIN_ACCESS`; it never lets the
//! admin send a turn, stop one, change the chat or decide its approvals.
use crate::api::conversations::change_limited;
use crate::api::org::is_admin;
use crate::api::session::Session;
use crate::api::{ApiError, ApiState, Input};
use crate::events::{self, Event};
use crate::gate::args_hash;
use crate::ids::{AgentId, MemberId, ToolId};
use crate::store::{self, AuditEntry, StoreError};
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use http::StatusCode;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use time::format_description::well_known::Rfc3339;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// How long one access lets the admin read the chat.
pub const ACCESS_FOR: Duration = Duration::minutes(30);
const MAX_REASON_CHARS: usize = 200;

// An admin already reads their own chat; an access would only tell them about themselves.
const OWN_CHAT: ApiError = ApiError::conflict("This is your own chat.");

pub fn routes() -> Router<Arc<ApiState>> {
    Router::new().route("/v1/audit/access", post(open))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AccessBody {
    conversation: Uuid,
    reason: String,
}

/// A stated reason: trimmed, 1 to 200 characters, on one line, with no bidi or zero-width tricks.
fn reason(raw: &str) -> Option<&str> {
    let r = raw.trim();
    let n = r.chars().count();
    let bad = |c: char| c.is_control() || crate::api::teams::invisible(c);
    (n > 0 && n <= MAX_REASON_CHARS && !r.chars().any(bad)).then_some(r)
}

/// `POST /v1/audit/access` with `{ conversation, reason }`: org owners and admins only (403).
/// 201 with `{ id, conversation, expires_at }`; 400 without a reason, 404 for a chat not in this
/// org, 409 for the caller's own chat, 403 for an org owner's chat unless the caller is an owner.
#[tracing::instrument(name = "audit.access", skip_all, fields(member = %session.member, conversation = %body.conversation))]
async fn open(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Input(body): Input<AccessBody>,
) -> Result<Response, ApiError> {
    let why = reason(&body.reason).ok_or_else(ApiError::invalid_input)?;
    change_limited(&api, &session).await?;
    let mut tx = api.store.begin(&session.tenant).await?;
    if !is_admin(&mut tx, &session).await? {
        return Err(ApiError::forbidden());
    }
    // Roles read now, not from the session: is the chat's starter the org owner, and is the caller?
    let chat: Option<(String, String, bool, bool)> = sqlx::query_as(
        "select c.member, c.agent, \
           exists (select 1 from members m where m.tenant_id = c.tenant_id and m.id = c.member \
                   and m.role = 'owner'), \
           exists (select 1 from members m where m.tenant_id = c.tenant_id and m.id = $2 \
                   and m.role = 'owner') \
         from conversations c \
         where c.tenant_id = current_setting('mandate.tenant', true) and c.id = $1",
    )
    .bind(body.conversation)
    .bind(session.member.as_str())
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let (owner, agent, owners_chat, by_owner) = chat.ok_or_else(ApiError::not_found)?;
    if owner == session.member.as_str() {
        return Err(OWN_CHAT);
    }
    // An admin never reads the org owner's private chats; only another owner may.
    if owners_chat && !by_owner {
        return Err(ApiError::forbidden());
    }
    let (owner, agent) = (
        MemberId::parse(&owner).map_err(StoreError::from)?,
        AgentId::parse(&agent).map_err(StoreError::from)?,
    );
    let (access, until): (Uuid, OffsetDateTime) = sqlx::query_as(
        "insert into conversation_admin_access (tenant_id, conversation, admin, reason, expires_at) \
         values (current_setting('mandate.tenant'), $1, $2, $3, now() + $4::interval) \
         returning id, expires_at",
    )
    .bind(body.conversation)
    .bind(session.member.as_str())
    .bind(why)
    .bind(format!("{} seconds", ACCESS_FOR.whole_seconds()))
    .fetch_one(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let until = until.format(&Rfc3339).map_err(|_| ApiError::internal())?;
    // Not a call's decision, so Activity leaves it out; the audit log shows who, which chat,
    // until when and why.
    let entry = AuditEntry {
        agent,
        member: session.member.clone(),
        tool: ToolId::parse("conversation.admin_access").map_err(StoreError::from)?,
        args_hash: args_hash(&json!({ "conversation": body.conversation, "access": access })),
        decision: "conversation_admin_accessed".into(),
        reason: Some(format!(
            "conversation={} until={until} reason={why}",
            body.conversation
        )),
        approval_id: None,
        approved_by: None,
    };
    store::audit(&mut tx, &entry).await?;
    let event = Event::ConversationAdminAccessed {
        conversation: body.conversation,
        access,
        by: session.member.clone(),
        owner,
    };
    events::publish(&mut tx, event).await?;
    tx.commit().await.map_err(StoreError::from)?;
    let v = json!({ "id": access, "conversation": body.conversation, "expires_at": until });
    Ok((StatusCode::CREATED, Json(v)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reason_is_one_short_plain_line() {
        assert_eq!(reason("  Security review "), Some("Security review"));
        assert_eq!(
            reason(&"x".repeat(MAX_REASON_CHARS)).map(str::len),
            Some(200)
        );
        for bad in [
            "",
            "   ",
            "a\nb",
            "a\tb",
            "a\u{202e}b",
            "a\u{200b}b",
            &"x".repeat(MAX_REASON_CHARS + 1),
        ] {
            assert_eq!(reason(bad), None, "{bad:?}");
        }
    }
}
