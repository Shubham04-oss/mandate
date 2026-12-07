//! A member's own AI app as the brain of their web turn (ORY-304). The Mac app drives Claude Code,
//! Codex or agy on the member's own plan: the core opens the turn, hands the Mac app a turn token
//! bound to it, and stores the reply the Mac app reports, guarded, as it stores eve's. The core
//! still decides every tool call: the local app reaches tools only through `/mcp`, and a local
//! token works there only while its turn is open. If the local app cannot answer, the core hands
//! the same message to eve (the gateway) and says why in the chat.
use super::{
    Conversations, GiveUp, HELPER, SENDS_PER_MINUTE, STARTS_PER_MINUTE, THREAD, WAITING,
    conversation_id, conversation_json, guard_audit, load, lock, message, mine, personal_agent,
    push, set_state, state_in, usable, withheld,
};
use crate::api::session::Session;
use crate::api::{ApiError, ApiState, Input, ratelimit};
use crate::assertion::{
    Assertion, ModelSource, Purpose, RENEW_GRACE, TTL_SECS, sign, verify_with_grace,
};
use crate::events::{self, TurnOutcome};
use crate::guard::{NOTICE, screen};
use crate::ids::{AgentId, MemberId, TeamId};
use crate::policy::{ModelInput, Policy, RunKind};
use crate::store::{self, StoreError, Tx};
use crate::teams;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Extension, Json, Router};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use http::{HeaderMap, StatusCode};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;
use tower_http::limit::RequestBodyLimitLayer;
use uuid::Uuid;

/// A local turn's id in `conversation_turns.turn_id`; eve's turn ids never start with this.
const TURN_PREFIX: &str = "local:";
const MAX_REPLY_BYTES: usize = 64 * 1024;
const MAX_REPORT_BYTES: usize = 128 * 1024;
const MAX_MODEL_CHARS: usize = 100;
/// A local turn the Mac app has not renewed for this long is abandoned: a token lives `TTL_SECS`,
/// and the app renews it before then.
const STALE_SECS: i64 = TTL_SECS + 60;
/// The earlier messages a local turn starts with, and those eve is told the local app handled.
const HISTORY: i64 = 20;
const HISTORY_CHARS: usize = 2000;
/// The header that proves a start comes from the Mac app's main process (see `proof`).
pub const PROOF_HEADER: &str = "x-mandate-local-proof";

const LOCAL_OFF: ApiError = ApiError::new(
    StatusCode::FORBIDDEN,
    "local_source_off",
    "Your own AI app can't answer this chat.",
);
pub(super) const BUSY: ApiError = ApiError::conflict("The agent is still answering.");
const NO_TURN: ApiError = ApiError::new(
    StatusCode::FORBIDDEN,
    "forbidden",
    "No open turn in a live conversation.",
);
const UNAUTHORIZED: ApiError =
    ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized", "Not authorized.");

/// What only a holder of the session cookie's value can send: the page never can, as the cookie
/// is `HttpOnly`, while the Mac app's main process reads it from its own cookie store. So a script
/// in the page (an XSS) can start nothing that hands it a turn token.
pub fn proof(cookie: &str) -> String {
    B64.encode(Sha256::digest(
        format!("mandate-local-start:{cookie}").as_bytes(),
    ))
}

fn proven(headers: &HeaderMap) -> bool {
    let (Some(cookie), Some(sent)) = (
        crate::api::session::cookie(headers),
        headers.get(PROOF_HEADER).and_then(|h| h.to_str().ok()),
    ) else {
        return false;
    };
    proof(cookie).as_bytes().ct_eq(sent.as_bytes()).into()
}

/// The open local turn a token names.
pub(crate) struct OpenTurn {
    turn_id: String,
    /// The member's opening message, handed to eve on a fallback.
    message_seq: Option<i64>,
    started_at: OffsetDateTime,
}

