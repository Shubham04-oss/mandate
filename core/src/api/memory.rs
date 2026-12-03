//! `GET /v1/memory` and `DELETE /v1/memory/{id}` (docs/tools.md, section 7): a member sees and
//! forgets their own memory on the web; an org admin sees and forgets a space's.
use super::session::Session;
use super::{ApiError, ApiState};
use crate::ids::SpaceId;
use crate::tools::memory::{Audience, Forget, Memory, Namespace, WEB_LIST};
use axum::extract::{Path, Query};
use axum::http::StatusCode;
use axum::routing::{delete, get};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

pub fn routes(memory: Arc<Memory>) -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/memory", get(list))
        .route("/v1/memory/{id}", delete(forget))
        .layer(Extension(memory))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    scope: String,
    #[serde(default)]
    space: Option<String>,
}

/// The caller's own member memory, or (org admins) one space's, newest first.
async fn list(
    Extension(memory): Extension<Arc<Memory>>,
    session: Session,
    query: Result<Query<ListQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = query.map_err(|_| ApiError::invalid_input())?;
    let audience = match (q.scope.as_str(), q.space) {
        ("member", None) => Audience::Member(session.member.clone()),
        ("space", Some(space)) => {
            if !session.is_admin() {
                return Err(ApiError::forbidden());
            }
            Audience::Space(SpaceId::parse(&space).map_err(|_| ApiError::invalid_input())?)
        }
        _ => return Err(ApiError::invalid_input()),
    };
    let ns = match &audience {
        Audience::Member(m) => Namespace::member(&session.tenant, m),
        Audience::Space(s) => Namespace::space(&session.tenant, s),
        // A team's entries are listed on its own page (`api::team_memory`).
        Audience::Team(t) => Namespace::team(&session.tenant, t),
    };
    // The newest live records by the index, newest first.
    let (kept, _) = memory
        .recall_in(&session.tenant, &ns, &audience, None, WEB_LIST)
        .await
        .map_err(|e| {
            tracing::warn!(error = %e, "memory list failed");
            ApiError::internal()
        })?;
    let memories: Vec<Value> = kept
        .into_iter()
        .map(|r| {
            json!({
                "id": r.id.to_string(),
                "text": r.text,
                "saved_at": r.saved_at.format(&Rfc3339).unwrap_or_default(),
                "agent": r.agent,
                // `learned`: the core's learning pass wrote it (ORY-230); forgotten like any other.
                "source": r.source,
            })
        })
        .collect();
    Ok(Json(json!({ "memories": memories })))
}

/// Forgets one record now (recall stops at commit); `memory-purge` deletes it from AgentCore.
async fn forget(
    Extension(memory): Extension<Arc<Memory>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<StatusCode, ApiError> {
    let id = Uuid::parse_str(&raw).map_err(|_| ApiError::not_found())?;
    match memory
        .forget_on_web(&session.tenant, id, &session.member, session.is_admin())
        .await?
    {
        Forget::Done => Ok(StatusCode::NO_CONTENT),
        Forget::NotFound => Err(ApiError::not_found()),
    }
}
