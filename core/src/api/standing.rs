//! "Always allow" (ORY-210): whoever may decide an approval asks for a standing grant to its
//! agent for its tool; an org admin confirms it (the grant is made through the grants path, in
//! the same transaction) or declines it. A suggestion never grants anything by itself.
use crate::api::approvals::{self, DecideError, MAY_DECIDE, State as ApprovalState};
use crate::api::grants::{self, Grant, GrantError, Kind, MAX_GRANT};
use crate::api::org::{is_admin, person, ts};
use crate::api::session::Session;
use crate::api::{ApiError, ApiState};
use crate::events::{self, Event};
use crate::ids::{AgentId, MemberId, ToolId};
use crate::store::{self, AuditEntry, StoreError, Tx};
use axum::Json;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use http::StatusCode;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// The evidence counts the agent's asks for the tool over this window.
const WINDOW: Duration = Duration::days(14);
/// A confirmed grant runs this long from the confirm: the longest any grant may.
const GRANT_FOR: Duration = MAX_GRANT;
/// The grant's reason, fixed: a suggestion carries no words of its own.
const REASON: &str = "Always allow, from a confirmed suggestion";

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/approvals/{id}/suggest-standing", post(suggest))
        .route("/v1/standing-suggestions/{id}/confirm", post(confirm))
        .route("/v1/standing-suggestions/{id}/decline", post(decline))
}

/// Every column the views read, for the suggestions `x` of this tenant.
pub(crate) const COLS: &str = "x.id, x.approval, x.agent, x.tool, x.principal_kind, \
     x.principal_id, x.grant_days, x.approved, x.asked, x.window_days, x.suggested_by, \
     x.suggested_at, x.state, x.decided_by, x.decided_at, x.granted";

/// The exact grant a confirm makes, and the evidence the core counted when it was suggested.
pub(crate) fn detail(r: &PgRow) -> Result<Value, sqlx::Error> {
    Ok(json!({
        "grant": {
            "principal": {
                "kind": r.try_get::<String, _>("principal_kind")?,
                "id": r.try_get::<String, _>("principal_id")?,
            },
            "tool": r.try_get::<String, _>("tool")?,
            "standing": true,
            "days": r.try_get::<i32, _>("grant_days")?,
        },
        "evidence": {
            "approved": r.try_get::<i32, _>("approved")?,
            "asked": r.try_get::<i32, _>("asked")?,
            "days": r.try_get::<i32, _>("window_days")?,
        },
    }))
}

async fn view_one(tx: &mut Tx, id: Uuid) -> Result<Value, ApiError> {
    let r = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {COLS}, sm.name as sm_name, sm.email as sm_email, dm.name as dm_name, \
         dm.email as dm_email from standing_suggestions x \
         left join members sm on sm.tenant_id = x.tenant_id and sm.id = x.suggested_by \
         left join members dm on dm.tenant_id = x.tenant_id and dm.id = x.decided_by \
         where x.tenant_id = current_setting('mandate.tenant', true) and x.id = $1"
    )))
    .bind(id)
    .fetch_one(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    let row = |e: sqlx::Error| ApiError::from(StoreError::from(e));
    let mut v = detail(&r).map_err(row)?;
    let by: String = r.try_get("suggested_by").map_err(row)?;
    let decided_by: Option<String> = r.try_get("decided_by").map_err(row)?;
    v["id"] = r.try_get::<Uuid, _>("id").map_err(row)?.to_string().into();
    v["approval"] = r
        .try_get::<Uuid, _>("approval")
        .map_err(row)?
        .to_string()
        .into();
    v["state"] = r.try_get::<String, _>("state").map_err(row)?.into();
    v["suggested_by"] = person(
        &by,
        r.try_get("sm_name").map_err(row)?,
        r.try_get("sm_email").map_err(row)?,
    );
    v["suggested_at"] = ts(r.try_get("suggested_at").map_err(row)?);
    v["decided_by"] = match decided_by {
        Some(d) => person(
            &d,
            r.try_get("dm_name").map_err(row)?,
            r.try_get("dm_email").map_err(row)?,
        ),
        None => Value::Null,
    };
    v["decided_at"] = r
        .try_get::<Option<OffsetDateTime>, _>("decided_at")
        .map_err(row)?
        .map_or(Value::Null, ts);
    v["granted"] = r
        .try_get::<Option<Uuid>, _>("granted")
        .map_err(row)?
        .map_or(Value::Null, |g| g.to_string().into());
    Ok(v)
}