/// The open turn `who` (a local token) is for: the token's own turn, started by its member in its
/// conversation from its source, under `RENEW_GRACE` old and renewed within `STALE_SECS`, in a
/// live conversation of its agent. `turn`, if given, must be the token's. Anything else is `None`,
/// so a leaked token works for its one turn at most.
pub(crate) async fn open_turn(
    tx: &mut Tx,
    who: &Assertion,
    turn: Option<Uuid>,
) -> Result<Option<OpenTurn>, StoreError> {
    let (Some(conversation), Some(member), Some(own)) = (who.conversation, who.speaker(), who.turn)
    else {
        return Ok(None);
    };
    if !who.source().is_local() || turn.is_some_and(|t| t != own) {
        return Ok(None);
    }
    let row: Option<(String, Option<i64>, OffsetDateTime)> = sqlx::query_as(
        "select t.turn_id, t.message_seq, t.started_at from conversation_turns t \
         join conversations c on c.tenant_id = t.tenant_id and c.id = t.conversation \
         where t.tenant_id = current_setting('mandate.tenant', true) and t.conversation = $1 \
         and t.principal_kind = 'member' and t.member = $2 and t.source = $3 \
         and t.settled_at is null and t.started_at > now() - make_interval(secs => $4) \
         and t.seen_at > now() - make_interval(secs => $7) \
         and c.agent = $5 and c.finished_at is null and t.turn_id = $6",
    )
    .bind(conversation)
    .bind(member.as_str())
    .bind(who.source().as_str())
    .bind(RENEW_GRACE as f64)
    .bind(who.agent.as_str())
    .bind(format!("{TURN_PREFIX}{own}"))
    .bind(STALE_SECS as f64)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(turn_id, message_seq, started_at)| OpenTurn {
        turn_id,
        message_seq,
        started_at,
    }))
}

/// Whether a local token may still act now: its turn is open and its member still in the org.
pub(crate) async fn live(tx: &mut Tx, who: &Assertion) -> Result<bool, StoreError> {
    let Some(member) = who.speaker() else {
        return Ok(false);
    };
    Ok(open_turn(tx, who, None).await?.is_some() && store::is_member(tx, member).await?)
}

