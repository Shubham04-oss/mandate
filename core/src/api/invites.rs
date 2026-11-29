//! Inviting people to the organization, through WorkOS invitations. The core decides who may
//! invite, on WorkOS's current roles; WorkOS holds the invitation, its token and accept link,
//! which never pass through here. The invitation email is ORY-60's, from WorkOS's own events.
use crate::api::auth::{AuthError, Email, InviteState, OrgInvite};
use crate::api::org::{active_role, person, ts};
use crate::api::session::Session;
use crate::api::{ApiError, ApiState, Input, ratelimit};
use crate::events::{self, Actor, Event, Role};
use crate::ids::InvitationId;
use crate::store::StoreError;
use axum::Json;
use axum::extract::{Path, State};
use axum::routing::{delete, get, post};
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use time::OffsetDateTime;

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/org/invites", get(list).post(send))
        .route("/v1/org/invites/{id}", delete(revoke))
        .route("/v1/org/invites/{id}/resend", post(resend))
}

/// Invite writes (send, resend, revoke) per caller per minute: bounds bursts and WorkOS calls.
const WRITES_PER_MINUTE: i32 = 20;
/// Invitation emails (sends and resends) per caller per hour.
const SENDS_PER_HOUR: i32 = 30;
/// Invitation emails per organization per hour, whoever sends them: caps what one org can mail.
const TENANT_SENDS_PER_HOUR: i32 = 50;
/// Resends of one invitation per hour, so one inbox can't be flooded.
const RESENDS_PER_HOUR: i32 = 3;

const ALREADY: ApiError =
    ApiError::conflict("This person is already in the organization or already invited.");
const NOT_PENDING: ApiError = ApiError::conflict("This invitation is no longer pending.");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewInvite {
    email: Email,
    role: Role,
}

/// An org owner or admin, by WorkOS's answer now, with their WorkOS user and org.
struct Caller {
    user: String,
    org: String,
    role: Role,
}

/// The caller, if WorkOS says they are an active owner or admin; 403 otherwise. The stored role
/// is checked first, so a member is refused without a WorkOS call.
async fn caller(s: &ApiState, session: &Session) -> Result<Caller, ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "select role, workos_user_id from members \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(session.member.as_str())
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let (stored, user) = row.ok_or_else(ApiError::forbidden)?;
    if !Role::from_workos(&stored).is_admin() {
        return Err(ApiError::forbidden());
    }
    let user = user.ok_or_else(ApiError::forbidden)?;
    let org: Option<String> = sqlx::query_scalar(
        "select workos_org_id from tenants where id = current_setting('mandate.tenant', true)",
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let org = org.ok_or_else(|| {
        tracing::error!("tenant has no workos org");
        ApiError::internal()
    })?;
    // WorkOS's role, not the stored one, which follows it only at the caller's re-check.
    let role = active_role(s.auth.as_ref(), &user, &org)
        .await?
        .filter(|r| r.is_admin())
        .ok_or_else(ApiError::forbidden)?;
    Ok(Caller { user, org, role })
}

/// Counts one invite write against the caller's per-minute bucket.
async fn burst(s: &ApiState, session: &Session) -> Result<(), ApiError> {
    let key = format!("invites:{}:{}", session.tenant, session.member);
    match ratelimit::hit(&s.store, &key, WRITES_PER_MINUTE, OffsetDateTime::now_utc()).await? {
        Some(secs) => Err(ApiError::rate_limited(secs)),
        None => Ok(()),
    }
}

/// 429 past `SENDS_PER_HOUR` send attempts by the caller in this clock hour; counted
/// atomically, so concurrent sends cannot pass the limit together.
async fn hourly(s: &ApiState, session: &Session) -> Result<(), ApiError> {
    let person = format!("invites-hour:{}:{}", session.tenant, session.member);
    window(s, &person, SENDS_PER_HOUR).await?;
    window(
        s,
        &format!("invites-tenant:{}", session.tenant),
        TENANT_SENDS_PER_HOUR,
    )
    .await
}

/// 429 once `key` passed `limit` hits in this clock hour.
async fn window(s: &ApiState, key: &str, limit: i32) -> Result<(), ApiError> {
    match ratelimit::hit_window(&s.store, key, limit, 3600, OffsetDateTime::now_utc()).await? {
        Some(secs) => Err(ApiError::rate_limited(secs)),
        None => Ok(()),
    }
}

/// Publishes `event` (if any) and resolves the inviters of `invites`, in one tenant transaction.
/// ponytail: runs after WorkOS changed the invitation; if this fails the change stands without its
/// event (the client sees 500, and a retry of a send answers 409).
async fn finish(
    s: &ApiState,
    session: &Session,
    event: Option<Event>,
    invites: Vec<OrgInvite>,
) -> Result<Vec<Value>, ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    if let Some(event) = event {
        events::publish(&mut tx, event).await?;
    }
    let users: Vec<String> = invites.iter().filter_map(|i| i.inviter.clone()).collect();
    let rows: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        "select workos_user_id, id, name, email from members \
         where tenant_id = current_setting('mandate.tenant', true) and workos_user_id = any($1)",
    )
    .bind(&users)
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let people: HashMap<String, Value> = rows
        .into_iter()
        .map(|(user, id, name, email)| (user, person(&id, name, email)))
        .collect();
    Ok(invites
        .iter()
        .map(|i| {
            // An inviter who is no member here (a dashboard invite, someone who left) shows as null.
            let inviter = i
                .inviter
                .as_ref()
                .and_then(|u| people.get(u).cloned())
                .unwrap_or(Value::Null);
            json!({
                "id": i.id,
                "email": i.email,
                "role": i.role.as_str(),
                "state": i.state.as_str(),
                "expires_at": ts(i.expires_at),
                "created_at": ts(i.created_at),
                "inviter": inviter,
            })
        })
        .collect())
}