/// An audit row for a suggestion's step, linked to the approval it came from.
async fn audit(
    tx: &mut Tx,
    agent: &AgentId,
    by: &MemberId,
    tool: &ToolId,
    approval: Uuid,
    decision: &str,
) -> Result<(), StoreError> {
    store::audit(
        tx,
        &AuditEntry {
            agent: agent.clone(),
            member: by.clone(),
            tool: tool.clone(),
            // A suggestion has no call arguments.
            args_hash: [0; 32],
            decision: decision.to_owned(),
            reason: None,
            approval_id: Some(approval),
            approved_by: None,
        },
    )
    .await
}

/// `POST /v1/approvals/{id}/suggest-standing`: 201 with a new suggestion for a standing grant to
/// the approval's agent for its tool, or 200 with the one already open. Only someone who may
/// decide the approval (the `decider!` rule) asks: anyone else gets what deciding would give them.
async fn suggest(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let approval = Uuid::parse_str(&id).map_err(|_| ApiError::not_found())?;
    let now = OffsetDateTime::now_utc();
    let me = &session.member;
    let mut tx = s.store.begin(&session.tenant).await?;
    let found: Option<(String, String, bool)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select a.agent, a.tool, {MAY_DECIDE} from approvals a \
         where a.tenant_id = current_setting('mandate.tenant', true) and a.id = $1"
    )))
    .bind(approval)
    .bind(me.as_str())
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let Some((agent, tool, may)) = found else {
        return Err(ApiError::not_found());
    };
    if !may {
        // The state only matters to a decider, which this caller is not.
        return Err(
            match approvals::why_not(&mut tx, approval, me, ApprovalState::Pending).await? {
                DecideError::Disabled => ApiError::conflict("This agent is disabled."),
                DecideError::Forbidden => ApiError::forbidden(),
                _ => ApiError::not_found(),
            },
        );
    }
    let (agent, tool) = (
        AgentId::parse(&agent).map_err(StoreError::from)?,
        ToolId::parse(&tool).map_err(StoreError::from)?,
    );
    let (approved, asked): (i64, i64) = sqlx::query_as(
        "select count(*) filter (where a.approved_by is not null), count(*) from approvals a \
         where a.tenant_id = current_setting('mandate.tenant', true) and a.agent = $1 \
         and a.tool = $2 and a.requested_at > $3",
    )
    .bind(agent.as_str())
    .bind(tool.as_str())
    .bind(now - WINDOW)
    .fetch_one(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    // The agent itself, never its owner or team: as narrow as the asks it replaces.
    let created: Option<Uuid> = sqlx::query_scalar(
        "insert into standing_suggestions (tenant_id, approval, agent, tool, principal_kind, \
         principal_id, grant_days, approved, asked, window_days, suggested_by, suggested_at) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $2, $5, $6, $7, $8, $9, $10) \
         on conflict do nothing returning id",
    )
    .bind(approval)
    .bind(agent.as_str())
    .bind(tool.as_str())
    .bind(grants::kind_str(Kind::Agent))
    .bind(GRANT_FOR.whole_days() as i32)
    .bind(approved as i32)
    .bind(asked as i32)
    .bind(WINDOW.whole_days() as i32)
    .bind(me.as_str())
    .bind(now)
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let (id, status) = match created {
        Some(id) => {
            audit(&mut tx, &agent, me, &tool, approval, "standing_suggested").await?;
            events::publish(
                &mut tx,
                Event::StandingSuggestionCreated {
                    suggestion: id,
                    approval,
                    agent: agent.clone(),
                    by: me.clone(),
                },
            )
            .await?;
            (id, StatusCode::CREATED)
        }
        None => {
            let open: Option<Uuid> = sqlx::query_scalar(
                "select id from standing_suggestions \
                 where tenant_id = current_setting('mandate.tenant', true) \
                 and principal_kind = $1 and principal_id = $2 and tool = $3 and state = 'open'",
            )
            .bind(grants::kind_str(Kind::Agent))
            .bind(agent.as_str())
            .bind(tool.as_str())
            .fetch_optional(&mut *tx)
            .await
            .map_err(StoreError::from)?;
            // Settled between the insert and this read: rare, and asking again starts afresh.
            let id = open.ok_or(ApiError::conflict(
                "This suggestion just changed. Please try again.",
            ))?;
            (id, StatusCode::OK)
        }
    };
    let v = view_one(&mut tx, id).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok((status, Json(v)).into_response())
}