/// What kind of turn a conversation takes: only a person's own chat is `Interactive`.
async fn run_kind(tx: &mut Tx, id: Uuid) -> Result<RunKind, StoreError> {
    let (run, brokered, helper, thread): (Option<Uuid>, bool, bool, bool) = sqlx::query_as(
        "select c.schedule_run, c.origin_request is not null, \
           exists (select 1 from helpers h where h.tenant_id = c.tenant_id and h.id = c.schedule_run), \
           exists (select 1 from agent_threads a where a.tenant_id = c.tenant_id and a.id = c.schedule_run) \
         from conversations c where c.tenant_id = current_setting('mandate.tenant', true) and c.id = $1",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(match (run, brokered, helper, thread) {
        (_, _, true, _) => RunKind::Helper,
        (_, _, _, true) => RunKind::Brokered,
        (Some(_), ..) => RunKind::Scheduled,
        (None, true, ..) => RunKind::Brokered,
        (None, false, ..) => RunKind::Interactive,
    })
}

/// The policy's answer (`Action::"use_model"`), with the agent's team switch read now.
async fn may_use(
    tx: &mut Tx,
    policy: &Policy,
    member: &MemberId,
    agent: &AgentId,
    source: ModelSource,
    run_kind: RunKind,
) -> Result<bool, StoreError> {
    let team: Option<Option<String>> = sqlx::query_scalar(
        "select owner_team from agents where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1",
    )
    .bind(agent.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    let team_allows = match team.flatten() {
        Some(t) => teams::local_ai_apps(tx, &TeamId::parse(&t)?).await?,
        None => true,
    };
    Ok(policy.may_use_model(&ModelInput {
        member: member.clone(),
        agent: agent.clone(),
        source,
        run_kind,
        started_turn: true,
        team_allows,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StartBody {
    message: String,
    /// `local_claude`, `local_codex` or `local_agy`.
    source: String,
    /// An existing chat of the caller's; without it, a new one.
    #[serde(default)]
    conversation: Option<String>,
    /// A new chat's agent, as for `POST /v1/conversations`.
    #[serde(default)]
    agent: Option<String>,
}

/// `POST /v1/conversations/local`: opens one turn of the caller's chat (a new one, or one of
/// theirs) for their own AI app: logs their message, records the turn and returns a turn token
/// bound to it with the memory recalled for it. 201 with
/// `{ conversation, turn, assertion, expires_at, memory }`.
#[tracing::instrument(name = "conversation.local_start", skip_all, fields(source, outcome))]
pub(super) async fn start(
    State(api): State<Arc<ApiState>>,
    Extension(s): Extension<Arc<Conversations>>,
    session: Session,
    headers: HeaderMap,
    Input(body): Input<StartBody>,
) -> Result<Response, ApiError> {
    let out = if proven(&headers) {
        started(&api, &s, &session, body).await
    } else {
        Err(ApiError::forbidden())
    };
    let outcome = match &out {
        Ok(_) => "started",
        Err(e) => e.code(),
    };
    tracing::Span::current().record("outcome", outcome);
    out.map(|v| (StatusCode::CREATED, Json(v)).into_response())
}

async fn started(
    api: &ApiState,
    s: &Arc<Conversations>,
    session: &Session,
    body: StartBody,
) -> Result<Value, ApiError> {
    let text = message(&body.message)?;
    let source = ModelSource::parse(&body.source)
        .filter(|s| s.is_local())
        .ok_or(ApiError::invalid_input())?;
    tracing::Span::current().record("source", source.as_str());
    let existing = match &body.conversation {
        Some(_) if body.agent.is_some() => return Err(ApiError::invalid_input()),
        Some(raw) => Some(mine(&api.store, session, conversation_id(raw)?, true).await?),
        None => None,
    };
    let (key, limit) = match existing {
        Some(_) => ("conversation-send", SENDS_PER_MINUTE),
        None => ("conversation-start", STARTS_PER_MINUTE),
    };
    let key = format!("{key}:{}:{}", session.tenant, session.member);
    if let Some(secs) = ratelimit::hit(&api.store, &key, limit, OffsetDateTime::now_utc()).await? {
        return Err(ApiError::rate_limited(secs));
    }
    let policy = &s.app.policy;
    let mut tx = api.store.begin(&session.tenant).await?;
    let (id, agent, space) = match existing {
        Some(c) => {
            lock(&mut tx, c.id).await?;
            if busy(&mut tx, c.id).await? {
                return Err(BUSY);
            }
            match state_in(&mut tx, c.id).await?.as_deref() {
                Some("waiting") => return Err(WAITING),
                // eve is answering: one brain per turn.
                Some("working") => return Err(BUSY),
                _ => {}
            }
            usable(&mut tx, &session.member, &c.agent).await?;
            let kind = run_kind(&mut tx, c.id).await?;
            if !may_use(&mut tx, policy, &session.member, &c.agent, source, kind).await? {
                return Err(match kind {
                    RunKind::Helper => HELPER,
                    RunKind::Brokered if c.run.is_some() => THREAD,
                    _ => LOCAL_OFF,
                });
            }
            (c.id, c.agent, c.space)
        }
        None => {
            let agent = match &body.agent {
                None => personal_agent(&mut tx, &session.member).await?,
                Some(raw) => {
                    let agent = AgentId::parse(raw).map_err(|_| super::NOT_YOUR_AGENT)?;
                    usable(&mut tx, &session.member, &agent).await?;
                    agent
                }
            };
            let kind = RunKind::Interactive;
            if !may_use(&mut tx, policy, &session.member, &agent, source, kind).await? {
                return Err(LOCAL_OFF);
            }
            let id = Uuid::new_v4();
            let title: String = text.chars().take(80).collect();
            sqlx::query(
                "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, title_pending) \
                 values (current_setting('mandate.tenant'), $1, $2, $3, '', $4, 'working', true)",
            )
            .bind(id)
            .bind(session.member.as_str())
            .bind(agent.as_str())
            .bind(&title)
            .execute(&mut *tx)
            .await
            .map_err(StoreError::from)?;
            let event = events::Event::ConversationStarted {
                conversation: id,
                channel: None,
                handoff_from: None,
            };
            events::publish(&mut tx, event).await?;
            (id, agent, None)
        }
    };
    let seq = push(
        &mut tx,
        id,
        "message",
        json!({ "role": "user", "text": text, "member": session.member.as_str() }),
    )
    .await
    .map_err(StoreError::from)?;
    set_state(&mut tx, id, "working").await?;
    let turn = Uuid::new_v4();
    turn_started(&mut tx, id, turn, &session.member, source, seq).await?;
    let history = history(&mut tx, id, seq).await?;
    tx.commit().await.map_err(StoreError::from)?;
    let fresh = body.conversation.is_none();
    if fresh {
        // An eve session too, so a fallback or a later turn on the gateway has one to go to.
        open_session(s, session, &agent, id).await?;
    }
    let who = Assertion {
        source: Some(source),
        turn: Some(turn),
        ..s.who(
            &session.tenant,
            &session.member,
            &agent,
            (id, space.as_ref()),
            Purpose::Turn,
        )
    };
    let memory = s
        .turn_context(
            &session.tenant,
            &session.member,
            &agent,
            (id, space.as_ref()),
            text,
        )
        .await
        .and_then(|c| c.get(crate::tools::learn::CONTEXT_KEY).cloned());
    let mut tx = api.store.begin(&session.tenant).await?;
    let conversation = conversation_json(&mut tx, id, &session.member).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(json!({
        "conversation": conversation,
        "turn": turn.to_string(),
        "assertion": sign(&who, &s.app.assertion_signing_key),
        "expires_at": who.expires_at,
        "memory": memory.unwrap_or(Value::Null),
        "history": history,
    }))
}

/// The chat's last `HISTORY` messages before `before`, oldest first, for a local app that starts
/// each turn knowing nothing: `[{ role, text }]`, each text cut to `HISTORY_CHARS`.
async fn history(tx: &mut Tx, id: Uuid, before: i64) -> Result<Vec<Value>, StoreError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "select data->>'role', data->>'text' from conversation_events \
         where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 \
         and kind = 'message' and seq < $2 and data->>'role' in ('user', 'assistant') \
         and data->>'text' is not null order by seq desc limit $3",
    )
    .bind(id)
    .bind(before)
    .bind(HISTORY)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .rev()
        .map(|(r, t)| message_json(&r, &t))
        .collect())
}

fn message_json(role: &str, text: &str) -> Value {
    json!({ "role": role, "text": text.chars().take(HISTORY_CHARS).collect::<String>() })
}

/// The exchanges local apps answered in this chat, which eve's own session never saw, for eve's
/// next turn here: the last `HISTORY` of them, oldest first, or `None`.
pub(crate) async fn local_exchanges(tx: &mut Tx, id: Uuid) -> Result<Option<Value>, StoreError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "select e.data->>'role', e.data->>'text' from conversation_events e \
         where e.tenant_id = current_setting('mandate.tenant', true) and e.conversation = $1 \
         and e.kind = 'message' and e.data->>'text' is not null and ( \
           (e.data->>'role' = 'assistant' and e.data->>'source' like 'local\\_%') \
           or (e.data->>'role' = 'user' and exists (select 1 from conversation_turns t \
             where t.tenant_id = e.tenant_id and t.conversation = e.conversation \
             and t.source <> 'gateway' and t.message_seq = e.seq \
             and t.settled_at is not null and not t.fell_back))) \
         order by e.seq desc limit $2",
    )
    .bind(id)
    .bind(HISTORY)
    .fetch_all(&mut **tx)
    .await?;
    if rows.is_empty() {
        return Ok(None);
    }
    let out: Vec<Value> = rows
        .into_iter()
        .rev()
        .map(|(r, t)| message_json(&r, &t))
        .collect();
    Ok(Some(Value::Array(out)))
}

/// The key eve reads the local exchanges under (`agents/agent/channels/eve.ts`).
pub const LOCAL_TURNS_KEY: &str = "mandate_local_turns";

/// eve's turn context with the chat's local exchanges added, if it has any. Best effort, like the
/// rest of the context: the message is already committed, so a failed read must not strand it.
pub(crate) async fn with_local_exchanges(
    store: &store::Store,
    tenant: &crate::ids::TenantId,
    id: Uuid,
    context: Option<Value>,
) -> Option<Value> {
    let read = async {
        let mut tx = store.begin(tenant).await?;
        let exchanges = local_exchanges(&mut tx, id).await?;
        tx.commit().await?;
        Ok::<_, StoreError>(exchanges)
    };
    let exchanges = match read.await {
        Ok(Some(e)) => e,
        Ok(None) => return context,
        Err(e) => {
            tracing::warn!(error = %e, conversation = %id, "local exchanges unavailable; eve runs without them");
            return context;
        }
    };
    let mut out = match context {
        Some(Value::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    out.insert(LOCAL_TURNS_KEY.to_owned(), exchanges);
    Some(Value::Object(out))
}

/// Whether a live local turn holds this chat. A turn the Mac app stopped renewing is settled here
/// first, so an abandoned turn never blocks the chat's next start, message or Stop.
// ponytail: settling is lazy; until that next call an abandoned chat still shows "working" (its
// token is dead after `TTL_SECS` either way). A sweep would clear it sooner.
pub(crate) async fn busy(tx: &mut Tx, id: Uuid) -> Result<bool, StoreError> {
    let stale: Vec<String> = sqlx::query_scalar(
        "select turn_id from conversation_turns where tenant_id = current_setting('mandate.tenant', true) \
         and conversation = $1 and source <> 'gateway' and settled_at is null \
         and (seen_at <= now() - make_interval(secs => $2) \
           or started_at <= now() - make_interval(secs => $3))",
    )
    .bind(id)
    .bind(STALE_SECS as f64)
    .bind(RENEW_GRACE as f64)
    .fetch_all(&mut **tx)
    .await?;
    if !stale.is_empty() {
        settle_open(tx, id, Some("The agent's AI app stopped answering.")).await?;
    }
    let open: bool = sqlx::query_scalar(
        "select exists (select 1 from conversation_turns \
         where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 \
         and source <> 'gateway' and settled_at is null)",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(open)
}

/// Settles every open local turn of a chat without a reply (Stop, or an abandoned turn): its
/// token dies at once, the chat says `why` if anything and goes idle, and each turn is `failed`.
/// True if any.
pub(crate) async fn settle_open(
    tx: &mut Tx,
    id: Uuid,
    why: Option<&str>,
) -> Result<bool, StoreError> {
    let settled: Vec<(String, Option<String>)> = sqlx::query_as(
        "update conversation_turns set settled_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 \
         and source <> 'gateway' and settled_at is null returning source, member",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;
    if settled.is_empty() {
        return Ok(false);
    }
    if let Some(why) = why {
        push(
            tx,
            id,
            "error",
            json!({ "code": "internal", "message": why }),
        )
        .await?;
    }
    push(tx, id, "done", json!({})).await?;
    set_state(tx, id, "idle").await?;
    for (source, member) in settled {
        let event = events::Event::ConversationTurnCompleted {
            conversation: id,
            member: member.as_deref().and_then(|m| MemberId::parse(m).ok()),
            source: ModelSource::parse(&source).unwrap_or_default(),
            outcome: TurnOutcome::Failed,
        };
        events::publish(tx, event).await?;
    }
    Ok(true)
}

/// Records the local turn; a member's first turn in the conversation is `conversation.joined.v1`,
/// as for eve's turns (`channels::registry`).
async fn turn_started(
    tx: &mut Tx,
    id: Uuid,
    turn: Uuid,
    member: &MemberId,
    source: ModelSource,
    seq: i64,
) -> Result<(), StoreError> {
    let joined: bool = sqlx::query_scalar(
        "select exists (select 1 from conversation_turns where tenant_id = current_setting('mandate.tenant', true) \
         and conversation = $1 and member = $2)",
    )
    .bind(id)
    .bind(member.as_str())
    .fetch_one(&mut **tx)
    .await?;
    sqlx::query(
        "insert into conversation_turns (tenant_id, conversation, turn_id, principal_kind, member, source, message_seq) \
         values (current_setting('mandate.tenant'), $1, $2, 'member', $3, $4, $5)",
    )
    .bind(id)
    .bind(format!("{TURN_PREFIX}{turn}"))
    .bind(member.as_str())
    .bind(source.as_str())
    .bind(seq)
    .execute(&mut **tx)
    .await?;
    if !joined {
        let event = events::Event::ConversationJoined {
            conversation: id,
            member: member.clone(),
        };
        events::publish(tx, event).await?;
    }
    Ok(())
}

/// eve's session for a new chat whose first turn is local. On failure the chat failed to start,
/// as when `launch` fails, and its turn closes with it.
async fn open_session(
    s: &Arc<Conversations>,
    session: &Session,
    agent: &AgentId,
    id: Uuid,
) -> Result<(), ApiError> {
    let token = s.member_token(session, agent, id);
    let eve = match s.eve.create(&token, &id.to_string()).await {
        Ok(eve) => eve,
        Err(e) => {
            tracing::warn!(error = %e, "eve create failed for a local chat");
            s.give_up(&session.tenant, id, GiveUp::NeverStarted).await?;
            return Err(super::NOT_STARTED);
        }
    };
    let mut tx = s.app.store.begin(&session.tenant).await?;
    sqlx::query(
        "update conversations set eve_session = $2 \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .bind(eve.as_str())
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(())
}

/// A local turn token from the `Authorization` header, accepted up to `RENEW_GRACE` past expiry
/// as renewal is; its turn is checked by the caller.
fn bearer(s: &Conversations, headers: &HeaderMap) -> Result<Assertion, ApiError> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    headers
        .get(http::header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
        .and_then(|t| verify_with_grace(t, &s.app.assertion_key, now, RENEW_GRACE).ok())
        .filter(|a| a.purpose() == Purpose::Turn && a.source().is_local() && a.speaker().is_some())
        .ok_or(UNAUTHORIZED)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenewBody {
    turn: Uuid,
}

/// `POST /v1/assertions/local/renew`: a fresh local token while its turn is open, its member
/// still in the org and still allowed this agent and source (a team admin's switch stops it).
#[tracing::instrument(name = "assertion.local_renew", skip_all, fields(outcome))]
async fn renew(
    State(s): State<Arc<Conversations>>,
    headers: HeaderMap,
    Input(body): Input<RenewBody>,
) -> Response {
    let out = renewed(&s, &headers, body).await;
    let outcome = match &out {
        Ok(_) => "renewed",
        Err(e) => e.code(),
    };
    tracing::Span::current().record("outcome", outcome);
    match out {
        Ok(v) => Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn renewed(
    s: &Conversations,
    headers: &HeaderMap,
    body: RenewBody,
) -> Result<Value, ApiError> {
    let who = bearer(s, headers)?;
    let member = who.speaker().cloned().ok_or(UNAUTHORIZED)?;
    let conversation = who.conversation.ok_or(NO_TURN)?;
    let mut tx = s.app.store.begin(&who.tenant).await?;
    if open_turn(&mut tx, &who, Some(body.turn)).await?.is_none()
        || !store::is_member(&mut tx, &member).await?
        || !store::may_use_agent(&mut tx, &member, &who.agent).await?
    {
        return Err(NO_TURN);
    }
    let kind = run_kind(&mut tx, conversation).await?;
    if !may_use(
        &mut tx,
        &s.app.policy,
        &member,
        &who.agent,
        who.source(),
        kind,
    )
    .await?
    {
        return Err(LOCAL_OFF);
    }
    sqlx::query(
        "update conversation_turns set seen_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 and turn_id = $2",
    )
    .bind(conversation)
    .bind(format!("{TURN_PREFIX}{}", body.turn))
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let fresh = Assertion {
        expires_at: OffsetDateTime::now_utc().unix_timestamp() + TTL_SECS,
        ..who
    };
    Ok(json!({
        "assertion": sign(&fresh, &s.app.assertion_signing_key),
        "expires_at": fresh.expires_at,
    }))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum ReportOutcome {
    Replied,
    Failed,
    FellBack,
}

/// Why the Mac app gave a turn back to the gateway; the chat says so in the core's words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum FallbackReason {
    NotInstalled,
    SignedOut,
    NoFirstToken,
    Limit,
    Crashed,
}

impl FallbackReason {
    fn as_str(self) -> &'static str {
        match self {
            FallbackReason::NotInstalled => "not_installed",
            FallbackReason::SignedOut => "signed_out",
            FallbackReason::NoFirstToken => "no_first_token",
            FallbackReason::Limit => "limit",
            FallbackReason::Crashed => "crashed",
        }
    }
}

/// The one line the chat shows when a turn fell back.
fn fallback_notice(source: ModelSource, reason: FallbackReason) -> String {
    let app = match source {
        ModelSource::LocalClaude => "Claude Code",
        ModelSource::LocalCodex => "Codex",
        ModelSource::LocalAgy => "Antigravity",
        ModelSource::Gateway => "Your AI app",
    };
    let plan = match source {
        ModelSource::LocalClaude => "Claude",
        ModelSource::LocalCodex => "ChatGPT",
        ModelSource::LocalAgy => "Antigravity",
        ModelSource::Gateway => "AI app",
    };
    let why = match reason {
        FallbackReason::NotInstalled => format!("{app} isn't installed on this Mac"),
        FallbackReason::SignedOut => format!("You're signed out of {app}"),
        FallbackReason::NoFirstToken => format!("{app} didn't answer in time"),
        FallbackReason::Limit => format!("Your {plan} limit is used up"),
        FallbackReason::Crashed => format!("{app} stopped before answering"),
    };
    format!("{why}, so Mandate's model answered.")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReportBody {
    turn: Uuid,
    outcome: ReportOutcome,
    /// The agent's reply; required when `replied`.
    #[serde(default)]
    reply: Option<String>,
    /// Required when `fell_back`.
    #[serde(default)]
    reason: Option<FallbackReason>,
    /// For telemetry only.
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    input_tokens: Option<u64>,
    #[serde(default)]
    output_tokens: Option<u64>,
}

/// A model id fit for a log line: short, and only the characters model ids use.
fn model_id(raw: Option<&str>) -> Option<&str> {
    raw.filter(|m| {
        !m.is_empty()
            && m.chars().count() <= MAX_MODEL_CHARS
            && m.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '/' | '[' | ']')
            })
    })
}

/// `POST /v1/conversations/{id}/turns/local`: the Mac app reports how its local turn ended. The
/// core shows the turn's tool calls from its own audit (never the report's word for them), the
/// reply through the output guard, and settles the turn; on `fell_back` it hands the turn's
/// message to eve. 202.
#[tracing::instrument(
    name = "conversation.local_turn",
    skip_all,
    fields(source, outcome, model, input_tokens, output_tokens, tools)
)]
async fn report(
    State(s): State<Arc<Conversations>>,
    headers: HeaderMap,
    Path(raw): Path<String>,
    Input(body): Input<ReportBody>,
) -> Response {
    match reported(&s, &headers, &raw, body).await {
        Ok(()) => StatusCode::ACCEPTED.into_response(),
        Err(e) => e.into_response(),
    }
}

async fn reported(
    s: &Arc<Conversations>,
    headers: &HeaderMap,
    raw: &str,
    body: ReportBody,
) -> Result<(), ApiError> {
    let who = bearer(s, headers)?;
    let speaker = who.speaker().cloned().ok_or(UNAUTHORIZED)?;
    let id = conversation_id(raw)?;
    if who.conversation != Some(id) {
        return Err(ApiError::not_found());
    }
    let span = tracing::Span::current();
    span.record("source", who.source().as_str());
    span.record("outcome", format!("{:?}", body.outcome).as_str());
    if let Some(m) = model_id(body.model.as_deref()) {
        span.record("model", m);
    }
    if let Some(n) = body.input_tokens {
        span.record("input_tokens", n);
    }
    if let Some(n) = body.output_tokens {
        span.record("output_tokens", n);
    }
    let reply = match (body.outcome, body.reply.as_deref().map(str::trim)) {
        (ReportOutcome::Replied, Some(r)) if !r.is_empty() && r.len() <= MAX_REPLY_BYTES => Some(r),
        (ReportOutcome::Replied, _) => return Err(ApiError::invalid_input()),
        _ => None,
    };
    let reason = match (body.outcome, body.reason) {
        (ReportOutcome::FellBack, Some(r)) => Some(r),
        (ReportOutcome::FellBack, None) => return Err(ApiError::invalid_input()),
        _ => None,
    };
    // The turn must be open before the guard spends anything on the reply.
    let mut tx = s.app.store.begin(&who.tenant).await?;
    let open = open_turn(&mut tx, &who, Some(body.turn)).await?.is_some();
    tx.commit().await.map_err(StoreError::from)?;
    if !open {
        return Err(NO_TURN);
    }
    // Screened before the transaction: no row lock waits on the guard.
    let verdict = match reply {
        Some(r) => Some(screen(s.guard.as_ref(), r).await),
        None => None,
    };
    let mut tx = s.app.store.begin(&who.tenant).await?;
    lock(&mut tx, id).await?.ok_or_else(ApiError::not_found)?;
    let turn = open_turn(&mut tx, &who, Some(body.turn))
        .await?
        .ok_or(NO_TURN)?;
    let tools = tool_events(&mut tx, id, &who, &speaker, turn.started_at).await?;
    span.record("tools", tools);
    let source = who.source();
    let outcome = match body.outcome {
        ReportOutcome::Replied => {
            let (Some(text), Some(verdict)) = (reply, verdict) else {
                return Err(ApiError::invalid_input());
            };
            let shown = match verdict {
                Ok(None) => text.to_owned(),
                Ok(Some(masked)) => {
                    guard_audit(&mut tx, (&who, &speaker), text, "masked", None).await?;
                    masked
                }
                Err(reason) => {
                    withheld(&mut tx, (&who, &speaker), text, reason).await?;
                    NOTICE.to_owned()
                }
            };
            let ev = json!({ "role": "assistant", "text": shown, "source": source.as_str() });
            push(&mut tx, id, "message", ev)
                .await
                .map_err(StoreError::from)?;
            TurnOutcome::Replied
        }
        ReportOutcome::Failed => {
            let ev = json!({ "code": "internal", "message": "The agent could not finish." });
            push(&mut tx, id, "error", ev)
                .await
                .map_err(StoreError::from)?;
            TurnOutcome::Failed
        }
        ReportOutcome::FellBack => {
            let reason = reason.ok_or(ApiError::invalid_input())?;
            let ev = json!({
                "text": fallback_notice(source, reason),
                "kind": "fell_back",
                "source": source.as_str(),
                "reason": reason.as_str(),
            });
            push(&mut tx, id, "notice", ev)
                .await
                .map_err(StoreError::from)?;
            TurnOutcome::FellBack
        }
    };
    if outcome != TurnOutcome::FellBack {
        push(&mut tx, id, "done", json!({}))
            .await
            .map_err(StoreError::from)?;
        set_state(&mut tx, id, "idle").await?;
    }
    sqlx::query(
        "update conversation_turns set settled_at = now(), fell_back = $3 \
         where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 and turn_id = $2",
    )
    .bind(id)
    .bind(&turn.turn_id)
    .bind(outcome == TurnOutcome::FellBack)
    .execute(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let event = events::Event::ConversationTurnCompleted {
        conversation: id,
        member: Some(speaker.clone()),
        source,
        outcome,
    };
    events::publish(&mut tx, event).await?;
    let text: Option<String> = match (outcome, turn.message_seq) {
        (TurnOutcome::FellBack, Some(seq)) => sqlx::query_scalar(
            "select data->>'text' from conversation_events \
             where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 \
             and seq = $2 and kind = 'message'",
        )
        .bind(id)
        .bind(seq)
        .fetch_optional(&mut *tx)
        .await
        .map_err(StoreError::from)?
        .flatten(),
        _ => None,
    };
    tx.commit().await.map_err(StoreError::from)?;
    if let (Some(text), Some(seq)) = (text, turn.message_seq) {
        fall_back(s, &who, &speaker, id, &text, seq).await?;
    }
    Ok(())
}

/// The turn's message, handed to eve exactly as a typed one is, keyed by its own `seq`.
async fn fall_back(
    s: &Arc<Conversations>,
    who: &Assertion,
    speaker: &MemberId,
    id: Uuid,
    text: &str,
    seq: i64,
) -> Result<(), ApiError> {
    let c = load(&s.app.store, &who.tenant, id, Some(speaker))
        .await?
        .ok_or_else(ApiError::not_found)?;
    let token = s.token(&who.tenant, &c);
    let context = s
        .turn_context(&who.tenant, speaker, &c.agent, c.at(), text)
        .await;
    let context = with_local_exchanges(&s.app.store, &who.tenant, id, context).await;
    s.deliver(&who.tenant, id, &c.eve, &token, text, seq, context.as_ref())
        .await
}

/// The browser events for the calls this turn made through `/mcp`, from the gate's audit: what
/// ran (or failed at the tool), what was refused, and approval cards for what asked. Returns how
/// many.
// ponytail: an approved ask does not resume the local turn as it resumes eve's; the person asks
// again and the next turn's call spends the approval.
async fn tool_events(
    tx: &mut Tx,
    id: Uuid,
    who: &Assertion,
    speaker: &MemberId,
    since: OffsetDateTime,
) -> Result<usize, StoreError> {
    let rows: Vec<(String, String, Option<Uuid>, bool)> = sqlx::query_as(
        "select a.tool, a.decision, a.approval_id, f.audit_id is not null from audit a \
         left join tool_failures f on f.tenant_id = a.tenant_id and f.audit_id = a.id \
         where a.tenant_id = current_setting('mandate.tenant', true) and a.conversation = $1 \
         and a.member = $2 and a.agent = $3 and a.at >= $4 and a.tool <> 'guard.output' \
         order by a.id",
    )
    .bind(id)
    .bind(speaker.as_str())
    .bind(who.agent.as_str())
    .bind(since)
    .fetch_all(&mut **tx)
    .await?;
    let n = rows.len();
    for (tool, decision, approval, failed) in rows {
        let (kind, ev) = match (decision.as_str(), approval) {
            ("ask", Some(a)) => (
                "approval_wait",
                json!({ "approval": { "id": a.to_string() } }),
            ),
            ("run", _) if failed => ("tool", json!({ "name": tool, "status": "failed" })),
            ("run", _) => ("tool", json!({ "name": tool, "status": "completed" })),
            _ => ("tool", json!({ "name": tool, "status": "denied" })),
        };
        push(tx, id, kind, ev).await?;
    }
    Ok(n)
}

/// The routes the Mac app's main process calls with a local token (no cookie, so no CSRF).
pub fn routes(conv: Arc<Conversations>) -> Router {
    Router::new()
        .route("/v1/assertions/local/renew", post(renew))
        .route("/v1/conversations/{id}/turns/local", post(report))
        .with_state(conv)
        .layer(RequestBodyLimitLayer::new(MAX_REPORT_BYTES))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fallback_says_why_in_one_line() {
        assert_eq!(
            fallback_notice(ModelSource::LocalClaude, FallbackReason::Limit),
            "Your Claude limit is used up, so Mandate's model answered."
        );
        assert_eq!(
            fallback_notice(ModelSource::LocalCodex, FallbackReason::SignedOut),
            "You're signed out of Codex, so Mandate's model answered."
        );
    }

    #[test]
    fn only_a_plain_model_id_reaches_the_log() {
        assert_eq!(model_id(Some("claude-opus-5-5")), Some("claude-opus-5-5"));
        assert_eq!(
            model_id(Some("gpt-6.1-codex[1m]")),
            Some("gpt-6.1-codex[1m]")
        );
        for bad in ["", "a b", "x\ny", &"m".repeat(101)] {
            assert_eq!(model_id(Some(bad)), None, "{bad:?}");
        }
    }
}
