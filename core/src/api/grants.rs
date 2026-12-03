//! Grants, managed by org admins: who may use which tool, until when. The gate reads them on
//! every call, so a revoked or expired grant stops working at once. Team admins manage only the
//! grants to their teams and those teams' bots (ORY-201, ORY-200).
use crate::api::org::{is_admin, person, ts};
use crate::api::session::Session;
use crate::api::{ApiError, ApiState};
use crate::events::{self, Event};
use crate::ids::{AgentId, MemberId, TeamId, ToolId};
use crate::store::{self, AuditEntry, StoreError, Tx};
use crate::teams;
use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use std::sync::Arc;
use time::format_description::well_known::Rfc3339;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

const MAX_REASON_CHARS: usize = 500;
/// The longest a grant may run; a standing need is granted again, not forever.
pub(crate) const MAX_GRANT: Duration = Duration::days(90);

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/grants", get(list).post(create))
        .route("/v1/grants/{id}", delete(revoke))
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Agent,
    Member,
    Team,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Principal {
    kind: Kind,
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewGrant {
    principal: Principal,
    tool: ToolId,
    #[serde(default)]
    standing: bool,
    expires_at: String,
    #[serde(default)]
    reason: Option<String>,
}

const GRANT_SQL: &str = "select r.id, r.principal_kind, r.principal_id, r.tool, r.standing, r.expires_at, \
     r.granted_by, r.reason, m.name as m_name, m.email as m_email from grants r \
     left join members m on m.tenant_id = r.tenant_id and m.id = r.granted_by \
     where r.tenant_id = current_setting('mandate.tenant', true)";

fn view(r: &PgRow, now: OffsetDateTime) -> Result<Value, sqlx::Error> {
    let expires: OffsetDateTime = r.try_get("expires_at")?;
    let by: String = r.try_get("granted_by")?;
    Ok(json!({
        "id": r.try_get::<Uuid, _>("id")?.to_string(),
        "principal": { "kind": r.try_get::<String, _>("principal_kind")?, "id": r.try_get::<String, _>("principal_id")? },
        "tool": r.try_get::<String, _>("tool")?,
        "standing": r.try_get::<bool, _>("standing")?,
        "expires_at": ts(expires),
        "state": if expires > now { "active" } else { "expired" },
        "granted_by": person(&by, r.try_get("m_name")?, r.try_get("m_email")?),
        "reason": r.try_get::<Option<String>, _>("reason")?,
    }))
}

pub(crate) fn kind_str(k: Kind) -> &'static str {
    match k {
        Kind::Agent => "agent",
        Kind::Member => "member",
        Kind::Team => "team",
    }
}

/// An audit row for a grant change, written in the change's transaction. The audit table is
/// keyed for tool calls: the principal's id goes in `agent`, its kind in the fixed reason.
async fn audit(
    tx: &mut Tx,
    by: &MemberId,
    kind: &str,
    principal: &str,
    tool: &ToolId,
    decision: &str,
) -> Result<(), StoreError> {
    let reason = match kind {
        "agent" => "principal is an agent",
        "member" => "principal is a member",
        _ => "principal is a team",
    };
    store::audit(
        tx,
        &AuditEntry {
            agent: AgentId::parse(principal)?,
            member: by.clone(),
            tool: tool.clone(),
            // A grant has no call arguments.
            args_hash: [0; 32],
            decision: decision.to_owned(),
            reason: Some(reason.to_owned()),
            approval_id: None,
            approved_by: None,
        },
    )
    .await
}

/// Whose grants the caller manages, read in the request's own transaction.
enum Manager {
    /// An org owner or admin: every grant in the org.
    Org,
    /// A team admin who is not an org admin: grants to these teams and their bots only.
    Teams(Vec<String>),
}

/// A grant `r` (`principal_kind`, `principal_id`, `tenant_id`) is to one of the teams in `$1` or
/// to one of their bots, paused ones included (a removed bot has no grants left to match).
const TEAMS_SCOPE: &str = "((r.principal_kind = 'team' and r.principal_id = any($1)) \
     or (r.principal_kind = 'agent' and r.principal_id in (select a.id from agents a \
     where a.tenant_id = r.tenant_id and a.kind = 'team' and a.owner_team = any($1))))";

/// The caller's `Manager` and the transaction it was read in; 403 for anyone who admins neither
/// the org nor a team.
async fn manager_tx(s: &ApiState, session: &Session) -> Result<(Tx, Manager), ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    if is_admin(&mut tx, session).await? {
        return Ok((tx, Manager::Org));
    }
    let teams = teams::administered(&mut tx, &session.member).await?;
    if teams.is_empty() {
        return Err(ApiError::forbidden());
    }
    let teams = teams.iter().map(|t| t.as_str().to_owned()).collect();
    Ok((tx, Manager::Teams(teams)))
}

