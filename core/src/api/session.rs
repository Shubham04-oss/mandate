//! Web sessions and pending sign-in steps. The browser holds random 256-bit values; the
//! database holds only their SHA-256, so a leaked table cannot be replayed as cookies.
use super::auth::AuthError;
use super::{ApiError, ApiState, csrf_ok};
use crate::events::{self, Actor, Event, Role};
use crate::identity;
use crate::ids::{MemberId, TenantId};
use crate::store::{StoreError, Tx};
use axum::extract::{FromRef, FromRequestParts};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use http::request::Parts;
use http::{HeaderMap, HeaderValue, header};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};

pub const COOKIE: &str = "mandate_session";
pub const IDLE: Duration = Duration::hours(12);
pub const ABSOLUTE: Duration = Duration::days(7);
pub const PENDING_TTL: Duration = Duration::minutes(10);
/// How long a WorkOS membership check stands before a request re-checks it.
pub const RECHECK: Duration = Duration::minutes(5);
/// How long past the last good check a session is still served while WorkOS cannot answer.
pub const GRACE: Duration = Duration::hours(1);
/// How long after another request claimed the check, a request past grace waits for its answer.
const AWAIT_CHECK: Duration = Duration::seconds(5);
const AWAIT_STEP: std::time::Duration = std::time::Duration::from_millis(100);
const MAX_TOKEN_LEN: usize = 160;

/// Who is calling, from a valid session cookie. Extracting it also enforces CSRF on unsafe
/// methods, so a handler that takes a `Session` is protected wherever it is mounted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session {
    pub tenant: TenantId,
    pub member: MemberId,
    pub role: Role,
}

impl Session {
    pub fn is_admin(&self) -> bool {
        self.role.is_admin()
    }
}

/// Sets the member's role to what WorkOS says, recording `member.role_changed.v1` only when it
/// actually changed.
pub(crate) async fn follow_role(
    tx: &mut Tx,
    member: &MemberId,
    role: Role,
    actor: Actor,
) -> Result<(), StoreError> {
    let changed: Option<String> = sqlx::query_scalar(
        "update members set role = $2 where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 and role <> $2 returning id",
    )
    .bind(member.as_str())
    .bind(role.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    if changed.is_some() {
        let member = member.clone();
        events::publish(
            tx,
            Event::MemberRoleChanged {
                member,
                role,
                actor,
            },
        )
        .await?;
    }
    Ok(())
}

impl<S> FromRequestParts<S> for Session
where
    Arc<ApiState>: FromRef<S>,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, ApiError> {
        let s = Arc::<ApiState>::from_ref(state);
        if !csrf_ok(&parts.method, &parts.headers, &s.web_origin) {
            return Err(ApiError::forbidden());
        }
        current(&s, &parts.headers).await
    }
}

/// The session the request's cookie names, touched to now, its membership re-checked with
/// WorkOS when the last check is over 5 minutes old; no CSRF check (see `Session`).
pub async fn current(s: &ApiState, headers: &HeaderMap) -> Result<Session, ApiError> {
    let token = cookie(headers).ok_or_else(ApiError::signed_out)?;
    let tenant = token_tenant(token).ok_or_else(ApiError::signed_out)?;
    let now = OffsetDateTime::now_utc();
    let mut tx = s.store.begin(&tenant).await?;
    let found = find(&mut tx, token, now).await?;
    tx.commit().await?;
    let (session, verified_at) = found.ok_or_else(ApiError::signed_out)?;
    crate::telemetry::record_tenant(session.tenant.as_str());
    if now - verified_at <= RECHECK {
        return Ok(session);
    }
    recheck(s, token, session, verified_at, now).await
}

