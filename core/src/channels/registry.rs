//! The conversation registry (docs/channels.md 6.3): eve reports every session and turn on any
//! channel; the core checks the report against the thread or conversation its token names,
//! mirrors it as a conversation, and answers a started one with the speaker's turn token.
use super::{ChannelKind, ThreadKey, private_peer};
use crate::agent_state;
use crate::assertion::{
    Assertion, Principal, PrincipalKind, Purpose, RENEW_GRACE, TTL_SECS, sign, verify_with_grace,
};
use crate::eve::EveSessionId;
use crate::events::{self, Event};
use crate::ids::{AgentId, MemberId, SpaceId, TenantId};
use crate::store::{Store, StoreError, Tx};
use axum::Router;
use axum::extract::{Request, State};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use ed25519_dalek::{SigningKey, VerifyingKey};
use http::{StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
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
    /// `session.ended`'s outcome: `completed` or `failed`.
    #[serde(default)]
    pub outcome: Option<String>,
    /// A failed session's eve error code, such as `MODEL_CALL_FAILED`: metadata, never content.
    #[serde(default)]
    pub error_code: Option<String>,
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
    /// The scheduled run it was opened for, if any.
    schedule_run: Option<Uuid>,
    /// Bound to a channel thread, so its turns start only with that channel's forward tokens.
    threaded: bool,
}

async fn conversation(tx: &mut Tx, id: Uuid) -> Result<Option<Conv>, sqlx::Error> {
    type Row = (
        Uuid,
        String,
        bool,
        String,
        Option<String>,
        bool,
        Option<Uuid>,
        bool,
    );
    let row: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select id, eve_session, finished_at is not null, agent, space, \
               updated_at < now() - interval '{EVE_IDLE_END}', schedule_run, \
               thread is not null from conversations \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1 for update"
    )))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(
        |(id, eve_session, finished, agent, space, idle, schedule_run, threaded)| Conv {
            id,
            eve_session,
            finished,
            agent,
            space,
            idle,
            schedule_run,
            threaded,
        },
    ))
}

