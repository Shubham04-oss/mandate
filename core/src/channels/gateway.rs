//! The gateway (docs/channels.md 6.1): every provider webhook is verified here, mapped to an
//! installation, a member, a space, a thread and an agent, and only then forwarded to eve with a
//! forward assertion. Approval clicks are handled here and never reach eve.
use super::identity;
use super::{
    ActionReply, Adapter, ChannelError, ChannelKind, CoreActions, ExternalId, ExternalUser,
    Inbound, InstallKey, Installation, Sender, SpaceKind, ThreadKey,
};
use crate::assertion::{Assertion, BodyHash, PrincipalKind, Purpose, TTL_SECS, sign};
use crate::events::Actor;
use crate::ids::{AgentId, MemberId, SpaceId, TenantId};
use crate::settings::{self, Multiplayer};
use crate::store::{self, Store, StoreError, Tx};
use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::{OriginalUri, State};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use ed25519_dalek::SigningKey;
use http::{HeaderMap, StatusCode, header};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use time::OffsetDateTime;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::timeout::TimeoutLayer;
use tracing::Instrument;
use tracing::field::Empty;
use url::Url;
use uuid::Uuid;

const MAX_BODY: usize = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(10);
// Slack wants an answer within 3 s.
const FORWARD_TIMEOUT: Duration = Duration::from_millis(2500);
const PROMPT_EVERY: Duration = Duration::from_secs(60 * 60);

/// Until stream B's `Decisions` is registered, every click is refused (fail closed).
pub struct Unwired;

#[async_trait]
impl CoreActions for Unwired {
    async fn handle(&self, _: &TenantId, _: &MemberId, _: &str, _: ChannelKind) -> ActionReply {
        tracing::warn!("a core action arrived but no CoreActions is registered");
        ActionReply::Invalid
    }
}

pub struct Gateway {
    store: Store,
    signing: SigningKey,
    eve: Url,
    http: reqwest::Client,
    actions: Arc<dyn CoreActions>,
    adapters: HashMap<ChannelKind, Arc<dyn Adapter>>,
    /// `MANDATE_API_ORIGIN`: the public URL a provider signed (Twilio).
    api_origin: String,
    /// Where an unlinked sender links: `{web}/settings/channels`.
    link_url: Url,
    /// When each unlinked sender was last prompted.
    // ponytail: in process; one core task. A restart may prompt a sender once more.
    prompted: Mutex<HashMap<[u8; 32], Instant>>,
}

/// What happened to one inbound request, for its span.
type Outcome = &'static str;

/// A signed delivery from a workspace with no live installation: dropped, logged and answered 200,
/// since a provider that sees enough failures turns the app's events off for every workspace.
fn unrouted() -> (Outcome, Response) {
    tracing::warn!("signed delivery from an unrouted workspace dropped");
    ("unrouted", StatusCode::OK.into_response())
}