/// Whether team admin `by` may make this grant: to a team they admin or one of its bots, and never
/// a Composio tool. A team bot reaches only an org-mode app's shared account, which is the org's to
/// grant, and an app can move to org mode later without its grants going (ORY-200). Their admin
/// row is locked until commit, so a team delete, demotion or removal waits for the grant and then
/// takes it with it.
async fn team_may_grant(
    tx: &mut Tx,
    by: &MemberId,
    kind: Kind,
    principal: &str,
    tool: &ToolId,
) -> Result<bool, StoreError> {
    if tool.as_str().starts_with(crate::composio::PREFIX) {
        return Ok(false);
    }
    let team = match kind {
        Kind::Team => "$2",
        Kind::Agent => {
            "(select a.owner_team from agents a where a.tenant_id = tm.tenant_id \
             and a.id = $2 and a.kind = 'team')"
        }
        Kind::Member => return Ok(false),
    };
    let row: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select tm.team_id from team_members tm where tm.tenant_id = current_setting('mandate.tenant', true) \
         and tm.member_id = $1 and tm.role = 'admin' and tm.team_id = {team} for share"
    )))
    .bind(by.as_str())
    .bind(principal)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.is_some())
}

/// `GET /v1/grants`: for an org admin, every grant in the org, expired ones marked so. For a team
/// admin (ORY-201), only the live grants to the teams they admin and to those teams' bots.
async fn list(State(s): State<Arc<ApiState>>, session: Session) -> Result<Json<Value>, ApiError> {
    let (mut tx, manager) = manager_tx(&s, &session).await?;
    let now = OffsetDateTime::now_utc();
    // ponytail: unpaged, capped at 1000; page it when an org has that many grants.
    let rows = match &manager {
        Manager::Org => {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "{GRANT_SQL} order by r.principal_kind, r.principal_id, r.tool limit 1000"
            )))
            .fetch_all(&mut *tx)
            .await
        }
        Manager::Teams(teams) => {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "{GRANT_SQL} and r.expires_at > $2 and {TEAMS_SCOPE} \
                 order by r.principal_kind, r.principal_id, r.tool limit 1000"
            )))
            .bind(teams)
            .bind(now)
            .fetch_all(&mut *tx)
            .await
        }
    }
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let items = rows
        .iter()
        .map(|r| view(r, now))
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    Ok(Json(json!({ "items": items })))
}

/// True if the principal is in this tenant (and, for an agent, enabled).
async fn principal_exists(tx: &mut Tx, kind: Kind, id: &str) -> Result<bool, StoreError> {
    let q = match kind {
        Kind::Agent => {
            "select exists (select 1 from agents where tenant_id = current_setting('mandate.tenant', true) and id = $1 and not disabled)"
        }
        Kind::Member => {
            "select exists (select 1 from members where tenant_id = current_setting('mandate.tenant', true) and id = $1)"
        }
        Kind::Team => {
            "select exists (select 1 from teams where tenant_id = current_setting('mandate.tenant', true) and id = $1)"
        }
    };
    Ok(sqlx::query_scalar(q).bind(id).fetch_one(&mut **tx).await?)
}

/// One grant to make: `POST /v1/grants` and a confirmed standing suggestion both make it here.
pub(crate) struct Grant<'a> {
    pub kind: Kind,
    pub principal: &'a str,
    pub tool: &'a ToolId,
    pub standing: bool,
    pub expires: OffsetDateTime,
    pub reason: Option<&'a str>,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum GrantError {
    /// The principal is malformed, gone or disabled, the tool is not served, or the expiry or
    /// reason is out of bounds.
    #[error("not a grant that can be made")]
    Invalid,
    #[error("the principal already has a live grant for the tool")]
    Exists,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// Makes the grant by `by`, with its audit row and `grant.created.v1`, in `tx`. An expired grant
