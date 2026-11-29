//! The organization: its members and teams, and the shapes other routes share.
use crate::api::auth::{AuthError, AuthProvider};
use crate::api::session::{Session, follow_role};
use crate::api::{ApiError, ApiState, Input, ratelimit};
use crate::events::{Actor, Role};
use crate::ids::MemberId;
use crate::store::{StoreError, Tx};
use axum::Json;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::routing::{get, patch};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// Items per page on every list route.
pub(crate) const PAGE: i64 = 50;

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/org/members", get(members))
        .route("/v1/org/members/{id}/role", patch(set_role))
        .route("/v1/org/teams", get(teams))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MembersQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
}

/// `q` matched as a literal substring: LIKE's wildcards and escape are escaped.
fn like_pattern(q: &str) -> String {
    let escaped = q
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

/// `GET /v1/org/members`: everyone in the org, in id order; `q` searches name and email.
async fn members(
    State(s): State<Arc<ApiState>>,
    session: Session,
    q: Result<Query<MembersQuery>, QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let search = bounded(q.q, 100)?.map(|q| like_pattern(&q));
    let cursor = bounded(q.cursor, 64)?
        .map(|c| MemberId::parse(&c).map_err(|_| ApiError::invalid_input()))
        .transpose()?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let rows: Vec<(String, Option<String>, Option<String>, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select id, name, email, role from members where tenant_id = current_setting('mandate.tenant', true) \
         and ($1::text is null or name ilike $1 or email ilike $1) \
         and ($2::text is null or id > $2) order by id limit {}",
        PAGE + 1
    )))
    .bind(search)
    .bind(cursor.as_ref().map(MemberId::as_str))
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let more = rows.len() as i64 > PAGE;
    let rows = &rows[..rows.len().min(PAGE as usize)];
    let next = match rows.last() {
        Some(r) if more => Value::String(r.0.clone()),
        _ => Value::Null,
    };
    let items: Vec<Value> = rows
        .iter()
        .map(|(id, name, email, role)| {
            member_view(id, name.clone(), email.clone(), Role::from_workos(role))
        })
        .collect();
    Ok(Json(json!({ "items": items, "next": next })))
}

/// One member as the members routes show it: a `Person` with their org role.
fn member_view(id: &str, name: Option<String>, email: Option<String>, role: Role) -> Value {
    let mut v = person(id, name, email);
    v["role"] = json!(role.as_str());
    v
}

/// Role changes per caller per minute; each one is a few WorkOS round trips under the tenant's lock.
const ROLE_CHANGES_PER_MINUTE: i32 = 20;

/// A member's name, email, stored role and WorkOS user.
type MemberRow = (Option<String>, Option<String>, String, Option<String>);

const NOT_IN_ORG: ApiError = ApiError::conflict("This person is no longer in the organization.");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewRole {
    role: Role,
}