impl Gateway {
    pub fn new(
        store: Store,
        signing: SigningKey,
        eve: Url,
        actions: Arc<dyn CoreActions>,
        adapters: Vec<Arc<dyn Adapter>>,
        api_origin: String,
        web_origin: &str,
    ) -> Result<Arc<Gateway>, ChannelError> {
        let link_url = Url::parse(&format!(
            "{}/settings/channels",
            web_origin.trim_end_matches('/')
        ))
        .map_err(|_| ChannelError::Malformed)?;
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(2))
            // eve is private: a redirect is never expected and never followed.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| ChannelError::Unreachable)?;
        Ok(Arc::new(Gateway {
            store,
            signing,
            eve,
            http,
            actions,
            adapters: adapters.into_iter().map(|a| (a.kind(), a)).collect(),
            api_origin: api_origin.trim_end_matches('/').to_owned(),
            link_url,
            prompted: Mutex::new(HashMap::new()),
        }))
    }

    /// One provider webhook, start to finish, in a `channel.inbound` span.
    pub async fn inbound(
        self: &Arc<Self>,
        kind: ChannelKind,
        path: &str,
        headers: &HeaderMap,
        body: Bytes,
    ) -> Response {
        let span = tracing::info_span!(
            "channel.inbound",
            channel.kind = kind.as_str(),
            outcome = Empty,
            tenant.id = Empty,
        );
        let res = self
            .run(kind, path, headers, body)
            .instrument(span.clone())
            .await;
        let (outcome, res) = match res {
            Ok(r) => r,
            Err(e) => {
                tracing::error!(parent: &span, error = %e, "channel inbound failed");
                ("error", StatusCode::SERVICE_UNAVAILABLE.into_response())
            }
        };
        span.record("outcome", outcome);
        res
    }

    async fn run(
        self: &Arc<Self>,
        kind: ChannelKind,
        path: &str,
        headers: &HeaderMap,
        body: Bytes,
    ) -> Result<(Outcome, Response), StoreError> {
        let Some(adapter) = self.adapters.get(&kind).cloned() else {
            return Ok(("refused", StatusCode::NOT_FOUND.into_response()));
        };
        let url = format!("{}{path}", self.api_origin);
        let now = OffsetDateTime::now_utc();
        if adapter.verify(headers, &url, &body, now).is_err() {
            return Ok(("refused", StatusCode::UNAUTHORIZED.into_response()));
        }
        let ok = || StatusCode::OK.into_response();
        // A field the core needs and cannot parse: dropped, not retried.
        let Ok(inbound) = adapter.parse(headers, &body) else {
            return Ok(("ignored", ok()));
        };
        match inbound {
            Inbound::Challenge(c) => {
                Ok(("challenge", Json(json!({ "challenge": c })).into_response()))
            }
            Inbound::Ignore => Ok(("ignored", ok())),
            Inbound::Lifecycle { install, removed } => {
                if removed {
                    self.lifecycle(kind, &install).await?;
                }
                Ok(("lifecycle", ok()))
            }
            Inbound::CoreAction {
                install,
                sender,
                token,
                card,
            } => {
                let Some(inst) =
                    identity::resolve(&self.store, kind, &install, Some(&sender)).await?
                else {
                    return Ok(match install {
                        InstallKey::Team(_) => unrouted(),
                        InstallKey::Shared => ("refused", StatusCode::NOT_FOUND.into_response()),
                    });
                };
                crate::telemetry::record_tenant(inst.tenant.as_str());
                let mut tx = self.store.begin(&inst.tenant).await?;
                let member = identity::member_for(&mut tx, &sender).await?;
                // A decide button counts only on the core's own card, never on a copy eve posted.
                let ours = match &card {
                    Some(c) => identity::core_card(&mut tx, inst.id, c).await?,
                    None => true,
                };
                tx.commit().await?;
                if !ours {
                    return Ok(("refused", ok()));
                }
                let Some(member) = member else {
                    return Ok(("unlinked", ok()));
                };
                let reply = self
                    .actions
                    .handle(&inst.tenant, &member, &token, kind)
                    .await;
                tracing::info!(reply = ?reply, "core action handled");
                Ok(("core_action", ok()))
            }
            Inbound::Message {
                install,
                sender,
                space,
                thread,
                event_id,
                opens,
            } => {
                let m = Message {
                    install,
                    sender,
                    space,
                    thread,
                    event_id,
                    opens,
                };
                self.message(adapter, kind, headers, body, m).await
            }
        }
    }

    /// The provider uninstalled the app or revoked its token: off at once.
    async fn lifecycle(&self, kind: ChannelKind, install: &ExternalId) -> Result<(), StoreError> {
        let key = InstallKey::Team(install.clone());
        let Some(inst) = identity::resolve(&self.store, kind, &key, None).await? else {
            return Ok(());
        };
        let mut tx = self.store.begin(&inst.tenant).await?;
        identity::remove_installation(&mut tx, inst.id, Actor::System).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn message(
        self: &Arc<Self>,
        adapter: Arc<dyn Adapter>,
        kind: ChannelKind,
        headers: &HeaderMap,
        body: Bytes,
        m: Message,
    ) -> Result<(Outcome, Response), StoreError> {
        let user = match &m.sender {
            Sender::User(u) => Some(u),
            Sender::Bot => None,
        };
        let Some(inst) = identity::resolve(&self.store, kind, &m.install, user).await? else {
            // A shared number names no tenant: an unlinked phone gets the link prompt, and a
            // linked one whose org has the channel off is refused.
            return Ok(match (&m.install, user) {
                (InstallKey::Shared, Some(u)) if !routed(&self.store, u).await? => {
                    ("unlinked", self.prompt(adapter.as_ref(), None, u).await)
                }
                (InstallKey::Shared, _) => ("refused", StatusCode::FORBIDDEN.into_response()),
                (InstallKey::Team(_), _) => unrouted(),
            });
        };
        crate::telemetry::record_tenant(inst.tenant.as_str());
        // In its own task, so a request the provider gives up on (or the timeout layer drops)
        // still forwards and keeps or releases its claim: none is left behind by a cancel.
        let gw = Arc::clone(self);
        let headers = headers.clone();
        let task = async move {
            gw.claimed(adapter.as_ref(), &headers, &body, &inst, &m)
                .await
        };
        match tokio::spawn(task.in_current_span()).await {
            Ok(res) => res,
            Err(e) => {
                tracing::error!(error = %e, "inbound delivery task failed");
                Ok(("error", StatusCode::SERVICE_UNAVAILABLE.into_response()))
            }
        }
    }

    /// Claims the event, delivers it, and gives the claim back if eve never took it.
    async fn claimed(
        &self,
        adapter: &dyn Adapter,
        headers: &HeaderMap,
        body: &[u8],
        inst: &Installation,
        m: &Message,
    ) -> Result<(Outcome, Response), StoreError> {
        // Claimed before anything else, in its own transaction, so a concurrent copy or a retry
        // during a slow forward is a duplicate (ORY-114).
        if let Some(e) = &m.event_id
            && !claim(&self.store, &inst.tenant, inst.id, e).await?
        {
            return Ok(("duplicate", StatusCode::OK.into_response()));
        }
        let res = self.deliver(adapter, headers, body, inst, m).await;
        // eve never took it: the claim is given back so the provider's retry is delivered.
        let release = matches!(res, Err(_) | Ok((_, _, Delivery::Undelivered)));
        if release
            && let Some(e) = &m.event_id
            && let Err(err) = unclaim(&self.store, &inst.tenant, inst.id, e).await
        {
            tracing::error!(error = %err, "could not release an inbound claim");
        }
        let (outcome, res, _) = res?;
        Ok((outcome, res))
    }

    /// One claimed message: dropped, prompted or forwarded.
    async fn deliver(
        &self,
        adapter: &dyn Adapter,
        headers: &HeaderMap,
        body: &[u8],
        inst: &Installation,
        m: &Message,
    ) -> Result<(Outcome, Response, Delivery), StoreError> {
        let user = match &m.sender {
            Sender::User(u) => u,
            Sender::Bot => return Ok(dropped()),
        };
        let mut tx = self.store.begin(&inst.tenant).await?;
        let linked = identity::member_for(&mut tx, user).await?;
        let mut bound = bound_thread(&mut tx, inst.id, &m.thread).await?;
        // A direct space's thread is its starter's alone: an account linked to someone else since
        // (a recycled phone) starts a new thread, never joins the last owner's (ORY-287).
        if m.space.1 == SpaceKind::Direct
            && let (Some(b), Some(who)) = (&bound, &linked)
            && b.starter.as_ref() != Some(who)
        {
            detach_thread(&mut tx, b.id).await?;
            tracing::info!("a direct thread passed to its account's new owner was detached");
            bound = None;
        }
        // Outside a mention, a DM and a bound thread, nothing is forwarded (nor anyone prompted).
        if bound.is_none() && !m.opens {
            return Ok(dropped());
        }
        // Only the thread's starter is forwarded where the space says so; `Some(None)` (starter
        // unknown) forwards no one.
        let only = match &bound {
            Some(b)
                if settings::multiplayer(&mut tx, Some(&b.space)).await?
                    == Multiplayer::StarterOnly =>
            {
                Some(b.starter.clone())
            }
            _ => None,
        };
        let unlinked = linked.is_none();
        let allowed = |who: &MemberId| only.as_ref().is_none_or(|s| s.as_ref() == Some(who));
        let Some(member) = linked.filter(allowed) else {
            drop(tx);
            // An unlinked sender is prompted only where linking would get the message forwarded.
            if unlinked && only.is_none() {
                let res = self.prompt(adapter, Some(inst), user).await;
                return Ok(("unlinked", res, Delivery::Handled));
            }
            return Ok(dropped());
        };
        let space = upsert_space(&mut tx, inst.id, &m.space.0, m.space.1).await?;
        let agent = match bound.as_ref().map(|b| b.agent.clone()) {
            Some(a) => Some(a),
            None => match &inst.agent {
                Some(a) => Some(a.clone()),
                None => personal_agent(&mut tx, &member).await?,
            },
        };
        let Some(agent) = agent else {
            return Ok(dropped());
        };
        // A paused or removed team bot (or a disabled operator) starts no turn, bound thread or not.
        if store::agent_disabled(&mut tx, &agent).await? {
            return Ok(dropped());
        }
        let (thread, conversation, opener) =
            bind_thread(&mut tx, inst.id, &space, &m.thread, &agent, &member).await?;
        // Two first messages can both find the thread unbound; under starter_only, the one whose
        // sender lost the bind is not its opener and is dropped (ORY-115).
        if bound.is_none()
            && opener.as_ref() != Some(&member)
            && settings::multiplayer(&mut tx, Some(&space)).await? == Multiplayer::StarterOnly
        {
            return Ok(dropped());
        }
        // Committed before forwarding, so the registry and proxy see the binding.
        tx.commit().await?;

        let Ok(forwarded) = adapter.rewrite_inbound(body) else {
            return Ok(dropped());
        };
        let a = Assertion {
            tenant: inst.tenant.clone(),
            principal: Some(PrincipalKind::Member),
            member: Some(member),
            agent,
            run: None,
            space: Some(space),
            conversation,
            thread: Some(thread),
            body: Some(BodyHash::of(&forwarded)),
            purpose: Some(Purpose::Forward),
            source: None,
            turn: None,
            expires_at: OffsetDateTime::now_utc().unix_timestamp() + TTL_SECS,
        };
        let sent = self
            .forward(adapter, headers, &sign(&a, &self.signing), forwarded)
            .await;
        Ok(match sent {
            Forwarded::Answered(res) => ("forwarded", res, Delivery::Handled),
            // eve has it but answered too slowly: kept, so the provider's retry is a duplicate.
            Forwarded::Unanswered => (
                "unanswered",
                StatusCode::OK.into_response(),
                Delivery::Handled,
            ),
            Forwarded::Refused => (
                "refused",
                StatusCode::SERVICE_UNAVAILABLE.into_response(),
                Delivery::Undelivered,
            ),
        })
    }

    /// POSTs to eve's channel route with the forward assertion; no provider header goes along.
    async fn forward(
        &self,
        adapter: &dyn Adapter,
        headers: &HeaderMap,
        token: &str,
        body: Vec<u8>,
    ) -> Forwarded {
        let span = tracing::info_span!(
            "channel.forward",
            channel.kind = adapter.kind().as_str(),
            eve.status = Empty
        );
        let Ok(url) = self.eve.join(adapter.eve_route()) else {
            return Forwarded::Refused;
        };
        let Ok(mut out) = adapter.forward_headers(&body) else {
            return Forwarded::Refused;
        };
        if let Some(ct) = headers.get(header::CONTENT_TYPE) {
            out.insert(header::CONTENT_TYPE, ct.clone());
        }
        let _enter = span.enter();
        crate::telemetry::inject(&mut out);
        drop(_enter);
        let sent = self
            .http
            .post(url)
            .headers(out)
            .bearer_auth(token)
            .timeout(FORWARD_TIMEOUT)
            .body(body)
            .send()
            .instrument(span.clone())
            .await;
        let res = match sent {
            Ok(res) => res,
            // Sent, but no answer in time: eve may well have it.
            Err(e) if e.is_timeout() && !e.is_connect() => {
                tracing::warn!(parent: &span, "eve did not answer a forward in time");
                return Forwarded::Unanswered;
            }
            Err(_) => {
                tracing::warn!(parent: &span, "eve did not take a forward");
                return Forwarded::Refused;
            }
        };
        let status = res.status();
        span.record("eve.status", status.as_u16());
        if !status.is_success() {
            return Forwarded::Refused;
        }
        let content_type = res.headers().get(header::CONTENT_TYPE).cloned();
        let Ok(bytes) = res.bytes().await else {
            return Forwarded::Unanswered;
        };
        let mut r = (
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::OK),
            bytes,
        )
            .into_response();
        if let Some(ct) = content_type {
            r.headers_mut().insert(header::CONTENT_TYPE, ct);
        }
        Forwarded::Answered(r)
    }

    /// At most one link prompt per sender per hour; the provider's answer, or a plain 200.
    async fn prompt(
        &self,
        adapter: &dyn Adapter,
        inst: Option<&Installation>,
        to: &ExternalUser,
    ) -> Response {
        let mut h = Sha256::new();
        h.update(inst.map(|i| i.id).unwrap_or_default().as_bytes());
        h.update(to.kind.as_str().as_bytes());
        h.update(to.id.as_str().as_bytes());
        let key: [u8; 32] = h.finalize().into();
        let now = Instant::now();
        {
            let mut p = self.prompted.lock().unwrap_or_else(PoisonError::into_inner);
            p.retain(|_, at| now.duration_since(*at) < PROMPT_EVERY);
            if p.contains_key(&key) {
                return StatusCode::OK.into_response();
            }
            p.insert(key, now);
        }
        match adapter.prompt_link(inst, to, &self.link_url).await {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!(error = %e, "link prompt failed");
                StatusCode::OK.into_response()
            }
        }
    }
}