/// Finishes a conversation whose eve session ended; `conversation.finished.v1` in the same
/// transaction, once. With `mid_turn` a chat still `working` stays so: eve can end the
/// session before the relay read the turn's answer, and the relay idles it at the stream's end.
/// Returns whether it was left mid-turn, for the relay to read.
async fn finish(tx: &mut Tx, id: Uuid, mid_turn: bool) -> Result<bool, Refusal> {
    let first: Option<bool> = sqlx::query_scalar(
        "update conversations set finished_at = now(), updated_at = now(), \
         state = case when $2 and state = 'working' then state else 'idle' end \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and finished_at is null \
         returning state = 'working'",
    )
    .bind(id)
    .bind(mid_turn)
    .fetch_optional(&mut **tx)
    .await?;
    agent_state::settle_conversation(tx, id).await?;
    if first.is_some() {
        // Its helpers end with it, and a run held open for them with them (ORY-229).
        crate::pending::cancel_helpers(tx, Some(id), None).await?;
        crate::schedules::finish_run(tx, id).await?;
        events::publish(tx, Event::ConversationFinished { conversation: id }).await?;
    }
    Ok(first.unwrap_or(false))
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
        // An end mints nothing, rebinds nothing and kicks no relay, so a token long expired (eve's
        // idle end comes a month after its last turn) still ends its own session.
        let grace = match r.event {
            ReportEvent::SessionEnded => i64::MAX,
            _ => RENEW_GRACE,
        };
        let a = verify_with_grace(token, &self.verifying, now, grace)
            .map_err(|_| Refusal::Unauthorized)?;
        if !matches!(a.purpose(), Purpose::Forward | Purpose::Turn) {
            return Err(Refusal::Unauthorized);
        }
        // A turn token starts a turn only while live (a web turn token still re-mints its successor
        // while live). A forward token keeps its grace for a queued turn, but starts one turn only
        // (`spend_forward`, ORY-104).
        if a.purpose() == Purpose::Turn && r.event.started() && now >= a.expires_at {
            return Err(Refusal::Unauthorized);
        }
        let principal = a.principal().ok_or(Refusal::Unauthorized)?;
        let session = EveSessionId::parse(&r.session_id).map_err(|_| Refusal::Invalid)?;
        let turn = match (&r.turn_id, r.event) {
            (Some(t), _) => Some(EveSessionId::parse(t).map_err(|_| Refusal::Invalid)?),
            (None, ReportEvent::TurnStarted | ReportEvent::TurnSettled) => {
                return Err(Refusal::Invalid);
            }
            (None, _) => None,
        };
        let mut tx = self.store.begin(&a.tenant).await?;
        // A bot paused or removed since the token was minted (a queued forward token keeps its
        // grace) starts no turn; its turns still settle and its session ends.
        if r.event.started() && crate::store::agent_disabled(&mut tx, &a.agent).await? {
            return Err(Refusal::Forbidden);
        }
        // Who a new conversation belongs to: the speaker, or a live run's creator. A run that may
        // no longer act starts nothing, though its turns still settle and its session ends.
        let who = match &principal {
            Principal::Member(m) => {
                // A member removed since the token was minted (channels.md: gone counts as unlinked)
                // gets no new turn and no new token; an end still ends.
                if r.event.started() && !crate::store::is_member(&mut tx, m).await? {
                    return Err(Refusal::Forbidden);
                }
                Who {
                    owner: Some(m.clone()),
                    run: None,
                }
            }
            Principal::Agent { run } => {
                let at = OffsetDateTime::now_utc();
                let live = crate::schedules::live_run(&mut tx, &a.agent, *run, at).await?;
                if r.event.started() && live.is_err() {
                    return Err(Refusal::Forbidden);
                }
                Who {
                    owner: live.ok().map(|l| l.creator),
                    run: Some(*run),
                }
            }
        };
        // Another conversation already holds this session: never rebind it.
        let (conv, space) = match a.purpose() {
            Purpose::Forward => self.by_thread(&mut tx, &a, &who, r, &session).await?,
            _ => self.by_conversation(&mut tx, &a, &who, r, &session).await?,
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
        let mut mid_turn = false;
        match (r.event, &turn) {
            (ReportEvent::TurnStarted, Some(t)) => {
                if a.purpose() == Purpose::Forward {
                    spend_forward(&mut tx, token, a.expires_at, conv, t).await?;
                }
                turn_started(&mut tx, conv, t, principal.clone()).await?
            }
            (ReportEvent::TurnSettled, Some(t)) => turn_settled(&mut tx, conv, t).await?,
            (ReportEvent::SessionEnded, _) => {
                if r.outcome.as_deref() == Some("failed") {
                    // eve closes the turn `cancelled` with no word of its own: say it here.
                    let code = r.error_code.as_deref().filter(|c| {
                        c.len() <= 64 && c.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    });
                    tracing::warn!(error_code = code.unwrap_or("unknown"), "eve session failed");
                    crate::api::conversations::session_failed(&mut tx, conv).await?;
                }
                // A failed session has said why it stopped; reading on would add a second error.
                mid_turn = finish(&mut tx, conv, r.outcome.as_deref() != Some("failed")).await?;
            }
            _ => {}
        }
        tx.commit().await?;
        // The end is recorded here, not by the relay. Only a chat left mid-turn is read on, with a
        // `relay` token that reads its stream alone, so an old token never gets eve a turn token
        // (ORY-290).
        if r.event != ReportEvent::SessionEnded || mid_turn {
            (self.kick)(&a.tenant, conv);
        }
        if !r.event.started() {
            return Ok(json!({}));
        }
        let expires_at = now + TTL_SECS;
        let (kind, member, run) = match principal {
            Principal::Member(m) => (PrincipalKind::Member, Some(m), None),
            Principal::Agent { run } => (PrincipalKind::Agent, None, Some(run)),
        };
        let grant = Assertion {
            tenant: a.tenant.clone(),
            principal: Some(kind),
            member,
            run,
            agent: a.agent.clone(),
            space,
            conversation: Some(conv),
            thread: None,
            body: None,
            purpose: Some(Purpose::Turn),
            source: None,
            turn: None,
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
        who: &Who,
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
            && inst_kind == kind.as_str()
            // A run reports only on the thread the core opened for it (`bind_started`).
            && who.run.is_none_or(|run| is_run_thread(&key, run));
        if !matches {
            return Err(Refusal::Forbidden);
        }
        let space = Some(SpaceId::parse(&space).map_err(StoreError::from)?);
        let mut handoff_from = None;
        if let Some(id) = bound {
            let c = conversation(tx, id).await?.ok_or(Refusal::Forbidden)?;
            if who.run.is_some() && c.schedule_run != who.run {
                return Err(Refusal::Forbidden);
            }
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
                finish(tx, c.id, false).await?;
            }
            handoff_from = Some(c.id);
        }
        let owner = who.owner.as_ref().filter(|_| r.event.started());
        let Some(owner) = owner else {
            return Err(Refusal::Forbidden);
        };
        let id = Uuid::new_v4();
        sqlx::query(
            "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, \
               channel, thread, space, handoff_from, schedule_run) \
             values (current_setting('mandate.tenant'), $1, $2, $3, $4, '', 'working', $5, $6, $7, $8, $9)",
        )
        .bind(id)
        .bind(owner.as_str())
        .bind(a.agent.as_str())
        .bind(session.as_str())
        .bind(kind.as_str())
        .bind(thread)
        .bind(space.as_ref().map(SpaceId::as_str))
        .bind(handoff_from)
        .bind(who.run)
        .execute(&mut **tx)
        .await?;
        agent_state::settle(tx, &a.agent).await?;
        if let Some(run) = who.run {
            sqlx::query(
                "update schedule_runs set conversation = coalesce(conversation, $2) \
                 where tenant_id = current_setting('mandate.tenant', true) and id = $1",
            )
            .bind(run)
            .bind(id)
            .execute(&mut **tx)
            .await?;
        }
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
        who: &Who,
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
        // A thread's turns start only with a single-use forward token (ORY-104): eve reports them
        // so, and a held turn token would let it start new turns as that speaker at will.
        if r.event.started() && c.threaded {
            return Err(Refusal::Forbidden);
        }
        // A run's token names only the conversation opened for that run.
        if who.run.is_some() && c.schedule_run != who.run {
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

/// Spends a forward token on one turn (ORY-104); eve retrying that same turn is not a reuse.
/// The token's hash is its identity: a verified token is canonical (strict base64 and signature).
async fn spend_forward(
    tx: &mut Tx,
    token: &str,
    expires_at: i64,
    conv: Uuid,
    turn: &EveSessionId,
) -> Result<(), Refusal> {
    // A row past its token's grace can never match an accepted token; the 5-minute margin covers
    // clock skew with the database.
    // ponytail: rows are cleared only when the same tenant spends another forward token, so an idle
    // tenant keeps its expired rows (hashes and ids only); add a sweep if that ever matters.
    sqlx::query(
        "delete from forward_token_uses where tenant_id = current_setting('mandate.tenant', true) \
         and expires_at < now() - make_interval(secs => $1)",
    )
    .bind((RENEW_GRACE + 300) as f64)
    .execute(&mut **tx)
    .await?;
    let hash = Sha256::digest(token.as_bytes()).to_vec();
    let inserted = sqlx::query(
        "insert into forward_token_uses (tenant_id, token, conversation, turn_id, expires_at) \
         values (current_setting('mandate.tenant'), $1, $2, $3, to_timestamp($4)) \
         on conflict do nothing",
    )
    .bind(&hash)
    .bind(conv)
    .bind(turn.as_str())
    .bind(expires_at as f64)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    if inserted == 1 {
        return Ok(());
    }
    let same_turn: bool = sqlx::query_scalar(
        "select exists (select 1 from forward_token_uses \
         where tenant_id = current_setting('mandate.tenant', true) \
         and token = $1 and conversation = $2 and turn_id = $3)",
    )
    .bind(&hash)
    .bind(conv)
    .bind(turn.as_str())
    .fetch_one(&mut **tx)
    .await?;
    if same_turn {
        Ok(())
    } else {
        Err(Refusal::Forbidden)
    }
}

/// Records who a turn runs as; a member's first turn in a conversation is `conversation.joined.v1`.
async fn turn_started(
    tx: &mut Tx,
    conv: Uuid,
    turn: &EveSessionId,
    principal: Principal,
) -> Result<(), Refusal> {
    let member = match principal {
        Principal::Member(m) => m,
        Principal::Agent { .. } => {
            sqlx::query(
                "insert into conversation_turns (tenant_id, conversation, turn_id, principal_kind) \
                 values (current_setting('mandate.tenant'), $1, $2, 'agent') on conflict do nothing",
            )
            .bind(conv)
            .bind(turn.as_str())
            .execute(&mut **tx)
            .await?;
            return Ok(());
        }
    };
    let member = &member;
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

/// Settles a turn; a run's own turn settling ends the run (`schedule_runs.finished_at`), unless
/// it still has helpers working: their end wakes it, and that turn settling ends it.
async fn turn_settled(tx: &mut Tx, conv: Uuid, turn: &EveSessionId) -> Result<(), Refusal> {
    let kind: Option<String> = sqlx::query_scalar(
        "update conversation_turns set settled_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) \
         and conversation = $1 and turn_id = $2 and settled_at is null returning principal_kind",
    )
    .bind(conv)
    .bind(turn.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    if kind.as_deref() == Some("agent") {
        crate::schedules::finish_run(tx, conv).await?;
    }
    Ok(())
}

/// Who a report speaks for: a new conversation's owner (the speaker, or a live run's creator;
/// `None` for a run that may no longer act), and the run.
struct Who {
    owner: Option<MemberId>,
    run: Option<Uuid>,
}

/// Whether `key` is the thread `bind_started` opened for `run`.
fn is_run_thread(key: &str, run: Uuid) -> bool {
    let channel = key
        .strip_prefix("slack:")
        .and_then(|rest| rest.split_once(':'))
        .map(|(c, _)| c);
    channel.is_some_and(|c| key == crate::schedules::run_thread_key(c, run))
}

/// Binds a thread the core opens itself (a scheduled run's Slack post, tools.md 4.4) before eve
/// is called, so the registry and the proxy accept it: `last_inbound_at = now()` admits its posts
/// under the proxy's 24-hour rule. Returns the `channel_threads` row; a repeat returns the same.
pub async fn bind_started(
    tx: &mut Tx,
    installation: Uuid,
    space: &SpaceId,
    agent: &AgentId,
    key: &ThreadKey,
) -> Result<Uuid, StoreError> {
    Ok(sqlx::query_scalar(
        "insert into channel_threads (tenant_id, id, installation, space, thread_key, agent) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5) \
         on conflict (tenant_id, installation, thread_key) do update set last_inbound_at = now() \
         returning id",
    )
    .bind(Uuid::new_v4())
    .bind(installation)
    .bind(space.as_str())
    .bind(key.as_str())
    .bind(agent.as_str())
    .fetch_one(&mut **tx)
    .await?)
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
    fn a_run_reports_only_on_its_own_thread() {
        let run = Uuid::from_u128(3);
        let key = crate::schedules::run_thread_key("C9", run);
        assert!(is_run_thread(&key, run));
        assert!(!is_run_thread(&key, Uuid::from_u128(4)));
        assert!(!is_run_thread("slack:C9:1700000000.000100", run));
        assert!(!is_run_thread(&key.replace("slack:", "sms:"), run));
    }

    #[test]
    fn a_store_failure_tells_eve_nothing_about_the_database() {
        let e = Refusal::from(sqlx::Error::Protocol(
            "relation conversations is locked".into(),
        ));
        assert_eq!(e.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(!e.to_string().contains("conversations"), "{e}");
    }
}
