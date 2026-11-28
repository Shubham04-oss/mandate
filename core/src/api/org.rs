//! The organization: its members and teams, and the shapes other routes share.
use crate::api::auth::AuthError;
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

/// Role changes per caller per minute; each one is a WorkOS round trip under the tenant's lock.
const ROLE_CHANGES_PER_MINUTE: i32 = 20;

/// The target's name, email, role and WorkOS user.
type TargetRow = (Option<String>, Option<String>, String, Option<String>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewRole {
    role: Role,
}

/// `PATCH /v1/org/members/{id}/role`: 200 with the member. An owner sets any role; an admin moves
/// people between member and admin only (403 otherwise, and for members). 404 for an id not in
/// this tenant. 409 `conflict` when it would leave the org with no owner, or when the member has
/// no WorkOS user yet (never signed in) or WorkOS has no membership for them in this org. WorkOS
/// is changed first; if it fails nothing changes here.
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
    // One role change per tenant at a time, from these checks to commit, so two demotions of the
    // last two owners cannot both pass the owner count. ponytail: holds a transaction (and a
    // pooled connection) across the WorkOS call; acceptable for a rate-limited, admin-only action.
    sqlx::query(
        "select pg_advisory_xact_lock(hashtextextended('org-role:' || current_setting('mandate.tenant', true), 0))",
    )
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let caller = role_in(&mut tx, &session.member)
        .await?
        .ok_or_else(ApiError::forbidden)?;
    if !caller.is_admin() {
        return Err(ApiError::forbidden());
    }
    let row: Option<TargetRow> = sqlx::query_as(
        "select name, email, role, workos_user_id from members \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(target.as_str())
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let (name, email, current, user) = row.ok_or_else(ApiError::not_found)?;
    let current = Role::from_workos(&current);
    let new = body.role;
    // Only an owner touches an owner's role or grants owner.
    if caller != Role::Owner && (current == Role::Owner || new == Role::Owner) {
        return Err(ApiError::forbidden());
    }
    if current == new {
        tx.commit().await.map_err(StoreError::from)?;
        return Ok(Json(member_view(target.as_str(), name, email, new)));
    }
    if current == Role::Owner {
        let others: bool = sqlx::query_scalar(
            "select exists (select 1 from members where tenant_id = current_setting('mandate.tenant', true) \
             and role = 'owner' and id <> $1)",
        )
        .bind(target.as_str())
        .fetch_one(&mut *tx)
        .await
        .map_err(StoreError::from)?;
        if !others {
            return Err(ApiError::conflict(
                "An organization needs at least one owner.",
            ));
        }
    }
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
    // WorkOS is the source of truth, so it changes first; on failure the transaction rolls back.
    s.auth
        .set_role(&user, &org, new)
        .await
        .map_err(|e| match e {
            AuthError::NotFound => {
                ApiError::conflict("This person is no longer in the organization.")
            }
            e => ApiError::from(e),
        })?;
    follow_role(&mut tx, &target, new, Actor::Member(session.member.clone())).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(member_view(target.as_str(), name, email, new)))
}

/// The member's current org role, if they are in the transaction's tenant.
async fn role_in(tx: &mut Tx, member: &MemberId) -> Result<Option<Role>, StoreError> {
    let role: Option<String> = sqlx::query_scalar(
        "select role from members where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(role.as_deref().map(Role::from_workos))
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