/// Asks WorkOS whether the member still belongs to the org (only the one request that claims
/// this window does), follows the role, and ends the session if the membership is gone.
async fn recheck(
    s: &ApiState,
    token: &str,
    mut session: Session,
    verified_at: OffsetDateTime,
    now: OffsetDateTime,
) -> Result<Session, ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    let claimed: Option<(Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
        "update sessions s set checked_at = $2 \
         where s.tenant_id = current_setting('mandate.tenant', true) and s.token_hash = $1 and s.checked_at <= $3 \
         returning s.workos_user_id, \
                   (select m.workos_user_id from members m where m.tenant_id = s.tenant_id and m.id = s.member), \
                   (select t.workos_org_id from tenants t where t.id = s.tenant_id)",
    )
    .bind(hash(token).as_slice())
    .bind(now)
    .bind(now - RECHECK)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    // Another request is checking, or checked and failed, in this window.
    let Some((signed_in_as, user, org)) = claimed else {
        return await_check(s, token, session, verified_at, now).await;
    };
    // The session is its signing-in user's: once the member is linked to another (ORY-293), it ends.
    let ids = (user.filter(|u| signed_in_as.as_ref() == Some(u)), org);
    // `Some(role)` while the membership is active; a member or org WorkOS cannot be asked about is not kept.
    // `removed` only on WorkOS's own answer that the membership is gone or inactive.
    let (active, mut removed) = match ids {
        // Asked for this org exactly: a scan of the user's first page of orgs could miss it.
        (Some(user), Some(org)) => match s.auth.membership(&user, &org).await {
            Ok(m) => {
                let active = m.filter(|m| m.active).map(|m| Role::from_workos(&m.role));
                (active, active.is_none())
            }
            // A 404 for the user: removed only if WorkOS still knows the org, so the user was
            // deleted (ORY-96); a wrong environment's key knows neither and removes no one.
            Err(AuthError::NotFound) => match s.auth.organization(&org).await {
                Ok(_) => (None, true),
                Err(AuthError::NotFound) => (None, false),
                Err(e) => {
                    tracing::warn!(error = %e, "membership re-check failed");
                    return within_grace(session, verified_at, now);
                }
            },
            Err(e) => {
                tracing::warn!(error = %e, "membership re-check failed");
                return within_grace(session, verified_at, now);
            }
        },
        _ => (None, false),
    };
    let mut tx = s.store.begin(&session.tenant).await?;
    match active {
        Some(role) => {
            follow_role(&mut tx, &session.member, role, Actor::System).await?;
            sqlx::query(
                "update sessions set verified_at = $2 \
                 where tenant_id = current_setting('mandate.tenant', true) and token_hash = $1",
            )
            .bind(hash(token).as_slice())
            .bind(now)
            .execute(&mut *tx)
            .await?;
            session.role = role;
        }
        // Without directory sync this is how removal is noticed (ORY-94): everything goes, not just this session.
        None if removed => {
            removed = identity::remove_member(&mut tx, &session.member, Actor::System).await?;
        }
        None => delete(&mut tx, token).await?,
    }
    tx.commit().await?;
    if removed {
        tracing::info!(tenant = %session.tenant, member = %session.member, "member removed at membership re-check");
    }
    match active {
        Some(_) => Ok(session),
        None => Err(ApiError::signed_out()),
    }
}

/// Another request claimed this window's check. Past grace, waits for its answer while that claim
/// is under 5 seconds old, so a page's parallel requests share one check instead of failing (ORY-160).
#[tracing::instrument(name = "session.await_check", skip_all)]
async fn await_check(
    s: &ApiState,
    token: &str,
    mut session: Session,
    verified_at: OffsetDateTime,
    now: OffsetDateTime,
) -> Result<Session, ApiError> {
    if now - verified_at <= GRACE {
        return Ok(session);
    }
    loop {
        let mut tx = s.store.begin(&session.tenant).await?;
        let row: Option<(String, OffsetDateTime, OffsetDateTime)> = sqlx::query_as(
            "select m.role, s.verified_at, s.checked_at from sessions s join members m \
             on m.tenant_id = current_setting('mandate.tenant', true) and m.id = s.member \
             where s.tenant_id = current_setting('mandate.tenant', true) and s.token_hash = $1",
        )
        .bind(hash(token).as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        // The check ended the session or removed the member.
        let Some((role, verified_at, checked_at)) = row else {
            return Err(ApiError::signed_out());
        };
        let at = OffsetDateTime::now_utc();
        if at - verified_at <= GRACE {
            session.role = Role::from_workos(&role);
            return Ok(session);
        }
        // The claimer failed or is too slow: the answer past grace stands.
        if at - checked_at > AWAIT_CHECK || at - now > AWAIT_CHECK {
            return within_grace(session, verified_at, at);
        }
        tokio::time::sleep(AWAIT_STEP).await;
    }
}

/// The stored state while WorkOS cannot answer, up to an hour past the last good check; then no.
fn within_grace(
    session: Session,
    verified_at: OffsetDateTime,
    now: OffsetDateTime,
) -> Result<Session, ApiError> {
    if now - verified_at <= GRACE {
        Ok(session)
    } else {
        Err(AuthError::Upstream("membership unverified past grace".into()).into())
    }
}

/// A fresh random 256-bit value, base64url without padding (43 characters).
pub(crate) fn secret() -> Result<String, ApiError> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|_| {
        tracing::error!("system random source failed");
        ApiError::internal()
    })?;
    Ok(B64.encode(b))
}

pub(crate) fn hash(s: &str) -> [u8; 32] {
    Sha256::digest(s.as_bytes()).into()
}