fn one(mut views: Vec<Value>) -> Result<Json<Value>, ApiError> {
    views.pop().map(Json).ok_or_else(ApiError::internal)
}

/// The pending invitation `id` of the caller's org, if they may act on it: 404 for another org's
/// or an unknown one, 403 for an owner invite unless the caller is an owner, 409 if not pending.
async fn pending(s: &ApiState, c: &Caller, id: &InvitationId) -> Result<OrgInvite, ApiError> {
    let invite = s.auth.org_invitation(id, &c.org).await?;
    // Checked here too, not only in the WorkOS adapter: another org's invite is never acted on.
    if invite.org.as_deref() != Some(c.org.as_str()) {
        return Err(ApiError::not_found());
    }
    if invite.role == Role::Owner && c.role != Role::Owner {
        return Err(ApiError::forbidden());
    }
    if invite.state != InviteState::Pending {
        return Err(NOT_PENDING);
    }
    Ok(invite)
}

/// A resend or revoke WorkOS no longer finds pending: it changed since `pending` read it.
fn gone(e: AuthError) -> ApiError {
    match e {
        AuthError::NotFound => NOT_PENDING,
        e => e.into(),
    }
}

/// `POST /v1/org/invites`: 201 with the invite. Owners invite with any role, admins as member or
/// admin, on WorkOS's current roles (403 otherwise, and for members). 409 `conflict` when the
/// person is already in the org or already invited; 429 past the limits. WorkOS first; the
/// event only once it has the invitation.
#[tracing::instrument(
    name = "invites.send",
    skip_all,
    fields(member = %session.member, role = tracing::field::Empty, invitation = tracing::field::Empty)
)]
async fn send(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Input(body): Input<NewInvite>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let span = tracing::Span::current();
    span.record("role", body.role.as_str());
    burst(&s, &session).await?;
    let c = caller(&s, &session).await?;
    // Only an owner grants owner.
    if body.role == Role::Owner && c.role != Role::Owner {
        return Err(ApiError::forbidden());
    }
    hourly(&s, &session).await?;
    let invite = s
        .auth
        .send_invitation(body.email.as_str(), &c.org, body.role, &c.user)
        .await
        .map_err(|e| match e {
            AuthError::Conflict => ALREADY,
            e => ApiError::from(e),
        })?;
    span.record("invitation", invite.id.as_str());
    let event = Event::InviteSent {
        invitation: invite.id.clone(),
        role: body.role,
        actor: Actor::Member(session.member.clone()),
    };
    let view = one(finish(&s, &session, Some(event), vec![invite]).await?)?;
    Ok((StatusCode::CREATED, view))
}

/// `GET /v1/org/invites`: the org's pending invites, newest first, for owners and admins only
/// (they show invitees' emails).
#[tracing::instrument(name = "invites.list", skip_all, fields(member = %session.member))]
async fn list(State(s): State<Arc<ApiState>>, session: Session) -> Result<Json<Value>, ApiError> {
    // Each list pages the org's whole invite history in WorkOS (no state filter), so it is limited too.
    burst(&s, &session).await?;
    let c = caller(&s, &session).await?;
    let mut invites: Vec<OrgInvite> = s
        .auth
        .pending_invitations(&c.org)
        .await?
        .into_iter()
        .filter(|i| i.org.as_deref() == Some(c.org.as_str()) && i.state == InviteState::Pending)
        .collect();
    invites.sort_by_key(|i| std::cmp::Reverse(i.created_at));
    let items = finish(&s, &session, None, invites).await?;
    Ok(Json(json!({ "items": items })))
}

/// `POST /v1/org/invites/{id}/resend`: 200 with the invite. Owners and admins; only an owner
/// resends an owner invite. 404 for a malformed, unknown or other org's id.
#[tracing::instrument(
    name = "invites.resend",
    skip_all,
    fields(member = %session.member, invitation = tracing::field::Empty)
)]
async fn resend(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = InvitationId::parse(&id).map_err(|_| ApiError::not_found())?;
    tracing::Span::current().record("invitation", id.as_str());
    burst(&s, &session).await?;
    let c = caller(&s, &session).await?;
    let found = pending(&s, &c, &id).await?;
    hourly(&s, &session).await?;
    // keyed by the id WorkOS returned, so a differently written path id can't reset the count
    window(
        &s,
        &format!("invites-resend:{}:{}", session.tenant, found.id.as_str()),
        RESENDS_PER_HOUR,
    )
    .await?;
    let invite = s.auth.resend_invitation(&id).await.map_err(gone)?;
    let event = Event::InviteResent {
        invitation: id,
        actor: Actor::Member(session.member.clone()),
    };
    one(finish(&s, &session, Some(event), vec![invite]).await?)
}

/// `DELETE /v1/org/invites/{id}`: 204 once WorkOS revoked it. The same rules as resend.
#[tracing::instrument(
    name = "invites.revoke",
    skip_all,
    fields(member = %session.member, invitation = tracing::field::Empty)
)]
async fn revoke(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let id = InvitationId::parse(&id).map_err(|_| ApiError::not_found())?;
    tracing::Span::current().record("invitation", id.as_str());
    burst(&s, &session).await?;
    let c = caller(&s, &session).await?;
    pending(&s, &c, &id).await?;
    s.auth.revoke_invitation(&id).await.map_err(gone)?;
    let event = Event::InviteRevoked {
        invitation: id,
        actor: Actor::Member(session.member.clone()),
    };
    finish(&s, &session, Some(event), Vec::new()).await?;
    Ok(StatusCode::NO_CONTENT)
}
