//! Who is who on a channel (docs/channels.md 4, 6.2): installations (an org's channel), linked
//! identities (a member's account on it), the install and link flows, and sender lookup.
//! Each state change publishes its event in its own transaction (section 10.1).
use super::credentials::Revoke;
use super::slack::{ApiBody, SlackApi, SlackRevoke};
use super::{
    ChannelKind, CredentialKey, CredentialStore, ExternalId, ExternalUser, InstallKey,
    Installation, MessageRef, Secret,
};
use crate::api::session::{Session, hash, secret};
use crate::api::{ApiError, ApiState, Input};
use crate::events::{self, Actor, Event};
use crate::ids::{AgentId, MemberId, TenantId};
use crate::store::{Store, StoreError, Tx};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{delete, get, post, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use url::Url;
use uuid::Uuid;

/// The kinds an org can turn on; `web` is always on.
pub const KINDS: [ChannelKind; 3] = [ChannelKind::Slack, ChannelKind::Whatsapp, ChannelKind::Sms];
// An OAuth round trip; the state is single use.
const LINK_TTL: Duration = Duration::minutes(10);
// The bot scopes of Mandate's Slack app (docs/deploy.md, Channels).
const SLACK_BOT_SCOPES: &str = "app_mentions:read,assistant:write,channels:history,channels:read,\
chat:write,files:read,files:write,groups:history,groups:read,im:history,im:read,im:write,\
mpim:history,mpim:read,reactions:write";

const NOT_INSTALLED: ApiError = ApiError::new(
    StatusCode::CONFLICT,
    "not_installed",
    "Your organization has not turned this channel on.",
);
const INSTALLED: ApiError = ApiError::new(
    StatusCode::CONFLICT,
    "installed",
    "This channel is already on.",
);
const NOT_A_TEAM_BOT: ApiError = ApiError::new(
    StatusCode::UNPROCESSABLE_ENTITY,
    "invalid_input",
    "Choose one of your organization's team agents.",
);

fn kind_str(k: &str) -> Option<ChannelKind> {
    KINDS.into_iter().find(|c| c.as_str() == k)
}

fn installation_row(
    tenant: &TenantId,
    row: (Uuid, String, Option<String>, Option<String>),
) -> Result<Option<Installation>, StoreError> {
    let (id, kind, external, agent) = row;
    let Some(kind) = kind_str(&kind) else {
        return Ok(None);
    };
    Ok(Some(Installation {
        tenant: tenant.clone(),
        id,
        kind,
        external_id: external.and_then(|e| ExternalId::parse(&e).ok()),
        agent: agent.map(|a| AgentId::parse(&a)).transpose()?,
    }))
}

/// A live installation of this tenant (the transaction's), by id.
pub async fn live_installation(
    tx: &mut Tx,
    tenant: &TenantId,
    id: Uuid,
) -> Result<Option<Installation>, StoreError> {
    let row: Option<(Uuid, String, Option<String>, Option<String>)> = sqlx::query_as(
        "select id, kind, external_id, agent from channel_installations \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and disabled_at is null",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    match row {
        Some(r) => installation_row(tenant, r),
        None => Ok(None),
    }
}

/// This tenant's live installation of a kind.
pub async fn live_of_kind(
    tx: &mut Tx,
    tenant: &TenantId,
    kind: ChannelKind,
) -> Result<Option<Installation>, StoreError> {
    let row: Option<(Uuid, String, Option<String>, Option<String>)> = sqlx::query_as(
        "select id, kind, external_id, agent from channel_installations \
         where tenant_id = current_setting('mandate.tenant', true) and kind = $1 and disabled_at is null",
    )
    .bind(kind.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    match row {
        Some(r) => installation_row(tenant, r),
        None => Ok(None),
    }
}

/// The live installation a provider request names: a Slack team through its route; a shared
/// number through the sender's linked identity (docs/channels.md 6.1, step 3).
pub async fn resolve(
    store: &Store,
    kind: ChannelKind,
    install: &InstallKey,
    sender: Option<&ExternalUser>,
) -> Result<Option<Installation>, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let route: Option<(String, Option<Uuid>)> = match install {
        InstallKey::Team(team) => {
            sqlx::query_as(
                "select tenant_id, installation from channel_installation_routes \
                 where kind = $1 and external_id = $2",
            )
            .bind(kind.as_str())
            .bind(team.as_str())
            .fetch_optional(&mut *tx)
            .await?
        }
        InstallKey::Shared => match sender {
            Some(s) => {
                sqlx::query_as(
                    "select tenant_id, null::uuid from channel_identity_routes \
                     where kind = $1 and external_id = $2",
                )
                .bind(s.kind.as_str())
                .bind(s.id.as_str())
                .fetch_optional(&mut *tx)
                .await?
            }
            None => None,
        },
    };
    tx.commit().await?;
    let Some((tenant, installation)) = route else {
        return Ok(None);
    };
    let tenant = TenantId::parse(&tenant)?;
    let mut tx = store.begin(&tenant).await?;
    let inst = match installation {
        Some(id) => live_installation(&mut tx, &tenant, id).await?,
        None => live_of_kind(&mut tx, &tenant, kind).await?,
    };
    tx.commit().await?;
    Ok(inst.filter(|i| i.kind == kind))
}

/// The member a provider account is linked to in this transaction's tenant; `None` when it is
/// unlinked, linked in another tenant, or its member is gone.
pub async fn member_for(tx: &mut Tx, user: &ExternalUser) -> Result<Option<MemberId>, StoreError> {
    let m: Option<String> = sqlx::query_scalar(
        "select i.member from channel_identity_routes r \
         join channel_identities i on i.tenant_id = r.tenant_id and i.kind = r.kind \
           and i.external_id = r.external_id and i.member = r.member \
         join members m on m.tenant_id = i.tenant_id and m.id = i.member \
         where r.kind = $1 and r.external_id = $2 \
           and r.tenant_id = current_setting('mandate.tenant', true)",
    )
    .bind(user.kind.as_str())
    .bind(user.id.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(m.map(|m| MemberId::parse(&m)).transpose()?)
}

/// True when `card` is a message the core posted itself through this installation (an approval
/// card or a member-request notice).
pub async fn core_card(
    tx: &mut Tx,
    installation: Uuid,
    card: &MessageRef,
) -> Result<bool, StoreError> {
    let ours: bool = sqlx::query_scalar(
        "select exists (select 1 from channel_messages \
         where tenant_id = current_setting('mandate.tenant', true) and installation = $1 and external_ref = $2)",
    )
    .bind(installation)
    .bind(card.as_str())
    .fetch_one(&mut **tx)
    .await?;
    Ok(ours)
}

/// Turns an installation off and drops its route, so the gateway and proxy refuse it the moment
/// this commits; `channel-cleanup` then revokes its token. False if it was not live.
pub async fn remove_installation(tx: &mut Tx, id: Uuid, actor: Actor) -> Result<bool, StoreError> {
    let row: Option<(String, Option<String>)> = sqlx::query_as(
        "update channel_installations set disabled_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and disabled_at is null \
         returning kind, external_id",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((kind, _)) = row else {
        return Ok(false);
    };
    sqlx::query(
        "delete from channel_installation_routes \
         where tenant_id = current_setting('mandate.tenant', true) and installation = $1",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?;
    if let Some(kind) = kind_str(&kind) {
        let event = Event::ChannelRemoved {
            installation: id,
            kind,
            actor,
        };
        events::publish(tx, event).await?;
    }
    Ok(true)
}

/// Removes a member's account on one kind; false if none was linked.
pub async fn unlink(
    tx: &mut Tx,
    member: &MemberId,
    kind: ChannelKind,
    actor: Actor,
) -> Result<bool, StoreError> {
    let gone: Vec<String> = sqlx::query_scalar(
        "delete from channel_identities \
         where tenant_id = current_setting('mandate.tenant', true) and member = $1 and kind = $2 \
         returning external_id",
    )
    .bind(member.as_str())
    .bind(kind.as_str())
    .fetch_all(&mut **tx)
    .await?;
    if gone.is_empty() {
        return Ok(false);
    }
    sqlx::query(
        "delete from channel_identity_routes \
         where tenant_id = current_setting('mandate.tenant', true) and member = $1 and kind = $2",
    )
    .bind(member.as_str())
    .bind(kind.as_str())
    .execute(&mut **tx)
    .await?;
    let event = Event::ChannelIdentityUnlinked {
        member: member.clone(),
        kind,
        actor,
    };
    events::publish(tx, event).await?;
    Ok(true)
}

/// Every account of a member who left the org, in the removal's transaction.
pub async fn unlink_all(tx: &mut Tx, member: &MemberId, actor: Actor) -> Result<(), StoreError> {
    for kind in KINDS {
        unlink(tx, member, kind, actor.clone()).await?;
    }
    Ok(())
}

/// Links an account to a member. `Ok(false)` when it is already someone else's (any tenant):
/// one provider account links to exactly one member. A member's earlier account on this kind
/// is replaced.
pub async fn link(
    tx: &mut Tx,
    member: &MemberId,
    user: &ExternalUser,
    via: &str,
) -> Result<bool, StoreError> {
    let owner: Option<(String, String)> = sqlx::query_as(
        "select tenant_id, member from channel_identity_routes where kind = $1 and external_id = $2",
    )
    .bind(user.kind.as_str())
    .bind(user.id.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    let tenant: String = sqlx::query_scalar("select current_setting('mandate.tenant', true)")
        .fetch_one(&mut **tx)
        .await?;
    match owner {
        Some((t, m)) if t == tenant && m == member.as_str() => return Ok(true),
        Some(_) => return Ok(false),
        None => {}
    }
    unlink(tx, member, user.kind, Actor::Member(member.clone())).await?;
    sqlx::query(
        "insert into channel_identities (tenant_id, member, kind, external_id, linked_via) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4)",
    )
    .bind(member.as_str())
    .bind(user.kind.as_str())
    .bind(user.id.as_str())
    .bind(via)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "insert into channel_identity_routes (kind, external_id, tenant_id, member) \
         values ($1, $2, current_setting('mandate.tenant'), $3)",
    )
    .bind(user.kind.as_str())
    .bind(user.id.as_str())
    .bind(member.as_str())
    .execute(&mut **tx)
    .await?;
    let event = Event::ChannelIdentityLinked {
        member: member.clone(),
        kind: user.kind,
    };
    events::publish(tx, event).await?;
    Ok(true)
}

/// Mandate's Slack app, for the install and link flows.
pub struct SlackApp {
    pub client_id: String,
    pub client_secret: Secret,
    pub slack: Arc<dyn SlackApi>,
    pub creds: Arc<dyn CredentialStore>,
    /// `MANDATE_API_ORIGIN`, for the redirect URIs Slack sends the browser back to.
    pub api_origin: String,
}

impl SlackApp {
    fn redirect_uri(&self, flow: &str) -> String {
        format!(
            "{}/v1/channels/slack/{flow}/callback",
            self.api_origin.trim_end_matches('/')
        )
    }
}

/// Every web route of section 6.2 this module serves, behind the API's session and CSRF checks.
pub fn web_routes(app: Arc<SlackApp>) -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/channels", get(list))
        .route("/v1/channels/slack/install", post(slack_install))
        .route(
            "/v1/channels/slack/install/callback",
            get(slack_install_callback),
        )
        .route("/v1/channels/slack/link", post(slack_link))
        .route("/v1/channels/slack/link/callback", get(slack_link_callback))
        .route("/v1/channels/{kind}/enable", post(enable))
        .route("/v1/channels/installations/{id}", delete(remove))
        .route("/v1/channels/installations/{id}/agent", put(set_agent))
        .route("/v1/channels/identities/{kind}", delete(unlink_route))
        .layer(Extension(app))
}

fn admin(s: &Session) -> Result<(), ApiError> {
    if s.is_admin() {
        Ok(())
    } else {
        Err(ApiError::forbidden())
    }
}

/// The last four digits of an E.164 phone: all the web is ever told of a linked number.
fn phone_ending(phone: &str) -> Option<&str> {
    let digits = phone.strip_prefix('+')?;
    let ok = digits.len() >= 4 && digits.bytes().all(|b| b.is_ascii_digit());
    ok.then(|| &digits[digits.len() - 4..])
}

/// `GET /v1/channels`: each kind, whether the org turned it on, and whether the caller linked it
/// (for a phone, with its last four digits).
async fn list(State(api): State<Arc<ApiState>>, s: Session) -> Result<Json<Value>, ApiError> {
    let mut tx = api.store.begin(&s.tenant).await?;
    let mut out = vec![];
    for kind in KINDS {
        let inst = live_of_kind(&mut tx, &s.tenant, kind).await?;
        let linked: Option<String> = sqlx::query_scalar(
            "select external_id from channel_identities \
             where tenant_id = current_setting('mandate.tenant', true) and member = $1 and kind = $2",
        )
        .bind(s.member.as_str())
        .bind(kind.as_str())
        .fetch_optional(&mut *tx)
        .await?;
        let mut item = json!({
            "kind": kind.as_str(),
            "enabled": inst.is_some(),
            "linked": linked.is_some(),
        });
        if kind != ChannelKind::Slack
            && let Some(ending) = linked.as_deref().and_then(phone_ending)
        {
            item["ending"] = json!(ending);
        }
        if let Some(i) = inst {
            item["installation"] = json!({ "id": i.id, "agent": i.agent });
        }
        out.push(item);
    }
    tx.commit().await?;
    Ok(Json(json!({ "channels": out })))
}

/// A single-use OAuth state for this member and flow, kept only as a hash: `<id>.<secret>`.
async fn new_state(api: &ApiState, s: &Session, flow: &str) -> Result<String, ApiError> {
    let id = Uuid::new_v4();
    let secret = secret()?;
    let mut tx = api.store.begin(&s.tenant).await?;
    sqlx::query(
        "insert into channel_links (tenant_id, id, member, kind, secret_hash, expires_at) \
         values (current_setting('mandate.tenant'), $1, $2, 'slack', $3, $4)",
    )
    .bind(id)
    .bind(s.member.as_str())
    .bind(hash(&format!("{flow}:{secret}")).as_slice())
    .bind(OffsetDateTime::now_utc() + LINK_TTL)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(format!("{}.{secret}", id.simple()))
}

/// Spends a state: it must be this member's, for this flow, unexpired. Single use either way.
async fn take_state(
    api: &ApiState,
    s: &Session,
    flow: &str,
    state: &str,
) -> Result<bool, ApiError> {
    let Some((id, secret)) = state.split_once('.') else {
        return Ok(false);
    };
    let Ok(id) = Uuid::parse_str(id) else {
        return Ok(false);
    };
    let mut tx = api.store.begin(&s.tenant).await?;
    let found: Option<Uuid> = sqlx::query_scalar(
        "delete from channel_links where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 and member = $2 and kind = 'slack' and secret_hash = $3 and expires_at > now() \
         returning id",
    )
    .bind(id)
    .bind(s.member.as_str())
    .bind(hash(&format!("{flow}:{secret}")).as_slice())
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(found.is_some())
}

fn authorize_url(base: &str, params: &[(&str, &str)]) -> Result<Json<Value>, ApiError> {
    let url = Url::parse_with_params(base, params).map_err(|_| ApiError::internal())?;
    Ok(Json(json!({ "url": url.as_str() })))
}

/// `POST /v1/channels/slack/install`: Slack's OAuth v2 URL, for an admin.
async fn slack_install(
    State(api): State<Arc<ApiState>>,
    Extension(app): Extension<Arc<SlackApp>>,
    s: Session,
) -> Result<Json<Value>, ApiError> {
    admin(&s)?;
    let mut tx = api.store.begin(&s.tenant).await?;
    let live = live_of_kind(&mut tx, &s.tenant, ChannelKind::Slack).await?;
    tx.commit().await?;
    if live.is_some() {
        return Err(INSTALLED);
    }
    let state = new_state(&api, &s, "install").await?;
    authorize_url(
        "https://slack.com/oauth/v2/authorize",
        &[
            ("client_id", app.client_id.as_str()),
            ("scope", SLACK_BOT_SCOPES),
            ("state", state.as_str()),
            ("redirect_uri", app.redirect_uri("install").as_str()),
        ],
    )
}

#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
    state: Option<String>,
}

fn back(api: &ApiState, outcome: &str) -> Response {
    let url = format!(
        "{}/settings/channels?{outcome}",
        api.web_origin.trim_end_matches('/')
    );
    Redirect::to(&url).into_response()
}

fn bounded(v: Option<&String>, max: usize) -> Option<&str> {
    v.map(String::as_str)
        .filter(|s| !s.is_empty() && s.len() <= max)
}

/// `GET /v1/channels/slack/install/callback`: stores the workspace's bot token and turns Slack on.
async fn slack_install_callback(
    State(api): State<Arc<ApiState>>,
    Extension(app): Extension<Arc<SlackApp>>,
    s: Session,
    q: Query<Callback>,
) -> Result<Response, ApiError> {
    admin(&s)?;
    let (Some(state), Some(code)) = (
        bounded(q.state.as_ref(), 200),
        bounded(q.code.as_ref(), 512),
    ) else {
        return Ok(back(&api, "error=state"));
    };
    if !take_state(&api, &s, "install", state).await? {
        return Ok(back(&api, "error=state"));
    }
    let redirect = app.redirect_uri("install");
    let answer = app
        .slack
        .exchange(
            "oauth.v2.access",
            &[
                ("client_id", app.client_id.as_str()),
                ("client_secret", app.client_secret.expose()),
                ("code", code),
                ("redirect_uri", redirect.as_str()),
            ],
        )
        .await;
    let parsed = answer.ok().filter(|a| a["ok"] == true).and_then(|a| {
        let team = ExternalId::parse(a["team"]["id"].as_str()?).ok()?;
        let token = a["access_token"]
            .as_str()
            .filter(|t| t.starts_with("xoxb-"))?;
        Some((team, Secret::new(token.to_owned())))
    });
    let Some((team, token)) = parsed else {
        return Ok(back(&api, "error=slack"));
    };
    match install(&api.store, &app.creds, &s, &team, &token).await? {
        Installed::Done => Ok(back(&api, "installed=slack")),
        Installed::Taken => Ok(back(&api, "error=taken")),
        Installed::Unrouted => {
            // Installed in Slack but routed nowhere: its events could only fail.
            // ponytail: another org routing this workspace between the check and here loses its token.
            if let Err(e) = SlackRevoke(app.slack.clone()).revoke(&token).await {
                tracing::warn!(error = %e, "an unrouted Slack token was not revoked");
            }
            Ok(back(&api, "error=taken"))
        }
        Installed::StoreFailed => Ok(back(&api, "error=slack")),
    }
}

enum Installed {
    Done,
    /// The workspace is routed already; Slack may have answered its live token, which is kept.
    Taken,
    /// The org has another workspace on, so this one's new token routes nowhere.
    Unrouted,
    StoreFailed,
}

/// The installation, its route and its event in one transaction; the token is stored first, so
/// a committed installation always has one.
async fn install(
    store: &Store,
    creds: &Arc<dyn CredentialStore>,
    s: &Session,
    team: &ExternalId,
    token: &Secret,
) -> Result<Installed, ApiError> {
    let id = Uuid::new_v4();
    let key = CredentialKey {
        tenant: s.tenant.clone(),
        installation: id,
    };
    let mut tx = store.begin(&s.tenant).await?;
    let routed: bool = sqlx::query_scalar(
        "select exists (select 1 from channel_installation_routes where kind = 'slack' and external_id = $1)",
    )
    .bind(team.as_str())
    .fetch_one(&mut *tx)
    .await?;
    if routed {
        return Ok(Installed::Taken);
    }
    if live_of_kind(&mut tx, &s.tenant, ChannelKind::Slack)
        .await?
        .is_some()
    {
        return Ok(Installed::Unrouted);
    }
    let inserted = async {
        sqlx::query(
            "insert into channel_installations (tenant_id, id, kind, external_id, credential_ref, installed_by) \
             values (current_setting('mandate.tenant'), $1, 'slack', $2, $3, $4)",
        )
        .bind(id)
        .bind(team.as_str())
        .bind(key.reference())
        .bind(s.member.as_str())
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "insert into channel_installation_routes (kind, external_id, tenant_id, installation) \
             values ('slack', $1, current_setting('mandate.tenant'), $2)",
        )
        .bind(team.as_str())
        .bind(id)
        .execute(&mut *tx)
        .await
    }
    .await;
    match inserted {
        Ok(_) => {}
        // Another install won the race for this workspace or this org.
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => return Ok(Installed::Taken),
        Err(e) => return Err(e.into()),
    }
    let event = Event::ChannelInstalled {
        installation: id,
        kind: ChannelKind::Slack,
        by: s.member.clone(),
    };
    events::publish(&mut tx, event).await?;
    if creds.put(&key, token).await.is_err() {
        return Ok(Installed::StoreFailed);
    }
    // ponytail: a commit that fails after the put leaves an unused secret under the prefix.
    tx.commit().await?;
    Ok(Installed::Done)
}

/// `POST /v1/channels/{kind}/enable`: the shared number's kinds (WhatsApp, SMS).
async fn enable(
    State(api): State<Arc<ApiState>>,
    s: Session,
    Path(kind): Path<String>,
) -> Result<Response, ApiError> {
    admin(&s)?;
    let kind = match kind_str(&kind) {
        Some(k @ (ChannelKind::Whatsapp | ChannelKind::Sms)) => k,
        _ => return Err(ApiError::not_found()),
    };
    let id = Uuid::new_v4();
    let mut tx = api.store.begin(&s.tenant).await?;
    let inserted = sqlx::query(
        "insert into channel_installations (tenant_id, id, kind, installed_by) \
         values (current_setting('mandate.tenant'), $1, $2, $3)",
    )
    .bind(id)
    .bind(kind.as_str())
    .bind(s.member.as_str())
    .execute(&mut *tx)
    .await;
    match inserted {
        Ok(_) => {}
        Err(sqlx::Error::Database(e)) if e.is_unique_violation() => return Err(INSTALLED),
        Err(e) => return Err(e.into()),
    }
    let event = Event::ChannelInstalled {
        installation: id,
        kind,
        by: s.member.clone(),
    };
    events::publish(&mut tx, event).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(json!({ "installation": id }))).into_response())
}