/// `POST /v1/standing-suggestions/{id}/confirm`: org admins only. Makes the standing grant
/// through the grants path in this transaction, then settles the suggestion.
async fn confirm(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    settle(&s, &session, &id, true).await
}

/// `POST /v1/standing-suggestions/{id}/decline`: org admins only; grants nothing.
async fn decline(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    settle(&s, &session, &id, false).await
}

async fn settle(
    s: &ApiState,
    session: &Session,
    id: &str,
    confirm: bool,
) -> Result<Json<Value>, ApiError> {
    let now = OffsetDateTime::now_utc();
    let me = &session.member;
    let mut tx = s.store.begin(&session.tenant).await?;
    // Read now, not trusted from the session, as every grant change is.
    if !is_admin(&mut tx, session).await? {
        return Err(ApiError::forbidden());
    }
    let id = Uuid::parse_str(id).map_err(|_| ApiError::not_found())?;
    // Locked, so of two admins settling at once the second waits, then finds it settled.
    let found: Option<(Uuid, String, String, String, String, i32, String)> = sqlx::query_as(
        "select approval, agent, tool, principal_kind, principal_id, grant_days, state \
         from standing_suggestions where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 for update",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let Some((approval, agent, tool, kind, principal, days, state)) = found else {
        return Err(ApiError::not_found());
    };
    if state != "open" {
        return Err(ApiError::conflict("This suggestion was already decided."));
    }
    let (agent, tool) = (
        AgentId::parse(&agent).map_err(StoreError::from)?,
        ToolId::parse(&tool).map_err(StoreError::from)?,
    );
    let mut stale = None;
    let granted = if confirm {
        let kind = match kind.as_str() {
            "agent" => Kind::Agent,
            "member" => Kind::Member,
            _ => Kind::Team,
        };
        let grant = Grant {
            kind,
            principal: &principal,
            tool: &tool,
            standing: true,
            expires: now + Duration::days(days.into()),
            reason: Some(REASON),
        };
        match grants::make(&mut tx, s, me, &grant, now).await {
            Ok(g) => Some(g),
            // Settled as declined, or the open-suggestion index would return this stale one forever.
            Err(GrantError::Exists) => {
                stale = Some(
                    "This agent already has a grant for this tool, so the suggestion was set aside.",
                );
                None
            }
            // The agent was paused or removed, or the tool is no longer served.
            Err(GrantError::Invalid) => {
                stale = Some("This grant can no longer be made, so the suggestion was set aside.");
                None
            }
            Err(GrantError::Store(e)) => return Err(e.into()),
        }
    } else {
        None
    };
    let (next, decision) = if granted.is_some() {
        ("confirmed", "standing_confirmed")
    } else {
        ("declined", "standing_declined")
    };
    sqlx::query(
        "update standing_suggestions set state = $2, decided_by = $3, decided_at = $4, granted = $5 \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and state = 'open'",
    )
    .bind(id)
    .bind(next)
    .bind(me.as_str())
    .bind(now)
    .bind(granted)
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    audit(&mut tx, &agent, me, &tool, approval, decision).await?;
    let event = match granted {
        Some(grant) => Event::StandingSuggestionConfirmed {
            suggestion: id,
            grant,
            by: me.clone(),
        },
        None => Event::StandingSuggestionDeclined {
            suggestion: id,
            by: me.clone(),
        },
    };
    events::publish(&mut tx, event).await?;
    let v = view_one(&mut tx, id).await?;
    tx.commit().await.map_err(StoreError::from)?;
    match stale {
        Some(why) => Err(ApiError::conflict(why)),
        None => Ok(Json(v)),
    }
}