/// `PATCH /v1/org/members/{id}/role`: 200 with the member. Decided on WorkOS's current roles: an
/// owner sets any role; an admin moves people between member and admin only (403 otherwise, and
/// for members). 404 for an id not in this tenant. 409 `conflict` when it would leave the org with
/// no WorkOS owner, when the member has no WorkOS user yet (never signed in) or no active WorkOS
/// membership in this org, or when another role change in the org is under way. WorkOS is changed
/// first; if it fails nothing changes here.
#[tracing::instrument(
    name = "org.set_role",
    skip_all,
    fields(member = %session.member, target = tracing::field::Empty, role = tracing::field::Empty)
)]
async fn set_role(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
    Input(body): Input<NewRole>,
) -> Result<Json<Value>, ApiError> {
    let target = MemberId::parse(&id).map_err(|_| ApiError::not_found())?;
    let span = tracing::Span::current();
    span.record("target", target.as_str());
    span.record("role", body.role.as_str());
    let key = format!("role-change:{}:{}", session.tenant, session.member);
    if let Some(secs) = ratelimit::hit(
        &s.store,
        &key,
        ROLE_CHANGES_PER_MINUTE,
        OffsetDateTime::now_utc(),
    )
    .await?
    {
        return Err(ApiError::rate_limited(secs));
    }
    let mut tx = s.store.begin(&session.tenant).await?;
    // Stored-state refusals come before the lock, so a refused request never holds it.
    let (_, _, stored, caller_user) = member_row(&mut tx, &session.member)
        .await?
        .ok_or_else(ApiError::forbidden)?;
    if !Role::from_workos(&stored).is_admin() {
        return Err(ApiError::forbidden());
    }
    let caller_user = caller_user.ok_or_else(ApiError::forbidden)?;
    let (name, email, _, user) = member_row(&mut tx, &target)
        .await?
        .ok_or_else(ApiError::not_found)?;
    let user = user.ok_or(ApiError::conflict(
        "This person has not signed in yet. Their role can be changed once they have.",
    ))?;
    let org: Option<String> = sqlx::query_scalar(
        "select workos_org_id from tenants where id = current_setting('mandate.tenant', true)",
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let org = org.ok_or_else(|| {
        tracing::error!("tenant has no workos org");
        ApiError::internal()
    })?;
    // One role change per tenant at a time, from WorkOS's reads to commit, so two demotions of
    // the last two owners cannot both pass the owner count; a busy lock is refused, not queued.
    // ponytail: holds a transaction (a pooled connection) across WorkOS calls, at most one per
    // tenant, for a rate-limited admin action.
    let locked: bool = sqlx::query_scalar(
        "select pg_try_advisory_xact_lock(hashtextextended('org-role:' || current_setting('mandate.tenant', true), 0))",
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    if !locked {
        return Err(ApiError::conflict(
            "Another role change is in progress; try again.",
        ));
    }
    // WorkOS's roles, not the stored ones, which follow it only at each person's own re-check.
    let auth = s.auth.as_ref();
    let caller = active_role(auth, &caller_user, &org)
        .await?
        .ok_or_else(ApiError::forbidden)?;
    if !caller.is_admin() {
        return Err(ApiError::forbidden());
    }
    let current = active_role(auth, &user, &org).await?.ok_or(NOT_IN_ORG)?;
    let new = body.role;
    // Only an owner touches an owner's role or grants owner.
    if caller != Role::Owner && (current == Role::Owner || new == Role::Owner) {
        return Err(ApiError::forbidden());
    }
    let actor = if current == new {
        // Nothing to change in WorkOS; a stale stored role still follows it.
        Actor::System
    } else {
        if current == Role::Owner && !auth.active_owners(&org).await?.iter().any(|u| *u != user) {
            return Err(ApiError::conflict(
                "An organization needs at least one owner.",
            ));
        }
        auth.set_role(&user, &org, new).await.map_err(|e| match e {
            AuthError::NotFound => NOT_IN_ORG,
            e => ApiError::from(e),
        })?;
        Actor::Member(session.member.clone())
    };
    follow_role(&mut tx, &target, new, actor).await?;
    if target != session.member {
        follow_role(&mut tx, &session.member, caller, Actor::System).await?;
    }
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(member_view(target.as_str(), name, email, new)))
}

/// The member's name, email, stored role and WorkOS user, if they are in the transaction's tenant.
async fn member_row(tx: &mut Tx, member: &MemberId) -> Result<Option<MemberRow>, StoreError> {
    Ok(sqlx::query_as(
        "select name, email, role, workos_user_id from members \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?)
}

/// The user's role in WorkOS, if their membership in `org` is active.
pub(crate) async fn active_role(
    auth: &dyn AuthProvider,
    user: &str,
    org: &str,
) -> Result<Option<Role>, AuthError> {
    Ok(auth
        .membership(user, org)
        .await?
        .filter(|m| m.active)
        .map(|m| Role::from_workos(&m.role)))
}

/// `GET /v1/org/teams`. ponytail: `is_admin` is always false; team admins do not exist until
/// team bots return (on hold).
async fn teams(State(s): State<Arc<ApiState>>, session: Session) -> Result<Json<Value>, ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    let rows: Vec<(String, Option<String>, i64)> = sqlx::query_as(
        "select t.id, t.name, (select count(*) from team_members tm \
           where tm.tenant_id = t.tenant_id and tm.team_id = t.id) \
         from teams t where t.tenant_id = current_setting('mandate.tenant', true) order by t.id",
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, n)| {
            json!({ "id": id, "name": name.unwrap_or_else(|| id.clone()), "members": n, "is_admin": false })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

/// RFC 3339, as every timestamp in the API.
pub(crate) fn ts(t: OffsetDateTime) -> Value {
    t.format(&Rfc3339).map(Value::String).unwrap_or(Value::Null)
}

/// `Person`: a member who left keeps their id, with no name or email to show.
pub(crate) fn person(id: &str, name: Option<String>, email: Option<String>) -> Value {
    let name = name
        .or_else(|| email.clone())
        .unwrap_or_else(|| id.to_owned());
    json!({ "id": id, "name": name, "email": email })
}

/// True only for a current org admin: read now, not trusted from the session.
pub(crate) async fn is_admin(tx: &mut Tx, s: &Session) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(
        "select exists (select 1 from members where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 and role in ('owner', 'admin'))",
    )
    .bind(s.member.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

/// An optional `?q=` or `?cursor=` value, bounded so it cannot carry a large payload.
pub(crate) fn bounded(v: Option<String>, max: usize) -> Result<Option<String>, ApiError> {
    match v {
        Some(v) if v.len() > max => Err(ApiError::invalid_input()),
        Some(v) if v.is_empty() => Ok(None),
        v => Ok(v),
    }
}