/// The session cookie's value, if the request carries one.
pub fn cookie(headers: &HeaderMap) -> Option<&str> {
    named_cookie(headers, COOKIE)
}

pub(crate) fn named_cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|c| c.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v)
}

/// The tenant a cookie names; the secret must still match a row in that tenant.
pub(crate) fn token_tenant(token: &str) -> Option<TenantId> {
    if token.len() > MAX_TOKEN_LEN {
        return None;
    }
    let (tenant, secret) = token.split_once('.')?;
    if secret.is_empty() {
        return None;
    }
    TenantId::parse(tenant).ok()
}

fn cookie_header(value: &str, max_age: i64) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(&format!(
        "{COOKIE}={value}; Path=/; Max-Age={max_age}; HttpOnly; Secure; SameSite=Lax"
    ))
    .map_err(|_| ApiError::internal())
}

/// `Set-Cookie` for a new session: host-only (no `Domain`), never readable by script.
pub fn set_cookie(value: &str) -> Result<HeaderValue, ApiError> {
    cookie_header(value, ABSOLUTE.whole_seconds())
}

pub fn clear_cookie() -> HeaderValue {
    HeaderValue::from_static("mandate_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax")
}

pub const SSO_COOKIE: &str = "mandate_sso";

/// Binds an SSO state to the browser that started it, so a callback link made elsewhere
/// (login CSRF) is refused. Lax still sends it on WorkOS's top-level redirect back.
pub fn sso_cookie(state: &str) -> Result<HeaderValue, ApiError> {
    HeaderValue::from_str(&format!(
        "{SSO_COOKIE}={state}; Path=/v1/auth/sso; Max-Age={}; HttpOnly; Secure; SameSite=Lax",
        PENDING_TTL.whole_seconds()
    ))
    .map_err(|_| ApiError::internal())
}

pub fn clear_sso_cookie() -> HeaderValue {
    HeaderValue::from_static(
        "mandate_sso=; Path=/v1/auth/sso; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    )
}

/// A new session for `member` in `tenant` (the transaction's tenant), signed in as WorkOS user
/// `workos_user`; returns the cookie value `<tenant>.<secret>`. Clears the member's dead
/// sessions while here.
pub async fn create(
    tx: &mut Tx,
    tenant: &TenantId,
    member: &MemberId,
    workos_user: &str,
    profile: &Value,
    now: OffsetDateTime,
) -> Result<String, ApiError> {
    let token = format!("{tenant}.{}", secret()?);
    sqlx::query(
        "delete from sessions where tenant_id = current_setting('mandate.tenant', true) \
         and member = $1 and (expires_at <= $2 or last_seen_at <= $3)",
    )
    .bind(member.as_str())
    .bind(now)
    .bind(now - IDLE)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "insert into sessions (tenant_id, token_hash, member, created_at, last_seen_at, expires_at, profile, verified_at, checked_at, workos_user_id) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $3, $4, $5, $3, $3, $6)",
    )
    .bind(hash(&token).as_slice())
    .bind(member.as_str())
    .bind(now)
    .bind(now + ABSOLUTE)
    .bind(sqlx::types::Json(profile))
    .bind(workos_user)
    .execute(&mut **tx)
    .await?;
    Ok(token)
}

/// The live session for this cookie in the transaction's tenant, touched to `now`; `None` if
/// it is unknown, idle for 12 hours, past its 7 days, or its member is gone.
pub async fn lookup(
    tx: &mut Tx,
    token: &str,
    now: OffsetDateTime,
) -> Result<Option<Session>, StoreError> {
    Ok(find(tx, token, now).await?.map(|(s, _)| s))
}

/// `lookup`, with when the session's WorkOS membership was last confirmed.
async fn find(
    tx: &mut Tx,
    token: &str,
    now: OffsetDateTime,
) -> Result<Option<(Session, OffsetDateTime)>, StoreError> {
    let Some(tenant) = token_tenant(token) else {
        return Ok(None);
    };
    let row: Option<(String, String, OffsetDateTime)> = sqlx::query_as(
        "update sessions s set last_seen_at = $2 from members m \
         where s.tenant_id = current_setting('mandate.tenant', true) and s.token_hash = $1 \
         and s.expires_at > $2 and s.last_seen_at > $3 \
         and m.tenant_id = current_setting('mandate.tenant', true) and m.id = s.member \
         returning s.member, m.role, s.verified_at",
    )
    .bind(hash(token).as_slice())
    .bind(now)
    .bind(now - IDLE)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((member, role, verified_at)) = row else {
        return Ok(None);
    };
    let session = Session {
        tenant,
        member: MemberId::parse(&member)?,
        role: Role::from_workos(&role),
    };
    Ok(Some((session, verified_at)))
}

