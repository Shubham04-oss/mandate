//! WorkOS proves who a person is; Mandate exchanges that for its own short-lived assertion and
//! mirrors the customer's directory, so a person removed there loses access on the next sync.
use crate::assertion::{Assertion, TTL_SECS, sign};
use crate::events::{self, Actor, Event};
use crate::ids::{AgentId, MemberId, TeamId, TenantId};
use crate::mcp::AppState;
use crate::store::{self, Store, StoreError};
use crate::teams;
use async_trait::async_trait;
use axum::Json;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use futures::stream::{BoxStream, StreamExt, TryStreamExt};
use http::{HeaderMap, StatusCode};
use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use serde::Deserialize;
use serde_json::json;
use std::sync::{Arc, RwLock};
use time::OffsetDateTime;
use tokio::sync::Mutex;
use workos::EventSchema;
use workos::events::ListEventsParams;
use workos::user_management::ListUsersParams;

const KEYS_TTL_SECS: i64 = 600;
const FORCED_REFRESH_COOLDOWN_SECS: i64 = 60;
const MAX_TOKEN_LEN: usize = 8192;
const EVENTS: [&str; 11] = [
    "dsync.user.created",
    "dsync.user.updated",
    "dsync.user.deleted",
    "dsync.group.created",
    "dsync.group.updated",
    "dsync.group.deleted",
    "dsync.group.user_added",
    "dsync.group.user_removed",
    // Orgs without directory sync: removals made in WorkOS itself.
    "organization_membership.updated",
    "organization_membership.deleted",
    // A user deleted outright: WorkOS does not promise a membership event for each of their orgs.
    "user.deleted",
];