/// What became of a claimed message.
enum Delivery {
    /// Dropped, prompted or forwarded: a retry of it is a duplicate.
    Handled,
    /// eve never took it: the claim is released.
    Undelivered,
}

fn dropped() -> (Outcome, Response, Delivery) {
    ("ignored", StatusCode::OK.into_response(), Delivery::Handled)
}

/// eve's side of a forward.
enum Forwarded {
    /// 2xx, with eve's answer for the provider.
    Answered(Response),
    /// Sent, but eve did not answer in time (or its answer was cut off).
    Unanswered,
    /// eve never took it: not sent, refused, or answered non-2xx.
    Refused,
}

struct Message {
    install: InstallKey,
    sender: Sender,
    space: (ExternalId, SpaceKind),
    thread: ThreadKey,
    event_id: Option<String>,
    opens: bool,
}

/// True when a provider account is linked to someone, in any tenant.
async fn routed(store: &Store, user: &ExternalUser) -> Result<bool, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let found: bool = sqlx::query_scalar(
        "select exists (select 1 from channel_identity_routes where kind = $1 and external_id = $2)",
    )
    .bind(user.kind.as_str())
    .bind(user.id.as_str())
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(found)
}

/// Claims a provider event, committed at once; false when it is already claimed (a duplicate).
// ponytail: a core that dies mid-forward leaves its claim, and the provider's retries are dropped.
async fn claim(
    store: &Store,
    tenant: &TenantId,
    installation: Uuid,
    event: &str,
) -> Result<bool, StoreError> {
    let mut tx = store.begin(tenant).await?;
    let claimed = sqlx::query(
        "insert into channel_inbound (tenant_id, installation, event_id) \
         values (current_setting('mandate.tenant'), $1, $2) on conflict do nothing",
    )
    .bind(installation)
    .bind(event)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        == 1;
    tx.commit().await?;
    Ok(claimed)
}