/// The profile snapshot stored at sign-in, for a live session.
pub async fn profile(tx: &mut Tx, token: &str) -> Result<Option<Value>, StoreError> {
    let p: Option<sqlx::types::Json<Value>> = sqlx::query_scalar(
        "select profile from sessions where tenant_id = current_setting('mandate.tenant', true) \
         and token_hash = $1",
    )
    .bind(hash(token).as_slice())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(p.map(|p| p.0))
}

pub async fn delete(tx: &mut Tx, token: &str) -> Result<(), StoreError> {
    sqlx::query(
        "delete from sessions where tenant_id = current_setting('mandate.tenant', true) and token_hash = $1",
    )
    .bind(hash(token).as_slice())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub struct NewPending<'a> {
    pub kind: &'static str,
    /// WorkOS's pending authentication token; stays in the database.
    pub workos_token: Option<&'a str>,
    pub email: Option<&'a str>,
    pub data: Value,
    /// Set only for a step that belongs to a session; must be the transaction's tenant.
    pub tenant: Option<&'a TenantId>,
}

/// Not `Debug`: it holds WorkOS's pending token.
#[derive(Clone)]
pub struct Pending {
    pub kind: String,
    pub workos_token: Option<String>,
    pub email: Option<String>,
    pub data: Value,
}

/// Stores a step for 10 minutes and returns the id the browser holds; clears expired steps.
pub async fn create_pending(
    tx: &mut Tx,
    p: NewPending<'_>,
    now: OffsetDateTime,
) -> Result<String, ApiError> {
    let id = secret()?;
    sqlx::query("delete from auth_pending where expires_at <= $1")
        .bind(now)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "insert into auth_pending (tenant_id, id_hash, kind, workos_token, email, data, expires_at) \
         values ($1, $2, $3, $4, $5, $6, $7)",
    )
    .bind(p.tenant.map(TenantId::as_str))
    .bind(hash(&id).as_slice())
    .bind(p.kind)
    .bind(p.workos_token)
    .bind(p.email)
    .bind(sqlx::types::Json(&p.data))
    .bind(now + PENDING_TTL)
    .execute(&mut **tx)
    .await?;
    Ok(id)
}

type PendingRow = (
    String,
    Option<String>,
    Option<String>,
    sqlx::types::Json<Value>,
);

/// The unexpired step with this id and one of `kinds`, visible to the transaction's tenant
/// (or to an untenanted transaction, if it has none).
pub async fn pending(
    tx: &mut Tx,
    id: &str,
    kinds: &[&str],
    now: OffsetDateTime,
) -> Result<Option<Pending>, StoreError> {
    if id.is_empty() || id.len() > MAX_TOKEN_LEN {
        return Ok(None);
    }
    let kinds: Vec<String> = kinds.iter().map(|k| (*k).to_owned()).collect();
    let row: Option<PendingRow> =
        sqlx::query_as(
            "select kind, workos_token, email, data from auth_pending \
             where id_hash = $1 and kind = any($2) and expires_at > $3 \
             and tenant_id is not distinct from nullif(current_setting('mandate.tenant', true), '')",
        )
        .bind(hash(id).as_slice())
        .bind(&kinds)
        .bind(now)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(row.map(|(kind, workos_token, email, data)| Pending {
        kind,
        workos_token,
        email,
        data: data.0,
    }))
}

/// Like `pending`, but deletes the step in the same statement: of two concurrent callers, one
/// gets it and the other `None`.
pub async fn take_pending(
    tx: &mut Tx,
    id: &str,
    kinds: &[&str],
    now: OffsetDateTime,
) -> Result<Option<Pending>, StoreError> {
    if id.is_empty() || id.len() > MAX_TOKEN_LEN {
        return Ok(None);
    }
    let kinds: Vec<String> = kinds.iter().map(|k| (*k).to_owned()).collect();
    let row: Option<PendingRow> = sqlx::query_as(
        "delete from auth_pending \
         where id_hash = $1 and kind = any($2) and expires_at > $3 \
         and tenant_id is not distinct from nullif(current_setting('mandate.tenant', true), '') \
         returning kind, workos_token, email, data",
    )
    .bind(hash(id).as_slice())
    .bind(&kinds)
    .bind(now)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(kind, workos_token, email, data)| Pending {
        kind,
        workos_token,
        email,
        data: data.0,
    }))
}

/// Single use: a finished or superseded step is removed.
pub async fn delete_pending(tx: &mut Tx, id: &str) -> Result<(), StoreError> {
    sqlx::query("delete from auth_pending where id_hash = $1")
        .bind(hash(id).as_slice())
        .execute(&mut **tx)
        .await?;
    Ok(())
}