#[derive(Debug, thiserror::Error)]
pub enum IdentityError {
    #[error("invalid token")]
    InvalidToken,
    #[error("token expired")]
    Expired,
    #[error("token names no organization")]
    NoOrg,
    #[error("workos request failed: {0}")]
    Upstream(String),
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// A WorkOS failure by kind only, never its text: a transport error's text carries the request
/// URL (query parameters such as `email=`), and an API message may echo request data.
fn upstream(e: workos::Error) -> IdentityError {
    IdentityError::Upstream(match &e {
        workos::Error::Api(a) => format!("status {}", a.status),
        workos::Error::Network(t) => format!("network ({:?})", t.kind),
        workos::Error::Decode(_) => "decode".into(),
        _ => "other".into(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkosClaims {
    pub user: String,
    pub org: String,
    pub expires_at: i64,
}

/// Where signing keys come from: WorkOS in production, a fixed set in tests.
#[async_trait]
pub trait KeySource: Send + Sync {
    async fn keys(&self) -> Result<JwkSet, IdentityError>;
}

struct WorkosKeys {
    client: workos::Client,
    client_id: String,
}

#[async_trait]
impl KeySource for WorkosKeys {
    async fn keys(&self) -> Result<JwkSet, IdentityError> {
        let r = self
            .client
            .user_management()
            .get_jwks(&self.client_id)
            .await
            .map_err(upstream)?;
        // The SDK's typed JWKS is the same JSON jsonwebtoken reads.
        serde_json::to_value(r)
            .and_then(serde_json::from_value)
            .map_err(|_| IdentityError::Upstream("jwks decode".into()))
    }
}

/// AuthKit users, which are not directory users: the two are linked by verified email.
#[async_trait]
pub trait UserLookup: Send + Sync {
    /// The AuthKit user in `org` whose verified email is `email`.
    async fn user_by_email(&self, email: &str, org: &str) -> Result<Option<String>, IdentityError>;
    /// The user's email, only if verified.
    async fn verified_email(&self, user: &str) -> Result<Option<String>, IdentityError>;
    /// Whether WorkOS lists the user's membership in `org` as active now; an unknown user's is not.
    async fn membership_active(&self, user: &str, org: &str) -> Result<bool, IdentityError>;
}

#[async_trait]
impl UserLookup for workos::Client {
    async fn user_by_email(&self, email: &str, org: &str) -> Result<Option<String>, IdentityError> {
        let p = ListUsersParams {
            email: Some(email.to_owned()),
            organization_id: Some(org.to_owned()),
            ..Default::default()
        };
        let users = self
            .user_management()
            .list_users(p)
            .await
            .map_err(upstream)?;
        Ok(users
            .data
            .into_iter()
            .find(|u| u.email_verified && u.email.eq_ignore_ascii_case(email))
            .map(|u| u.id))
    }

    async fn verified_email(&self, user: &str) -> Result<Option<String>, IdentityError> {
        let u = self
            .user_management()
            .get_user(user)
            .await
            .map_err(upstream)?;
        Ok(u.email_verified.then_some(u.email))
    }

    async fn membership_active(&self, user: &str, org: &str) -> Result<bool, IdentityError> {
        let p = workos::organization_membership::ListOrganizationMembershipsParams {
            user_id: Some(user.to_owned()),
            organization_id: Some(org.to_owned()),
            ..Default::default()
        };
        match self
            .organization_membership()
            .list_organization_memberships(p)
            .await
        {
            Ok(l) => Ok(l
                .data
                .iter()
                .any(|m| matches!(m.status, workos::UserOrganizationMembershipStatus::Active))),
            // A deleted user is a definite "gone"; every other failure is retried.
            Err(workos::Error::Api(a)) if a.status == 404 => Ok(false),
            Err(e) => Err(upstream(e)),
        }
    }
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    exp: i64,
    #[serde(default)]
    org_id: Option<String>,
}

type CachedKeys = Option<(i64, Arc<JwkSet>)>;

pub struct TokenVerifier {
    source: Arc<dyn KeySource>,
    validation: Validation,
    /// Read without waiting on a fetch in flight.
    keys: RwLock<CachedKeys>,
    /// Held across a fetch so there is one at a time; holds the last forced refresh time.
    refreshing: Mutex<Option<i64>>,
}

impl TokenVerifier {
    pub fn new(client: workos::Client, client_id: String) -> Self {
        let source = Arc::new(WorkosKeys {
            client,
            client_id: client_id.clone(),
        });
        Self::with_source(source, client_id)
    }

    pub fn with_source(source: Arc<dyn KeySource>, client_id: String) -> Self {
        // RS256 only: HS* would let the public key act as a shared secret; `none` never parses.
        let mut v = Validation::new(Algorithm::RS256);
        v.set_issuer(&[format!(
            "https://api.workos.com/user_management/{client_id}"
        )]);
        v.set_required_spec_claims(&["exp", "iss", "sub"]);
        // Expiry is checked against the caller's clock below; WorkOS access tokens carry no audience.
        v.validate_exp = false;
        v.validate_aud = false;
        TokenVerifier {
            source,
            validation: v,
            keys: RwLock::new(None),
            refreshing: Mutex::new(None),
        }
    }

    fn cached(&self) -> CachedKeys {
        self.keys.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Fetches unless another caller refreshed while this one waited, or (`forced`, for an
    /// unknown kid) a forced refresh ran in the last minute: unknown kids cannot flood WorkOS.
    async fn refresh(
        &self,
        now: i64,
        seen: Option<&Arc<JwkSet>>,
        forced: bool,
    ) -> Result<Arc<JwkSet>, IdentityError> {
        let mut last_forced = self.refreshing.lock().await;
        if let Some((at, set)) = self.cached() {
            let replaced = seen.is_none_or(|s| !Arc::ptr_eq(s, &set));
            let cooling = last_forced.is_some_and(|t| now - t < FORCED_REFRESH_COOLDOWN_SECS);
            if (replaced && now - at < KEYS_TTL_SECS) || (forced && cooling) {
                return Ok(set);
            }
        }
        // Before the fetch: a failing WorkOS must not be retried on every unknown kid either.
        if forced {
            *last_forced = Some(now);
        }
        let set = Arc::new(self.source.keys().await?);
        *self.keys.write().unwrap_or_else(|e| e.into_inner()) = Some((now, set.clone()));
        Ok(set)
    }

    #[tracing::instrument(name = "workos.verify", skip_all)]
    pub async fn verify(&self, token: &str, now: i64) -> Result<WorkosClaims, IdentityError> {
        use IdentityError::*;
        if token.len() > MAX_TOKEN_LEN {
            return Err(InvalidToken);
        }
        let header = decode_header(token).map_err(|_| InvalidToken)?;
        if header.alg != Algorithm::RS256 {
            return Err(InvalidToken);
        }
        let kid = header.kid.ok_or(InvalidToken)?;
        let mut keys = match self.cached() {
            Some((at, set)) if now - at < KEYS_TTL_SECS => set,
            stale => {
                self.refresh(now, stale.as_ref().map(|c| &c.1), false)
                    .await?
            }
        };
        if keys.find(&kid).is_none() {
            keys = self.refresh(now, Some(&keys), true).await?;
        }
        let jwk = keys.find(&kid).ok_or(InvalidToken)?;
        let key = DecodingKey::from_jwk(jwk).map_err(|_| InvalidToken)?;
        let c = decode::<Claims>(token, &key, &self.validation)
            .map_err(|_| InvalidToken)?
            .claims;
        if now >= c.exp {
            return Err(Expired);
        }
        Ok(WorkosClaims {
            user: c.sub,
            org: c.org_id.ok_or(NoOrg)?,
            expires_at: c.exp,
        })
    }
}

/// What the exchange needs from WorkOS.
pub struct Workos {
    pub verifier: TokenVerifier,
    pub users: Arc<dyn UserLookup>,
}

impl Workos {
    pub fn new(client: workos::Client, client_id: String) -> Self {
        Workos {
            verifier: TokenVerifier::new(client.clone(), client_id),
            users: Arc::new(client),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ExchangeRequest {
    agent: AgentId,
    /// Refused when present: only the gateway and registry place a call in a space, and a space
    /// opens the guest path (channels.md §4).
    #[serde(default)]
    space: Option<serde::de::IgnoredAny>,
}

/// `POST /v1/assertions`: a WorkOS access token in, a Mandate assertion for one agent out.
pub(crate) async fn exchange(
    State(s): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<ExchangeRequest>,
) -> Response {
    let Some(workos) = &s.workos else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    if req.space.is_some() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(token) = headers
        .get(http::header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let claims = match workos.verifier.verify(token, now).await {
        Ok(c) => c,
        Err(IdentityError::Upstream(detail)) => {
            tracing::warn!(%detail, "workos key fetch failed");
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        Err(_) => return StatusCode::UNAUTHORIZED.into_response(),
    };
    match issue(&s.store, workos.users.as_ref(), &claims, req, now).await {
        Ok(Some(a)) => Json(json!({
            "assertion": sign(&a, &s.assertion_signing_key),
            "expires_at": a.expires_at,
        }))
        .into_response(),
        Ok(None) => StatusCode::FORBIDDEN.into_response(),
        Err(IdentityError::Upstream(detail)) => {
            tracing::warn!(%detail, "workos user lookup failed");
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
        Err(error) => {
            tracing::warn!(%error, "assertion exchange failed");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

/// `None` unless the org is a tenant, the user a member, and the agent theirs or their team's.
async fn issue(
    store: &Store,
    users: &dyn UserLookup,
    c: &WorkosClaims,
    req: ExchangeRequest,
    now: i64,
) -> Result<Option<Assertion>, IdentityError> {
    let Some(tenant) = store.tenant_for_org(&c.org).await? else {
        return Ok(None);
    };
    let mut tx = store.begin(&tenant).await?;
    let member = match store::member_for_workos_user(&mut tx, &c.user).await? {
        Some(m) => m,
        None => {
            // First sign-in: link by verified email, within this org's tenant only. The
            // lookup is a network call, so no transaction is held across it.
            drop(tx);
            let Some(email) = users.verified_email(&c.user).await? else {
                return Ok(None);
            };
            tx = store.begin(&tenant).await?;
            let Some(m) = store::link_member_by_email(&mut tx, &email, &c.user).await? else {
                return Ok(None);
            };
            m
        }
    };
    if !store::may_use_agent(&mut tx, &member, &req.agent).await? {
        return Ok(None);
    }
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Some(Assertion {
        tenant,
        member: Some(member),
        agent: req.agent,
        run: None,
        space: None,
        principal: None,
        conversation: None,
        thread: None,
        body: None,
        purpose: None,
        // Never outlives the WorkOS proof it came from.
        source: None,
        turn: None,
        expires_at: (now + TTL_SECS).min(c.expires_at),
    }))
}

/// The directory's event stream after a cursor: WorkOS in production, recorded events in tests.
pub trait EventSource: Send + Sync {
    fn events_after(
        &self,
        after: Option<String>,
    ) -> BoxStream<'_, Result<EventSchema, IdentityError>>;
}

impl EventSource for workos::Client {
    // `list_events_auto_paging` borrows a temporary `EventsApi`, so its stream cannot be
    // returned; this is the same pager over `list_events`, borrowing the client instead.
    fn events_after(
        &self,
        after: Option<String>,
    ) -> BoxStream<'_, Result<EventSchema, IdentityError>> {
        let mut start = Some(after);
        workos::auto_paginate(move |page: Option<String>| {
            let mut p = ListEventsParams::new(EVENTS.map(String::from).to_vec());
            p.limit = Some(100);
            p.after = page.or_else(|| start.take().flatten());
            async move {
                let l = self.events().list_events(p).await?;
                Ok(workos::Page {
                    data: l.data,
                    list_metadata: workos::ListMetadata {
                        before: None,
                        after: l.list_metadata.after,
                    },
                })
            }
        })
        .map_err(upstream)
        .boxed()
    }
}

#[derive(Deserialize)]
struct DirUser {
    id: String,
    organization_id: String,
    state: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    first_name: Option<String>,
    #[serde(default)]
    last_name: Option<String>,
}

impl DirUser {
    /// `None` when the directory gives no name, so a stored one is kept.
    fn name(&self) -> Option<String> {
        let parts = [&self.first_name, &self.last_name];
        display_name(
            &parts
                .iter()
                .filter_map(|p| p.as_deref())
                .collect::<Vec<_>>()
                .join(" "),
        )
    }
}

#[derive(Deserialize)]
struct DirGroup {
    id: String,
    organization_id: String,
    #[serde(default)]
    name: Option<String>,
}

const MAX_NAME_CHARS: usize = 200;

/// Trimmed and capped; `None` if empty. Names are shown, never used for access.
/// Control, bidi and zero-width characters are dropped so a self-chosen sign-up name can't
/// render as someone else's (e.g. a right-to-left override) on cards and in the directory.
pub(crate) fn display_name(s: &str) -> Option<String> {
    let s: String = s
        .chars()
        .filter(|c| !c.is_control() || c.is_whitespace())
        .filter(|c| !crate::api::teams::invisible(*c))
        .collect();
    let s: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    (!s.is_empty()).then(|| s.chars().take(MAX_NAME_CHARS).collect())
}

/// A WorkOS (AuthKit) user; `user.deleted` carries no org.
#[derive(Deserialize)]
struct WorkosUser {
    id: String,
}

/// A WorkOS organization membership: a user's place in an org, with or without directory sync.
#[derive(Deserialize)]
struct OrgMembership {
    user_id: String,
    organization_id: String,
    #[serde(default)]
    status: Option<String>,
}

const MAX_WORKOS_ID_LEN: usize = 128;

/// A WorkOS id as given (matched exactly, never shown); `None` if it is not one.
fn workos_id(s: &str) -> Option<&str> {
    let ok = !s.is_empty()
        && s.len() <= MAX_WORKOS_ID_LEN
        && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    ok.then_some(s)
}

#[derive(Deserialize)]
struct GroupUser {
    user: DirUser,
    group: DirGroup,
}

/// An event reduced to what it does, with every id already validated.
enum Change {
    Member {
        id: MemberId,
        directory_user: String,
        email: Option<String>,
        workos_user: Option<String>,
        name: Option<String>,
    },
    RemoveMember(MemberId),
    /// Whoever in the tenant signs in as this WorkOS user, resolved where it is removed.
    RemoveWorkosUser(String),
    /// Whoever signs in as this WorkOS user, in every tenant: the user is deleted in WorkOS.
    RemoveWorkosUserEverywhere(String),
    Team {
        id: TeamId,
        group: String,
        name: Option<String>,
    },
    RemoveTeam(TeamId),
    Join {
        team: TeamId,
        group: String,
        team_name: Option<String>,
        member: MemberId,
        directory_user: String,
        email: Option<String>,
        workos_user: Option<String>,
        name: Option<String>,
    },
    Leave {
        team: TeamId,
        member: MemberId,
    },
    /// Nothing to change (an inactive user joining a group); only the cursor moves.
    Nothing,
}

/// Why an event was not applied: a permanent fault is dead-lettered and passed; a transient
/// one stops the run so the next tick retries it.
enum Fail {
    Permanent { org: Option<String>, error: String },
    Transient(IdentityError),
}

impl From<StoreError> for Fail {
    fn from(e: StoreError) -> Self {
        Fail::Transient(e.into())
    }
}

impl From<IdentityError> for Fail {
    fn from(e: IdentityError) -> Self {
        Fail::Transient(e)
    }
}

fn permanent(org: Option<&str>, error: impl std::fmt::Display) -> Fail {
    Fail::Permanent {
        org: org.map(str::to_owned),
        error: error.to_string(),
    }
}

/// Only the category and position: serde's message can quote values such as emails.
fn malformed(err: &serde_json::Error) -> Fail {
    let category = match err.classify() {
        serde_json::error::Category::Io => "io",
        serde_json::error::Category::Syntax => "syntax",
        serde_json::error::Category::Data => "data",
        serde_json::error::Category::Eof => "eof",
    };
    permanent(
        None,
        format!(
            "malformed data ({category} error at line {} column {})",
            err.line(),
            err.column()
        ),
    )
}

/// A WorkOS id as a Mandate id: lowercase, other characters as `_`, at most 64 long.
pub(crate) fn slug(s: &str) -> String {
    s.chars()
        .map(|c| c.to_ascii_lowercase())
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect()
}

/// The AuthKit user to link at sync. A lookup error means "no link" (first sign-in links
/// instead), so a WorkOS outage cannot hold back removals in every tenant.
async fn link(
    users: &dyn UserLookup,
    email: Option<&str>,
    org: &str,
    e: &EventSchema,
) -> Option<String> {
    match users.user_by_email(email?, org).await {
        Ok(user) => user,
        Err(error) => {
            tracing::warn!(id = %e.id, %error, "authkit user lookup failed; member left unlinked");
            None
        }
    }
}

/// `None` for an event type Mandate does not act on; otherwise the org's tenant (`None` if the
/// org has none and the event must not make one) and its change.
async fn prepare(
    store: &Store,
    users: &dyn UserLookup,
    e: &EventSchema,
) -> Result<Option<(Option<TenantId>, Change)>, Fail> {
    let data = serde_json::Value::Object(e.data.clone().into_iter().collect());
    let shape = |err: serde_json::Error| malformed(&err);
    let member_id =
        |id: &str, org: &str| MemberId::parse(&slug(id)).map_err(|err| permanent(Some(org), err));
    let team_id =
        |id: &str, org: &str| TeamId::parse(&slug(id)).map_err(|err| permanent(Some(org), err));
    let (org, change) = match e.event.as_str() {
        kind @ ("dsync.user.created" | "dsync.user.updated" | "dsync.user.deleted") => {
            let u: DirUser = serde_json::from_value(data).map_err(shape)?;
            let id = member_id(&u.id, &u.organization_id)?;
            // Suspended or inactive in the directory counts as gone.
            let change = if kind == "dsync.user.deleted" || u.state != "active" {
                Change::RemoveMember(id)
            } else {
                let workos_user = link(users, u.email.as_deref(), &u.organization_id, e).await;
                Change::Member {
                    id,
                    name: u.name(),
                    directory_user: u.id,
                    email: u.email,
                    workos_user,
                }
            };
            (u.organization_id, change)
        }
        kind @ ("dsync.group.created" | "dsync.group.updated" | "dsync.group.deleted") => {
            let g: DirGroup = serde_json::from_value(data).map_err(shape)?;
            let id = team_id(&g.id, &g.organization_id)?;
            let change = if kind == "dsync.group.deleted" {
                Change::RemoveTeam(id)
            } else {
                Change::Team {
                    id,
                    name: g.name.as_deref().and_then(display_name),
                    group: g.id,
                }
            };
            (g.organization_id, change)
        }
        kind @ ("dsync.group.user_added" | "dsync.group.user_removed") => {
            let GroupUser { user, group } = serde_json::from_value(data).map_err(shape)?;
            let org = group.organization_id;
            if user.organization_id != org {
                return Err(permanent(
                    Some(&org),
                    "user and group are in different orgs",
                ));
            }
            let member = member_id(&user.id, &org)?;
            let team = team_id(&group.id, &org)?;
            let change = if kind == "dsync.group.user_removed" {
                Change::Leave { team, member }
            } else if user.state == "active" {
                Change::Join {
                    team,
                    team_name: group.name.as_deref().and_then(display_name),
                    group: group.id,
                    member,
                    name: user.name(),
                    workos_user: link(users, user.email.as_deref(), &org, e).await,
                    directory_user: user.id,
                    email: user.email,
                }
            } else {
                Change::Nothing
            };
            (org, change)
        }
        kind @ ("organization_membership.updated" | "organization_membership.deleted") => {
            let m: OrgMembership = serde_json::from_value(data).map_err(shape)?;
            let org = m.organization_id;
            let user = workos_id(&m.user_id)
                .ok_or_else(|| permanent(Some(&org), "invalid workos user id"))?;
            // Inactive, pending or missing all count as gone (fail closed).
            let change = if kind == "organization_membership.updated"
                && m.status.as_deref() == Some("active")
            {
                // ponytail: the role in an active update is not followed here; it reaches Mandate at
                // the person's next sign-in or session re-check, so the members list can lag until then.
                Change::Nothing
            } else {
                Change::RemoveWorkosUser(user.to_owned())
            };
            // Only sign-in or the directory makes tenants: a membership in an unknown org is passed.
            let tenant = store.tenant_for_org(&org).await?;
            let change = match change {
                _ if tenant.is_none() => Change::Nothing,
                // Events replay oldest first (and far back on a first run): remove only whom
                // WorkOS still lists as gone, so a stale event cannot undo a later reactivation.
                Change::RemoveWorkosUser(u) if users.membership_active(&u, &org).await? => {
                    tracing::info!(id = %e.id, "membership event is stale; member kept");
                    Change::Nothing
                }
                change => change,
            };
            return Ok(Some((tenant, change)));
        }
        "user.deleted" => {
            let u: WorkosUser = serde_json::from_value(data).map_err(shape)?;
            let user = workos_id(&u.id).ok_or_else(|| permanent(None, "invalid workos user id"))?;
            // No staleness check: a deleted WorkOS user never comes back, and ids are not reused.
            return Ok(Some((
                None,
                Change::RemoveWorkosUserEverywhere(user.to_owned()),
            )));
        }
        _ => return Ok(None),
    };
    let tenant = match store.tenant_for_org(&org).await? {
        Some(t) => t,
        None => {
            let id = TenantId::parse(&slug(&org)).map_err(|err| permanent(Some(&org), err))?;
            new_tenant(store, &org, &id)
                .await?
                .ok_or_else(|| permanent(Some(&org), format!("tenant id {id} is taken")))?
        }
    };
    Ok(Some((Some(tenant), change)))
}

/// The org's tenant, created as `id` with `organization.created.v1` in the same transaction if
/// new; `None` if `id` already belongs to another org.
async fn new_tenant(
    store: &Store,
    org: &str,
    id: &TenantId,
) -> Result<Option<TenantId>, StoreError> {
    let mut tx = store.begin(id).await?;
    let created = sqlx::query(
        "insert into tenants (id, workos_org_id) values ($1, $2) on conflict do nothing",
    )
    .bind(id.as_str())
    .bind(org)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 1;
    if created {
        let actor = Actor::Directory;
        events::publish(&mut tx, Event::OrganizationCreated { actor }).await?;
    }
    tx.commit().await?;
    store.tenant_for_org(org).await
}

async fn member_exists(tx: &mut store::Tx, member: &MemberId) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(
        "select exists (select 1 from members where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
    )
    .bind(member.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

/// The one way a person leaves, whatever noticed it (directory, WorkOS membership, session
/// re-check). Always removes (fail closed), but records only someone who was a member; true if so.
pub async fn remove_member(
    tx: &mut store::Tx,
    member: &MemberId,
    actor: Actor,
) -> Result<bool, StoreError> {
    let existed = member_exists(tx, member).await?;
    store::remove_member(tx, member).await?;
    // Their browser sessions close at commit; the session sweep stops them (tools.md 3.2).
    crate::tools::session::close_for_member(tx, member).await?;
    // Their code sandbox sessions too (tools.md 20).
    crate::tools::code::close_for_member(tx, member).await?;
    // Their schedules stop at commit: no firing starts and no run's call passes the gate.
    crate::schedules::remove_for_member(tx, member).await?;
    // What they asked or were asked is cancelled at commit (tools.md 5.5).
    crate::pending::cancel_for_member(tx, member).await?;
    // Their memory is hidden at commit; `memory-purge` deletes what this marked.
    crate::tools::memory::remove_for_member(tx, member).await?;
    // Their channel accounts stop mapping to anyone the moment this commits.
    crate::channels::identity::unlink_all(tx, member, actor.clone()).await?;
    if existed {
        let member = member.clone();
        events::publish(tx, Event::MemberRemoved { member, actor }).await?;
    }
    Ok(existed)
}

/// The directory moved the member off its AuthKit user (an email change): the web sessions and
/// channel accounts that user signed in to or linked end with the link (ORY-293).
async fn end_old_link(tx: &mut store::Tx, member: &MemberId) -> Result<(), StoreError> {
    sqlx::query(
        "delete from sessions where tenant_id = current_setting('mandate.tenant', true) and member = $1",
    )
    .bind(member.as_str())
    .execute(&mut **tx)
    .await?;
    crate::channels::identity::unlink_all(tx, member, Actor::Directory).await?;
    tracing::info!(member = %member, "authkit link moved; its sessions and channel links ended");
    Ok(())
}

/// A member's directory name; `None` keeps the stored one: an event without one must not erase it.
/// Team names are set by `teams::sync_directory_team`.
async fn set_name(tx: &mut store::Tx, id: &str, name: Option<&str>) -> Result<(), StoreError> {
    let Some(name) = name else { return Ok(()) };
    sqlx::query(
        "update members set name = $2 where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .bind(name)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Removes the WorkOS user from each tenant linking them, one transaction per tenant; a
/// tenant without them is a no-op. False if another runner already passed this event.
async fn remove_everywhere(store: &Store, e: &EventSchema, user: &str) -> Result<bool, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let tenants: Vec<String> = sqlx::query_scalar("select id from tenants order by id")
        .fetch_all(&mut *tx)
        .await?;
    drop(tx);
    // ponytail: one query per tenant per deleted user (members are behind tenant RLS); a
    // security-definer lookup by WorkOS user would be narrower if tenants grow.
    for t in tenants {
        let mut tx = store.begin(&TenantId::parse(&t)?).await?;
        if store::cursor_passed(&mut tx, &e.id).await? {
            return Ok(false);
        }
        if let Some(id) = store::member_for_workos_user(&mut tx, user).await? {
            remove_member(&mut tx, &id, Actor::System).await?;
            tx.commit().await?;
            tracing::info!(id = %e.id, tenant = %t, member = %id, "deleted workos user removed");
        }
    }
    Ok(true)
}

/// One event, one transaction: the change and the cursor commit together or not at all.
/// False if another runner already passed this event. Without a tenant only the cursor moves;
/// a user deleted everywhere is removed tenant by tenant first, and a replay finds no one.
async fn apply(
    store: &Store,
    e: &EventSchema,
    tenant: Option<&TenantId>,
    change: Change,
) -> Result<bool, StoreError> {
    if let Change::RemoveWorkosUserEverywhere(user) = &change
        && !remove_everywhere(store, e, user).await?
    {
        return Ok(false);
    }
    let mut tx = match tenant {
        Some(t) => store.begin(t).await?,
        None => store.begin_untenanted().await?,
    };
    if store::cursor_passed(&mut tx, &e.id).await? {
        return Ok(false);
    }
    match change {
        Change::Member {
            id,
            directory_user,
            email,
            workos_user,
            name,
        } => {
            let existed = member_exists(&mut tx, &id).await?;
            let relinked = store::upsert_member(
                &mut tx,
                &id,
                &directory_user,
                email.as_deref(),
                workos_user.as_deref(),
            )
            .await?;
            if relinked {
                end_old_link(&mut tx, &id).await?;
            }
            set_name(&mut tx, id.as_str(), name.as_deref()).await?;
            store::ensure_personal_agent(&mut tx, &id).await?;
            let actor = Actor::Directory;
            let event = if existed {
                Event::MemberUpdated { member: id, actor }
            } else {
                Event::MemberCreated { member: id, actor }
            };
            events::publish(&mut tx, event).await?;
        }
        Change::RemoveMember(id) => {
            remove_member(&mut tx, &id, Actor::Directory).await?;
        }
        Change::RemoveWorkosUser(user) => {
            // Looked up in the removal's transaction; a sign-in racing this is caught by its next re-check.
            if let Some(id) = store::member_for_workos_user(&mut tx, &user).await? {
                remove_member(&mut tx, &id, Actor::System).await?;
            }
        }
        Change::Team { id, group, name } => {
            if !teams::sync_directory_team(&mut tx, &id, &group, name.as_deref()).await? {
                tracing::warn!(id = %e.id, team = %id, "a team made in Mandate holds this group's id; skipped");
            }
        }
        Change::RemoveTeam(id) => {
            if teams::directory_owns(&mut tx, &id).await? {
                teams::delete(&mut tx, &id, Actor::Directory).await?;
            }
        }
        // Removed tenant by tenant before this transaction.
        Change::RemoveWorkosUserEverywhere(_) => {}
        Change::Join {
            team,
            group,
            team_name,
            member,
            directory_user,
            email,
            workos_user,
            name,
        } => {
            let existed = member_exists(&mut tx, &member).await?;
            let relinked = store::upsert_member(
                &mut tx,
                &member,
                &directory_user,
                email.as_deref(),
                workos_user.as_deref(),
            )
            .await?;
            if relinked {
                end_old_link(&mut tx, &member).await?;
            }
            set_name(&mut tx, member.as_str(), name.as_deref()).await?;
            store::ensure_personal_agent(&mut tx, &member).await?;
            if teams::sync_directory_team(&mut tx, &team, &group, team_name.as_deref()).await? {
                teams::sync_directory_member(&mut tx, &team, &member, true).await?;
            }
            if !existed {
                let actor = Actor::Directory;
                events::publish(&mut tx, Event::MemberCreated { member, actor }).await?;
            }
        }
        Change::Leave { team, member } => {
            if teams::directory_owns(&mut tx, &team).await? {
                teams::sync_directory_member(&mut tx, &team, &member, false).await?;
            }
        }
        Change::Nothing => {}
    }
    store::set_directory_cursor(&mut tx, &e.id).await?;
    tx.commit().await?;
    tracing::info!(event = %e.event, id = %e.id, tenant = tenant.map(TenantId::as_str), "directory event applied");
    Ok(true)
}

/// Records an event that can never apply and moves the cursor past it, so one bad event
/// cannot hold back removals in every tenant.
async fn dead_letter(
    store: &Store,
    e: &EventSchema,
    org: Option<&str>,
    error: &str,
) -> Result<(), StoreError> {
    let mut tx = store.begin_untenanted().await?;
    if store::cursor_passed(&mut tx, &e.id).await? {
        return Ok(());
    }
    store::dead_letter(&mut tx, &e.id, &e.event, org, error).await?;
    store::set_directory_cursor(&mut tx, &e.id).await?;
    tx.commit().await?;
    tracing::error!(id = %e.id, event = %e.event, %error, "directory event dead-lettered");
    Ok(())
}

/// Pulls directory events after the stored cursor and applies each idempotently; returns how
/// many were applied. Returns 0 at once if another runner holds the sync lock.
pub async fn sync_directory(
    store: &Store,
    source: &impl EventSource,
    users: &impl UserLookup,
) -> Result<u64, IdentityError> {
    // Held (as an open session) until this function returns.
    let Some(_lock) = store.sync_lock().await? else {
        return Ok(0);
    };
    let mut events = source.events_after(store.directory_cursor().await?);
    let mut applied = 0;
    while let Some(e) = events.next().await {
        let e = e?;
        match prepare(store, users, &e).await {
            // An unknown type is skipped; the next applied event's cursor moves past it.
            Ok(None) => {}
            Ok(Some((tenant, change))) => {
                if apply(store, &e, tenant.as_ref(), change).await? {
                    applied += 1;
                }
            }
            Err(Fail::Permanent { org, error }) => {
                dead_letter(store, &e, org.as_deref(), &error).await?
            }
            Err(Fail::Transient(err)) => return Err(err),
        }
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_name_drops_control_bidi_and_zero_width() {
        assert_eq!(display_name("Ana\u{202e}hahS").as_deref(), Some("AnahahS"));
        assert_eq!(
            display_name("A\u{200b}na\u{0}  Shah\t").as_deref(),
            Some("Ana Shah")
        );
        assert_eq!(display_name("\u{200b}\u{feff} "), None);
        assert_eq!(display_name(&"x".repeat(300)).map(|s| s.len()), Some(200));
    }

    #[test]
    fn upstream_errors_never_carry_request_text() {
        use workos::transport::{TransportError, TransportErrorKind};
        let leak = "error sending request for url (https://api.workos.com/user_management/users?email=secret%40x.com)";
        let network =
            workos::Error::Network(TransportError::new(TransportErrorKind::Connect, leak));
        assert!(
            network.to_string().contains("secret"),
            "the raw text does leak"
        );
        let IdentityError::Upstream(s) = upstream(network) else {
            unreachable!()
        };
        assert!(!s.contains("secret"));
        assert_eq!(s, "network (Connect)");
        let api = workos::Error::Api(Box::new(workos::ApiError {
            status: 422,
            code: None,
            message: "secret@x.com is invalid".into(),
            request_id: None,
            retry_after: None,
            raw_body: Default::default(),
            headers: Default::default(),
        }));
        assert_eq!(
            upstream(api).to_string(),
            "workos request failed: status 422"
        );
    }

    #[test]
    fn slugs_are_valid_ids() {
        assert_eq!(slug("org_01HXYZ"), "org_01hxyz");
        assert_eq!(slug("a.b c/é"), "a_b_c__");
        assert_eq!(slug(&"X".repeat(80)).len(), 64);
        assert!(TenantId::parse(&slug("directory_user_01E1JG7J09H96KYP8HM9B0G5SJ")).is_ok());
    }

    #[test]
    fn workos_ids_are_plain_and_bounded() {
        assert_eq!(
            workos_id("user_01E4ZCR3C56J083X43JQXF3JK5"),
            Some("user_01E4ZCR3C56J083X43JQXF3JK5")
        );
        for bad in ["", "user ann", "user_ann@x.com", "usér", "user_%"] {
            assert_eq!(workos_id(bad), None, "{bad}");
        }
        assert!(workos_id(&"a".repeat(MAX_WORKOS_ID_LEN)).is_some());
        assert!(workos_id(&"a".repeat(MAX_WORKOS_ID_LEN + 1)).is_none());
    }

    #[test]
    fn malformed_data_never_quotes_values() {
        let data =
            serde_json::json!({"user": "ann@x.com", "group": {"id": "g", "organization_id": "o"}});
        let err = serde_json::from_value::<GroupUser>(data).err().unwrap();
        assert!(
            err.to_string().contains("ann@x.com"),
            "serde's text does leak"
        );
        let Fail::Permanent { error, .. } = malformed(&err) else {
            unreachable!()
        };
        assert!(!error.contains("ann@x.com"), "{error}");
        assert_eq!(error, "malformed data (data error at line 0 column 0)");
    }
}
