//! The conversation registry (docs/channels.md 6.3): eve reports every session and turn on any
//! channel; the core checks the report against the thread or conversation its token names,
//! mirrors it as a conversation, and answers a started one with the speaker's turn token.
use super::{ChannelKind, private_peer};
use crate::assertion::{
    Assertion, PrincipalKind, Purpose, RENEW_GRACE, TTL_SECS, sign, verify_with_grace,
};
use crate::eve::EveSessionId;
use crate::events::{self, Event};
use crate::ids::{MemberId, SpaceId, TenantId};
use crate::store::{Store, StoreError, Tx};
use axum::Router;
use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ed25519_dalek::{SigningKey, VerifyingKey};
use http::{StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use tracing::Instrument;
use tracing::field::Empty;
use uuid::Uuid;

const MAX_BODY: usize = 16 * 1024;
// eve ends a session after 30 idle days; a conversation quiet that long has lost its session.
// ponytail: fixed here; read it from eve if eve's idle end becomes configurable.
const EVE_IDLE_END: &str = "30 days";

/// Starts (or nudges) the relay of a conversation: `Conversations::kick` in the server.
pub type Kick = Arc<dyn Fn(&TenantId, Uuid) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum ReportEvent {
    #[serde(rename = "session.started")]
    SessionStarted,
    #[serde(rename = "turn.started")]
    TurnStarted,
    #[serde(rename = "turn.settled")]
    TurnSettled,
    #[serde(rename = "session.ended")]
    SessionEnded,
}

impl ReportEvent {
    fn started(self) -> bool {
        matches!(self, ReportEvent::SessionStarted | ReportEvent::TurnStarted)
    }

    fn as_str(self) -> &'static str {
        match self {
            ReportEvent::SessionStarted => "session.started",
            ReportEvent::TurnStarted => "turn.started",
            ReportEvent::TurnSettled => "turn.settled",
            ReportEvent::SessionEnded => "session.ended",
        }
    }
}

/// What eve's `hooks/registry.ts` sends.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Report {
    pub event: ReportEvent,
    pub session_id: String,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub continuation_token: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub predecessor: Option<String>,
}