fn installation_id(raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| ApiError::not_found())
}

/// `DELETE /v1/channels/installations/{id}`.
async fn remove(
    State(api): State<Arc<ApiState>>,
    s: Session,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    admin(&s)?;
    let id = installation_id(&id)?;
    let mut tx = api.store.begin(&s.tenant).await?;
    if !remove_installation(&mut tx, id, Actor::Member(s.member.clone())).await? {
        return Err(ApiError::not_found());
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AgentBody {
    agent: Option<AgentId>,
}

/// `PUT /v1/channels/installations/{id}/agent`: a team bot of this org, or none.
async fn set_agent(
    State(api): State<Arc<ApiState>>,
    s: Session,
    Path(id): Path<String>,
    Input(body): Input<AgentBody>,
) -> Result<StatusCode, ApiError> {
    admin(&s)?;
    let id = installation_id(&id)?;
    let mut tx = api.store.begin(&s.tenant).await?;
    if let Some(agent) = &body.agent {
        let ok: bool = sqlx::query_scalar(
            "select exists (select 1 from agents where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1 and kind = 'team' and not disabled)",
        )
        .bind(agent.as_str())
        .fetch_one(&mut *tx)
        .await?;
        if !ok {
            return Err(NOT_A_TEAM_BOT);
        }
    }
    let kind: Option<String> = sqlx::query_scalar(
        "update channel_installations set agent = $2 \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and disabled_at is null \
         returning kind",
    )
    .bind(id)
    .bind(body.agent.as_ref().map(AgentId::as_str))
    .fetch_optional(&mut *tx)
    .await?;
    let Some(kind) = kind.as_deref().and_then(kind_str) else {
        return Err(ApiError::not_found());
    };
    let event = Event::ChannelUpdated {
        installation: id,
        kind,
        by: s.member.clone(),
    };
    events::publish(&mut tx, event).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /v1/channels/slack/link`: Sign in with Slack (OpenID Connect), in the org's workspace.
async fn slack_link(
    State(api): State<Arc<ApiState>>,
    Extension(app): Extension<Arc<SlackApp>>,
    s: Session,
) -> Result<Json<Value>, ApiError> {
    let mut tx = api.store.begin(&s.tenant).await?;
    let inst = live_of_kind(&mut tx, &s.tenant, ChannelKind::Slack).await?;
    tx.commit().await?;
    let Some(team) = inst.and_then(|i| i.external_id) else {
        return Err(NOT_INSTALLED);
    };
    let state = new_state(&api, &s, "link").await?;
    let nonce = secret()?;
    authorize_url(
        "https://slack.com/openid/connect/authorize",
        &[
            ("response_type", "code"),
            ("scope", "openid"),
            ("client_id", app.client_id.as_str()),
            ("state", state.as_str()),
            ("nonce", nonce.as_str()),
            ("team", team.as_str()),
            ("redirect_uri", app.redirect_uri("link").as_str()),
        ],
    )
}

/// The Slack account a link code proves: `(team, user)` from Slack's userInfo, or `None`.
async fn slack_account(app: &SlackApp, code: &str) -> Option<(String, String)> {
    let redirect = app.redirect_uri("link");
    let tokens = app
        .slack
        .exchange(
            "openid.connect.token",
            &[
                ("client_id", app.client_id.as_str()),
                ("client_secret", app.client_secret.expose()),
                ("code", code),
                ("redirect_uri", redirect.as_str()),
            ],
        )
        .await
        .ok()
        .filter(|a| a["ok"] == true)?;
    let access = Secret::new(tokens["access_token"].as_str()?.to_owned());
    let info = app
        .slack
        .call(
            &access,
            "openid.connect.userInfo",
            &ApiBody::json(Map::new()),
        )
        .await
        .ok()
        .filter(|a| a["ok"] == true)?;
    let team = info["https://slack.com/team_id"].as_str()?.to_owned();
    let user = info["https://slack.com/user_id"].as_str()?.to_owned();
    Some((team, user))
}

/// `GET /v1/channels/slack/link/callback`: links the member's Slack account, only in the org's
/// own workspace, and only if no one else holds it.
async fn slack_link_callback(
    State(api): State<Arc<ApiState>>,
    Extension(app): Extension<Arc<SlackApp>>,
    s: Session,
    q: Query<Callback>,
) -> Result<Response, ApiError> {
    let (Some(state), Some(code)) = (
        bounded(q.state.as_ref(), 200),
        bounded(q.code.as_ref(), 512),
    ) else {
        return Ok(back(&api, "error=state"));
    };
    if !take_state(&api, &s, "link", state).await? {
        return Ok(back(&api, "error=state"));
    }
    let Some((team, user)) = slack_account(&app, code).await else {
        return Ok(back(&api, "error=slack"));
    };
    let mut tx = api.store.begin(&s.tenant).await?;
    let ours = live_of_kind(&mut tx, &s.tenant, ChannelKind::Slack)
        .await?
        .and_then(|i| i.external_id);
    if ours.as_ref().map(ExternalId::as_str) != Some(team.as_str()) {
        return Ok(back(&api, "error=team"));
    }
    let Ok(id) = ExternalId::parse(&format!("{team}:{user}")) else {
        return Ok(back(&api, "error=slack"));
    };
    let account = ExternalUser {
        kind: ChannelKind::Slack,
        id,
    };
    match link(&mut tx, &s.member, &account, "oauth").await {
        Ok(true) => {}
        Ok(false) => return Ok(back(&api, "error=taken")),
        Err(StoreError::Db(sqlx::Error::Database(e))) if e.is_unique_violation() => {
            return Ok(back(&api, "error=taken"));
        }
        Err(e) => return Err(e.into()),
    }
    tx.commit().await?;
    Ok(back(&api, "linked=slack"))
}

/// `DELETE /v1/channels/identities/{kind}`.
async fn unlink_route(
    State(api): State<Arc<ApiState>>,
    s: Session,
    Path(kind): Path<String>,
) -> Result<StatusCode, ApiError> {
    let kind = kind_str(&kind).ok_or_else(ApiError::not_found)?;
    let mut tx = api.store.begin(&s.tenant).await?;
    if !unlink(&mut tx, &s.member, kind, Actor::Member(s.member.clone())).await? {
        return Err(ApiError::not_found());
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::phone_ending;

    #[test]
    fn a_phone_ending_is_its_last_four_digits_and_nothing_else_has_one() {
        assert_eq!(phone_ending("+15551234567"), Some("4567"));
        assert_eq!(phone_ending("+1234"), Some("1234"));
        // Slack ids and anything not E.164 name no ending.
        assert_eq!(phone_ending("T0123:U0456"), None);
        assert_eq!(phone_ending("15551234567"), None);
        assert_eq!(phone_ending("+123"), None);
        assert_eq!(phone_ending("+1555123456a"), None);
    }
}