/// for the same principal and tool gives way; a live one is `Exists`.
pub(crate) async fn make(
    tx: &mut Tx,
    s: &ApiState,
    by: &MemberId,
    g: &Grant<'_>,
    now: OffsetDateTime,
) -> Result<Uuid, GrantError> {
    let valid_id = match g.kind {
        Kind::Agent => AgentId::parse(g.principal).is_ok(),
        Kind::Member => MemberId::parse(g.principal).is_ok(),
        Kind::Team => TeamId::parse(g.principal).is_ok(),
    };
    if !valid_id || !principal_exists(tx, g.kind, g.principal).await? {
        return Err(GrantError::Invalid);
    }
    let served = s.catalog.get(g.tool).is_some()
        || match s.catalog.composio() {
            Some(c) => c.grantable(tx, g.tool).await?,
            None => false,
        };
    if !served
        || g.expires <= now
        || g.expires > now + MAX_GRANT
        || g.reason
            .is_some_and(|r| r.chars().count() > MAX_REASON_CHARS)
    {
        return Err(GrantError::Invalid);
    }
    let kind = kind_str(g.kind);
    sqlx::query(
        "delete from grants where tenant_id = current_setting('mandate.tenant', true) \
         and principal_kind = $1 and principal_id = $2 and tool = $3 and expires_at <= $4",
    )
    .bind(kind)
    .bind(g.principal)
    .bind(g.tool.as_str())
    .bind(now)
    .execute(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    let id: Option<Uuid> = sqlx::query_scalar(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by, reason) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, $7) \
         on conflict do nothing returning id",
    )
    .bind(kind)
    .bind(g.principal)
    .bind(g.tool.as_str())
    .bind(g.standing)
    .bind(g.expires)
    .bind(by.as_str())
    .bind(g.reason)
    .fetch_optional(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    let id = id.ok_or(GrantError::Exists)?;
    audit(tx, by, kind, g.principal, g.tool, "grant_created").await?;
    events::publish(tx, Event::GrantCreated { grant: id }).await?;
    Ok(id)
}

/// `POST /v1/grants`: 201 with the grant; 409 if the principal already has a grant for the tool.
/// A team admin gets 403 for a principal outside their teams and bots, or a Composio tool.
async fn create(
    State(s): State<Arc<ApiState>>,
    session: Session,
    body: Result<Json<NewGrant>, JsonRejection>,
) -> Result<Response, ApiError> {
    let (mut tx, manager) = manager_tx(&s, &session).await?;
    let Json(g) = body.map_err(|_| ApiError::invalid_input())?;
    if matches!(manager, Manager::Teams(_))
        && !team_may_grant(
            &mut tx,
            &session.member,
            g.principal.kind,
            &g.principal.id,
            &g.tool,
        )
        .await?
    {
        return Err(ApiError::forbidden());
    }
    let now = OffsetDateTime::now_utc();
    let expires =
        OffsetDateTime::parse(&g.expires_at, &Rfc3339).map_err(|_| ApiError::invalid_input())?;
    let grant = Grant {
        kind: g.principal.kind,
        principal: &g.principal.id,
        tool: &g.tool,
        standing: g.standing,
        expires,
        reason: g.reason.as_deref(),
    };
    let id = match make(&mut tx, &s, &session.member, &grant, now).await {
        Ok(id) => id,
        Err(GrantError::Invalid) => return Err(ApiError::invalid_input()),
        Err(GrantError::Exists) => {
            return Err(ApiError::conflict(
                "This principal already has a grant for this tool.",
            ));
        }
        Err(GrantError::Store(e)) => return Err(e.into()),
    };
    let r = sqlx::query(sqlx::AssertSqlSafe(format!("{GRANT_SQL} and r.id = $1")))
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(StoreError::from)?;
    let v = view(&r, now).map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok((StatusCode::CREATED, Json(v)).into_response())
}

/// `DELETE /v1/grants/{id}`: 204; the gate stops honouring it with this commit. A team admin
/// revokes any grant to their teams or bots, whoever made it; any other grant is 404 to them.
async fn revoke(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let (mut tx, manager) = manager_tx(&s, &session).await?;
    let id = Uuid::parse_str(&id).map_err(|_| ApiError::not_found())?;
    // An org admin's scope is the whole org; `$1` (typed by its bind) is then unused.
    let (scope, teams): (String, &[String]) = match &manager {
        Manager::Org => (String::new(), &[]),
        Manager::Teams(teams) => (format!("and {TEAMS_SCOPE}"), teams),
    };
    let gone: Option<(String, String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "delete from grants r where r.tenant_id = current_setting('mandate.tenant', true) \
         and r.id = $2 {scope} returning r.principal_kind, r.principal_id, r.tool"
    )))
    .bind(teams)
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let Some((kind, principal, tool)) = gone else {
        return Err(ApiError::not_found());
    };
    let tool = ToolId::parse(&tool).map_err(StoreError::from)?;
    audit(
        &mut tx,
        &session.member,
        &kind,
        &principal,
        &tool,
        "grant_revoked",
    )
    .await?;
    events::publish(&mut tx, Event::GrantRevoked { grant: id }).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(StatusCode::NO_CONTENT)
}