/// Why a report was refused; the status is the contract's.
#[derive(Debug, thiserror::Error)]
pub enum Refusal {
    #[error("no valid token")]
    Unauthorized,
    #[error("the report does not match the token's binding")]
    Forbidden,
    #[error("the session belongs to another conversation")]
    Conflict,
    #[error("malformed report")]
    Invalid,
    // A fixed message: the database error is logged, never sent to eve.
    #[error("the report could not be recorded")]
    Store(#[from] StoreError),
}

impl From<sqlx::Error> for Refusal {
    fn from(e: sqlx::Error) -> Self {
        Refusal::Store(e.into())
    }
}

impl Refusal {
    fn status(&self) -> StatusCode {
        match self {
            Refusal::Unauthorized => StatusCode::UNAUTHORIZED,
            Refusal::Forbidden => StatusCode::FORBIDDEN,
            Refusal::Conflict => StatusCode::CONFLICT,
            Refusal::Invalid => StatusCode::UNPROCESSABLE_ENTITY,
            Refusal::Store(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

/// eve's channel kind as its hooks name it: `channel:<file stem>`, or `http` for its HTTP channel.
pub fn eve_channel(kind: &str) -> Option<ChannelKind> {
    match kind {
        "http" => Some(ChannelKind::Web),
        "channel:slack" => Some(ChannelKind::Slack),
        "channel:whatsapp" => Some(ChannelKind::Whatsapp),
        "channel:sms" => Some(ChannelKind::Sms),
        _ => None,
    }
}

pub struct Registry {
    store: Store,
    signing: SigningKey,
    verifying: VerifyingKey,
    kick: Kick,
}

/// A conversation as the registry needs it.
struct Conv {
    id: Uuid,
    eve_session: String,
    finished: bool,
    agent: String,
    space: Option<String>,
    /// Quiet past eve's idle end, so eve has ended its session.
    idle: bool,
}

async fn conversation(tx: &mut Tx, id: Uuid) -> Result<Option<Conv>, sqlx::Error> {
    let row: Option<(Uuid, String, bool, String, Option<String>, bool)> =
        sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "select id, eve_session, finished_at is not null, agent, space, \
               updated_at < now() - interval '{EVE_IDLE_END}' from conversations \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1 for update"
        )))
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(
        row.map(|(id, eve_session, finished, agent, space, idle)| Conv {
            id,
            eve_session,
            finished,
            agent,
            space,
            idle,
        }),
    )
}

/// Finishes a conversation whose eve session ended; `conversation.finished.v1` in the same
/// transaction, once.
async fn finish(tx: &mut Tx, id: Uuid) -> Result<(), Refusal> {
    let first: Option<Uuid> = sqlx::query_scalar(
        "update conversations set finished_at = now(), state = 'idle', updated_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and finished_at is null \
         returning id",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    if first.is_some() {
        events::publish(tx, Event::ConversationFinished { conversation: id }).await?;
    }
    Ok(())
}

/// A thread's conversation as eve reports it: the same session, a first session (bound now), or
/// a replacement for a stranded one. Anything else is another conversation's session. With
/// `bind` false (an end) only the same session matches.
async fn attach(
    tx: &mut Tx,
    c: &Conv,
    session: &EveSessionId,
    predecessor: Option<&str>,
    bind: bool,
) -> Result<bool, Refusal> {
    if c.eve_session == session.as_str() {
        return Ok(true);
    }
    if !bind {
        return Ok(false);
    }
    // ponytail: the core records a web or handoff session after eve creates it, and eve reports
    // it first, so an unset session is bound by its first report.
    if c.eve_session.is_empty() {
        sqlx::query(
            "update conversations set eve_session = $2, updated_at = now() \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(c.id)
        .bind(session.as_str())
        .execute(&mut **tx)
        .await?;
        return Ok(true);
    }
    if !c.finished && predecessor.is_some_and(|p| p == c.eve_session) {
        sqlx::query(
            "update conversations set eve_session = $2, eve_cursor = 0, updated_at = now() \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(c.id)
        .bind(session.as_str())
        .execute(&mut **tx)
        .await?;
        let event = Event::ConversationSessionReplaced { conversation: c.id };
        events::publish(tx, event).await?;
        return Ok(true);
    }
    Ok(false)
}

impl Registry {
    pub fn new(store: Store, signing: SigningKey, kick: Kick) -> Arc<Registry> {
        Arc::new(Registry {
            store,
            verifying: signing.verifying_key(),
            signing,
            kick,
        })
    }

    /// One report, checked and mirrored in one transaction; the answer eve gets.
    pub async fn report(&self, token: &str, r: &Report) -> Result<Value, Refusal> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        // An end mints nothing and rebinds nothing, so a token long expired (eve's idle end comes
        // a month after its last turn) still ends its own session.
        let grace = match r.event {
            ReportEvent::SessionEnded => i64::MAX,
            _ => RENEW_GRACE,
        };
        let a = verify_with_grace(token, &self.verifying, now, grace)
            .map_err(|_| Refusal::Unauthorized)?;
        if !matches!(a.purpose(), Purpose::Forward | Purpose::Turn) {
            return Err(Refusal::Unauthorized);
        }
        // A turn token mints another only while live, or the two could re-mint each other forever.
        if a.purpose() == Purpose::Turn && r.event.started() && now >= a.expires_at {
            return Err(Refusal::Unauthorized);
        }
        let session = EveSessionId::parse(&r.session_id).map_err(|_| Refusal::Invalid)?;
        let turn = match (&r.turn_id, r.event) {
            (Some(t), _) => Some(EveSessionId::parse(t).map_err(|_| Refusal::Invalid)?),
            (None, ReportEvent::TurnStarted | ReportEvent::TurnSettled) => {
                return Err(Refusal::Invalid);
            }
            (None, _) => None,
        };
        let mut tx = self.store.begin(&a.tenant).await?;
        // A member removed since the token was minted (channels.md: gone counts as unlinked) gets
        // no new turn and no new token; an end still ends.
        if r.event.started() && !crate::store::is_member(&mut tx, &a.member).await? {
            return Err(Refusal::Forbidden);
        }
        // Another conversation already holds this session: never rebind it.
        let (conv, space) = match a.purpose() {
            Purpose::Forward => self.by_thread(&mut tx, &a, r, &session).await?,
            _ => self.by_conversation(&mut tx, &a, r, &session).await?,
        };
        let holder: Option<Uuid> = sqlx::query_scalar(
            "select id from conversations where tenant_id = current_setting('mandate.tenant', true) \
             and eve_session = $1 and id <> $2 limit 1",
        )
        .bind(session.as_str())
        .bind(conv)
        .fetch_optional(&mut *tx)
        .await?;
        if holder.is_some() {
            return Err(Refusal::Conflict);
        }
        match (r.event, &turn) {
            (ReportEvent::TurnStarted, Some(t)) => {
                turn_started(&mut tx, conv, t, &a.member).await?
            }
            (ReportEvent::TurnSettled, Some(t)) => {
                sqlx::query(
                    "update conversation_turns set settled_at = now() \
                     where tenant_id = current_setting('mandate.tenant', true) \
                     and conversation = $1 and turn_id = $2 and settled_at is null",
                )
                .bind(conv)
                .bind(t.as_str())
                .execute(&mut *tx)
                .await?;
            }
            _ => {}
        }
        tx.commit().await?;
        (self.kick)(&a.tenant, conv);
        if !r.event.started() {
            return Ok(json!({}));
        }
        let expires_at = now + TTL_SECS;
        let grant = Assertion {
            tenant: a.tenant.clone(),
            principal: Some(PrincipalKind::Member),
            member: a.member.clone(),
            agent: a.agent.clone(),
            space,
            conversation: Some(conv),
            thread: None,
            body: None,
            purpose: Some(Purpose::Turn),
            expires_at,
        };
        Ok(json!({
            "conversation": conv,
            "assertion": sign(&grant, &self.signing),
            "expires_at": expires_at,
        }))
    }

    /// A forward token names its thread: the report must be for exactly that thread, in the
    /// token's tenant, with its agent and space, on a live installation of eve's channel kind.
    async fn by_thread(
        &self,
        tx: &mut Tx,
        a: &Assertion,
        r: &Report,
        session: &EveSessionId,
    ) -> Result<(Uuid, Option<SpaceId>), Refusal> {
        let thread = a.thread.ok_or(Refusal::Unauthorized)?;
        let kind = r
            .channel
            .as_deref()
            .and_then(eve_channel)
            .ok_or(Refusal::Forbidden)?;
        let row: Option<(String, String, String, Option<Uuid>, String, bool)> = sqlx::query_as(
            "select t.space, t.thread_key, t.agent, t.conversation, i.kind, i.disabled_at is null \
             from channel_threads t join channel_installations i \
               on i.tenant_id = t.tenant_id and i.id = t.installation \
             where t.tenant_id = current_setting('mandate.tenant', true) and t.id = $1 for update of t",
        )
        .bind(thread)
        .fetch_optional(&mut **tx)
        .await?;
        let Some((space, key, agent, bound, inst_kind, live)) = row else {
            return Err(Refusal::Forbidden);
        };
        let matches = live
            && agent == a.agent.as_str()
            && a.space.as_ref().map(SpaceId::as_str) == Some(space.as_str())
            && r.continuation_token.as_deref() == Some(key.as_str())
            && inst_kind == kind.as_str();
        if !matches {
            return Err(Refusal::Forbidden);
        }
        let space = Some(SpaceId::parse(&space).map_err(StoreError::from)?);
        let mut handoff_from = None;
        if let Some(id) = bound {
            let c = conversation(tx, id).await?.ok_or(Refusal::Forbidden)?;
            let bind = r.event != ReportEvent::SessionEnded;
            if attach(tx, &c, session, r.predecessor.as_deref(), bind).await? {
                return Ok((c.id, space));
            }
            // eve ended the thread's session (30 idle days): a new one is a new conversation. One
            // whose end never reached the core is ended once it has been quiet that long.
            if !c.finished {
                if !(r.event == ReportEvent::SessionStarted && c.idle) {
                    return Err(Refusal::Conflict);
                }
                finish(tx, c.id).await?;
            }
            handoff_from = Some(c.id);
        }
        if !r.event.started() {
            return Err(Refusal::Forbidden);
        }
        let id = Uuid::new_v4();
        sqlx::query(
            "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, \
               channel, thread, space, handoff_from) \
             values (current_setting('mandate.tenant'), $1, $2, $3, $4, '', 'working', $5, $6, $7, $8)",
        )
        .bind(id)
        .bind(a.member.as_str())
        .bind(a.agent.as_str())
        .bind(session.as_str())
        .bind(kind.as_str())
        .bind(thread)
        .bind(space.as_ref().map(SpaceId::as_str))
        .bind(handoff_from)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "update channel_threads set conversation = $2 \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(thread)
        .bind(id)
        .execute(&mut **tx)
        .await?;
        let event = Event::ConversationStarted {
            conversation: id,
            channel: Some(kind),
            handoff_from,
        };
        events::publish(tx, event).await?;
        Ok((id, space))
    }

    /// A turn token names its conversation (a web token from before conversations were named is
    /// found by its session): the report must be for that conversation's session.
    async fn by_conversation(
        &self,
        tx: &mut Tx,
        a: &Assertion,
        r: &Report,
        session: &EveSessionId,
    ) -> Result<(Uuid, Option<SpaceId>), Refusal> {
        let id = match a.conversation {
            Some(id) => Some(id),
            None => sqlx::query_scalar(
                "select id from conversations where tenant_id = current_setting('mandate.tenant', true) \
                 and eve_session = $1 and agent = $2 limit 1",
            )
            .bind(session.as_str())
            .bind(a.agent.as_str())
            .fetch_optional(&mut **tx)
            .await?,
        };
        let c = match id {
            Some(id) => conversation(tx, id).await?,
            None => None,
        };
        let Some(c) = c else {
            return Err(Refusal::Forbidden);
        };
        if c.agent != a.agent.as_str() || (r.event.started() && c.finished) {
            return Err(Refusal::Forbidden);
        }
        let bind = r.event != ReportEvent::SessionEnded;
        if !attach(tx, &c, session, r.predecessor.as_deref(), bind).await? {
            return Err(Refusal::Conflict);
        }
        // The conversation's own space, never one the token names.
        let space = c
            .space
            .as_deref()
            .map(SpaceId::parse)
            .transpose()
            .map_err(StoreError::from)?;
        Ok((c.id, space))
    }
}

/// Records who a turn runs as; a member's first turn in a conversation is `conversation.joined.v1`.
async fn turn_started(
    tx: &mut Tx,
    conv: Uuid,
    turn: &EveSessionId,
    member: &MemberId,
) -> Result<(), Refusal> {
    let joined: bool = sqlx::query_scalar(
        "select exists (select 1 from conversation_turns where tenant_id = current_setting('mandate.tenant', true) \
         and conversation = $1 and member = $2)",
    )
    .bind(conv)
    .bind(member.as_str())
    .fetch_one(&mut **tx)
    .await?;
    let inserted = sqlx::query(
        "insert into conversation_turns (tenant_id, conversation, turn_id, principal_kind, member) \
         values (current_setting('mandate.tenant'), $1, $2, 'member', $3) on conflict do nothing",
    )
    .bind(conv)
    .bind(turn.as_str())
    .bind(member.as_str())
    .execute(&mut **tx)
    .await?
    .rows_affected();
    if inserted == 1 && !joined {
        let event = Event::ConversationJoined {
            conversation: conv,
            member: member.clone(),
        };
        events::publish(tx, event).await?;
    }
    Ok(())
}

async fn report(State(reg): State<Arc<Registry>>, req: Request) -> Response {
    let span = tracing::info_span!("registry.report", event = Empty, outcome = Empty);
    let res = async {
        if !private_peer(req.extensions()) {
            return Err(Refusal::Forbidden);
        }
        let token = req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(str::to_owned)
            .ok_or(Refusal::Unauthorized)?;
        let body = axum::body::to_bytes(req.into_body(), MAX_BODY)
            .await
            .map_err(|_| Refusal::Invalid)?;
        let r: Report = serde_json::from_slice(&body).map_err(|_| Refusal::Invalid)?;
        tracing::Span::current().record("event", r.event.as_str());
        reg.report(&token, &r).await
    }
    .instrument(span.clone())
    .await;
    match res {
        Ok(v) => {
            span.record("outcome", "ok");
            axum::Json(v).into_response()
        }
        Err(e) => {
            span.record("outcome", e.status().as_u16());
            if let Refusal::Store(err) = &e {
                tracing::error!(parent: &span, error = %err, "registry report failed");
            }
            let code = e.status();
            (
                code,
                axum::Json(json!({ "error": { "code": code.as_u16(), "message": e.to_string() } })),
            )
                .into_response()
        }
    }
}

/// `POST /private/v1/sessions/report`.
pub fn private_routes(reg: Arc<Registry>) -> Router {
    Router::new()
        .route("/private/v1/sessions/report", post(report))
        .with_state(reg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_store_failure_tells_eve_nothing_about_the_database() {
        let e = Refusal::from(sqlx::Error::Protocol(
            "relation conversations is locked".into(),
        ));
        assert_eq!(e.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!e.to_string().contains("conversations"), "{e}");
    }
}