/// Gives a claim back, so the provider's retry of an event eve never took is delivered.
async fn unclaim(
    store: &Store,
    tenant: &TenantId,
    installation: Uuid,
    event: &str,
) -> Result<(), StoreError> {
    let mut tx = store.begin(tenant).await?;
    let released = sqlx::query(
        "delete from channel_inbound where tenant_id = current_setting('mandate.tenant', true) \
         and installation = $1 and event_id = $2",
    )
    .bind(installation)
    .bind(event)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    if released == 0 {
        // Past the release window (or already gone): the provider's retry will be a duplicate.
        tracing::error!("an inbound claim eve never took could not be released");
    }
    Ok(())
}

struct Bound {
    id: Uuid,
    agent: AgentId,
    space: SpaceId,
    /// Who opened the thread (`channel_threads.opener`), else who started its conversation once
    /// eve reported it; `None` when neither is known.
    starter: Option<MemberId>,
}

async fn bound_thread(
    tx: &mut Tx,
    installation: Uuid,
    key: &ThreadKey,
) -> Result<Option<Bound>, StoreError> {
    let row: Option<(Uuid, String, String, Option<String>)> = sqlx::query_as(
        "select t.id, t.agent, t.space, coalesce(t.opener, c.member) from channel_threads t \
         left join conversations c on c.tenant_id = t.tenant_id and c.id = t.conversation \
         where t.tenant_id = current_setting('mandate.tenant', true) \
           and t.installation = $1 and t.thread_key = $2",
    )
    .bind(installation)
    .bind(key.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    let Some((id, agent, space, starter)) = row else {
        return Ok(None);
    };
    Ok(Some(Bound {
        id,
        agent: AgentId::parse(&agent)?,
        space: SpaceId::parse(&space)?,
        starter: starter.map(|s| MemberId::parse(&s)).transpose()?,
    }))
}

/// Removes a thread's binding so its key binds anew. Its conversation keeps its history but is no
/// longer reached from the channel.
// ponytail: eve keeps one session per phone address, so the new owner's turns are refused (409)
// until the last owner's eve session ends (30 idle days); ending it here is an ORY-287 follow-up.
async fn detach_thread(tx: &mut Tx, id: Uuid) -> Result<(), StoreError> {
    sqlx::query(
        "delete from channel_threads where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// `sp-` and 32 random hex characters.
fn new_space_id() -> Result<SpaceId, StoreError> {
    Ok(SpaceId::parse(&format!("sp-{}", Uuid::new_v4().simple()))?)
}

/// The opaque SpaceId of a provider place, made on first sight.
async fn upsert_space(
    tx: &mut Tx,
    installation: Uuid,
    external: &ExternalId,
    kind: SpaceKind,
) -> Result<SpaceId, StoreError> {
    let kind = match kind {
        SpaceKind::Direct => "direct",
        SpaceKind::Shared => "shared",
    };
    sqlx::query(
        "insert into channel_spaces (tenant_id, id, installation, external_id, kind) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4) on conflict do nothing",
    )
    .bind(new_space_id()?.as_str())
    .bind(installation)
    .bind(external.as_str())
    .bind(kind)
    .execute(&mut **tx)
    .await?;
    let id: String = sqlx::query_scalar(
        "select id from channel_spaces where tenant_id = current_setting('mandate.tenant', true) \
         and installation = $1 and external_id = $2",
    )
    .bind(installation)
    .bind(external.as_str())
    .fetch_one(&mut **tx)
    .await?;
    Ok(SpaceId::parse(&id)?)
}

/// The thread's row (made with `agent` and its `opener` if new, its own kept otherwise), touched
/// now: its id, conversation and opener.
async fn bind_thread(
    tx: &mut Tx,
    installation: Uuid,
    space: &SpaceId,
    key: &ThreadKey,
    agent: &AgentId,
    opener: &MemberId,
) -> Result<(Uuid, Option<Uuid>, Option<MemberId>), StoreError> {
    let (id, conversation, opener): (Uuid, Option<Uuid>, Option<String>) = sqlx::query_as(
        "insert into channel_threads (tenant_id, id, installation, space, thread_key, agent, opener) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6) \
         on conflict (tenant_id, installation, thread_key) do update set last_inbound_at = now() \
         returning id, conversation, opener",
    )
    .bind(Uuid::new_v4())
    .bind(installation)
    .bind(space.as_str())
    .bind(key.as_str())
    .bind(agent.as_str())
    .bind(opener.as_str())
    .fetch_one(&mut **tx)
    .await?;
    let opener = opener.map(|o| MemberId::parse(&o)).transpose()?;
    Ok((id, conversation, opener))
}

/// The sender's personal operator, made if they have none; `None` if it is disabled.
async fn personal_agent(tx: &mut Tx, member: &MemberId) -> Result<Option<AgentId>, StoreError> {
    store::ensure_personal_agent(tx, member).await?;
    let id: Option<String> = sqlx::query_scalar(
        "select id from agents where tenant_id = current_setting('mandate.tenant', true) \
         and kind = 'personal' and owner_member = $1 and not disabled order by id limit 1",
    )
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(id.map(|a| AgentId::parse(&a)).transpose()?)
}

async fn slack(
    State(gw): State<Arc<Gateway>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    gw.inbound(ChannelKind::Slack, uri.path(), &headers, body)
        .await
}

/// The provider webhooks: outside the web API's CSRF and CORS layers, the provider's signature
/// is their only authentication.
pub fn public_routes(gw: Arc<Gateway>) -> Router {
    Router::new()
        .route("/v1/channels/slack/events", post(slack))
        .route("/v1/channels/slack/interactions", post(slack))
        .route("/v1/channels/twilio/messages", post(super::twilio::inbound))
        .layer(RequestBodyLimitLayer::new(MAX_BODY))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::SERVICE_UNAVAILABLE,
            TIMEOUT,
        ))
        .with_state(gw)
}
