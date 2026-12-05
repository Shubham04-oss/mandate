//! Agent threads (ORY-232, docs/tools.md 21): one agent asks another through the core and they go
//! back and forth. The thread's id is the run its answering side acts under, for that agent's
//! owner (or its team's admin), never as the asker. A reply goes back at once only if everything
//! the answering side used is public or org-wide (the brokered-answer rule of ORY-212); otherwise
//! it is held for the owner. Text is screened by the caller; every change here writes its audit row
//! and publishes its event in the caller's transaction.
use super::sources;
use crate::events::{self, AnswerPath, Event, ThreadEnd, ThreadSide};
use crate::gate::args_hash;
use crate::ids::{AgentId, MemberId, TeamId, ToolId};
use crate::policy::RunMode;
use crate::schedules::{LiveRun, RunRefusal};
use crate::settings::{self, Switch};
use crate::store::{self, AuditEntry, StoreError, Tx};
use crate::teams::{self, TeamRole};
use serde_json::json;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// A thread ends this long after it opened.
pub const TTL: Duration = Duration::hours(24);
/// Hop 0 is an agent asking from a person's chat or a run; hop 1 is the answering agent asking a
/// third. A third agent asking on would be hop 2: refused (A asks B, B asks C, C asks no one).
pub const MAX_HOP: i16 = 1;
/// Messages per thread, both sides and the question counted.
pub const MAX_MESSAGES: i64 = 10;
/// Threads one asking agent opens in an hour for one member: a working day's back and forth, low
/// enough that a looping agent stops within minutes.
pub const PER_HOUR: i64 = 20;
pub const MAX_TEXT_CHARS: usize = 4000;
/// The tool the thread's own audit rows (not the gate's call rows) are written under.
const AUDIT_TOOL: &str = "agents.thread";

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Thread {
    pub id: Uuid,
    pub asker_agent: String,
    pub asker_member: String,
    pub asker_run: Option<Uuid>,
    pub asker_conversation: Uuid,
    pub root_member: String,
    pub target_agent: String,
    pub target_member: String,
    pub target_team: Option<String>,
    pub target_conversation: Uuid,
    pub team_own: bool,
    pub run_mode: String,
    pub hop: i16,
    pub chain: Vec<String>,
    pub state: String,
    pub created_at: OffsetDateTime,
    pub expires_at: OffsetDateTime,
}

impl Thread {
    /// Its state as anyone should see it: open past its expiry is expired, swept or not.
    pub fn state_at(&self, now: OffsetDateTime) -> &str {
        if self.state == "open" && now >= self.expires_at {
            "expired"
        } else {
            &self.state
        }
    }

    pub fn is_open(&self, now: OffsetDateTime) -> bool {
        self.state_at(now) == "open"
    }
}

const SELECT: &str = "select id, asker_agent, asker_member, asker_run, asker_conversation, \
    root_member, target_agent, target_member, target_team, target_conversation, team_own, run_mode, hop, chain, \
    state, created_at, expires_at from agent_threads \
    where tenant_id = current_setting('mandate.tenant', true)";

/// The thread, if this tenant has it; `lock` holds it for a change.
pub async fn load(tx: &mut Tx, id: Uuid, lock: bool) -> Result<Option<Thread>, StoreError> {
    let q = format!(
        "{SELECT} and id = $1{}",
        if lock { " for update" } else { "" }
    );
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(q))
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?)
}

/// The thread whose answering side speaks in `conversation`, if any.
pub async fn answering_in(tx: &mut Tx, conversation: Uuid) -> Result<Option<Thread>, StoreError> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{SELECT} and target_conversation = $1"
    )))
    .bind(conversation)
    .fetch_optional(&mut **tx)
    .await?)
}

/// The threads asked from `conversation` by `agent` for `member`, and the one it answers if
/// `run` is that thread's, newest first.
pub async fn of_conversation(
    tx: &mut Tx,
    agent: &AgentId,
    member: &MemberId,
    conversation: Uuid,
    run: Option<Uuid>,
    limit: i64,
) -> Result<Vec<Thread>, StoreError> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{SELECT} and ((asker_agent = $1 and asker_member = $2 and asker_conversation = $3) \
         or (target_conversation = $3 and id = $4 and target_agent = $1)) \
         order by created_at desc limit $5"
    )))
    .bind(agent.as_str())
    .bind(member.as_str())
    .bind(conversation)
    .bind(run)
    .bind(limit)
    .fetch_all(&mut **tx)
    .await?)
}

/// The threads `member` may see on the web: asked for them, answered by their agent, or by a bot
/// of a team they are in. Newest first.
pub async fn visible_to(tx: &mut Tx, member: &MemberId) -> Result<Vec<Thread>, StoreError> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{SELECT} and (asker_member = $1 or target_member = $1 or exists ( \
           select 1 from team_members tm where tm.tenant_id = agent_threads.tenant_id \
           and tm.team_id = agent_threads.target_team and tm.member_id = $1)) \
         order by created_at desc limit 100"
    )))
    .bind(member.as_str())
    .fetch_all(&mut **tx)
    .await?)
}

/// Whether `member` may see the thread on the web.
pub async fn may_see(tx: &mut Tx, t: &Thread, member: &MemberId) -> Result<bool, StoreError> {
    if t.asker_member == member.as_str() || t.target_member == member.as_str() {
        return Ok(true);
    }
    match &t.target_team {
        Some(team) => Ok(teams::role_in(tx, &TeamId::parse(team)?, member)
            .await?
            .is_some()),
        None => Ok(false),
    }
}

/// Whether `member` reviews the answering side's held replies: the personal agent's owner, or an
/// admin of the team bot's team, read now.
pub async fn may_review(tx: &mut Tx, t: &Thread, member: &MemberId) -> Result<bool, StoreError> {
    match &t.target_team {
        None => Ok(t.target_member == member.as_str()),
        Some(team) => {
            Ok(teams::role_in(tx, &TeamId::parse(team)?, member).await? == Some(TeamRole::Admin))
        }
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Message {
    pub id: Uuid,
    pub thread: Uuid,
    pub seq: i16,
    pub side: String,
    pub text: Option<String>,
    pub draft: Option<String>,
    pub state: String,
    pub path: Option<String>,
    pub decided_by: Option<String>,
    pub created_at: OffsetDateTime,
    pub delivered_at: Option<OffsetDateTime>,
}

const MESSAGE: &str = "select id, thread, seq, side, text, draft, state, path, decided_by, \
    created_at, delivered_at from agent_messages \
    where tenant_id = current_setting('mandate.tenant', true)";

pub async fn messages(tx: &mut Tx, thread: Uuid) -> Result<Vec<Message>, StoreError> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{MESSAGE} and thread = $1 order by seq"
    )))
    .bind(thread)
    .fetch_all(&mut **tx)
    .await?)
}

pub async fn message(tx: &mut Tx, id: Uuid, lock: bool) -> Result<Option<Message>, StoreError> {
    let q = format!(
        "{MESSAGE} and id = $1{}",
        if lock { " for update" } else { "" }
    );
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(q))
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?)
}

/// Records that a message reached the other side (bookkeeping: no event); false if it already had.
pub async fn mark_delivered(tx: &mut Tx, id: Uuid) -> Result<bool, StoreError> {
    Ok(sqlx::query(
        "update agent_messages set delivered_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and delivered_at is null",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        == 1)
}

/// Who asks, for a repeat: the agent, its member, the conversation and the run it asks from.
pub struct Asker<'a> {
    pub agent: &'a AgentId,
    pub member: &'a MemberId,
    pub conversation: Uuid,
    pub run: Option<Uuid>,
}

/// The same asker (agent, member, conversation and run), target agent and question, open as of
/// `now`. A repeat from another chat or run opens its own thread, so its reply wakes that one.
pub async fn open_repeat(
    tx: &mut Tx,
    a: &Asker<'_>,
    target: &AgentId,
    hash: &[u8],
    now: OffsetDateTime,
) -> Result<Option<Thread>, StoreError> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{SELECT} and asker_agent = $1 and asker_member = $2 and target_agent = $3 \
         and question_hash = $4 and state = 'open' and expires_at > $5 \
         and asker_conversation = $6 and asker_run is not distinct from $7 \
         order by created_at desc limit 1"
    )))
    .bind(a.agent.as_str())
    .bind(a.member.as_str())
    .bind(target.as_str())
    .bind(hash)
    .bind(now)
    .bind(a.conversation)
    .bind(a.run)
    .fetch_optional(&mut **tx)
    .await?)
}

/// How many threads `agent` opened for `member` in the last hour.
pub async fn opened_last_hour(
    tx: &mut Tx,
    agent: &AgentId,
    member: &MemberId,
) -> Result<i64, StoreError> {
    Ok(sqlx::query_scalar(
        "select count(*) from agent_threads where tenant_id = current_setting('mandate.tenant', true) \
         and asker_agent = $1 and asker_member = $2 and created_at > now() - interval '1 hour'",
    )
    .bind(agent.as_str())
    .bind(member.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

/// The threads asked from inside `thread`'s answering side: what may have fed its reply.
pub async fn children(tx: &mut Tx, thread: Uuid) -> Result<Vec<Thread>, StoreError> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{SELECT} and parent = $1 order by created_at"
    )))
    .bind(thread)
    .fetch_all(&mut **tx)
    .await?)
}

/// Whether what let this thread be asked still holds, read now: a person still accepts requests;
/// a team bot's accountable member is still its team's admin, and the asker is still on the team
/// or the team still answers the org. Otherwise neither side may act in it any more.
pub async fn still_allowed(tx: &mut Tx, t: &Thread) -> Result<bool, StoreError> {
    let member = MemberId::parse(&t.target_member)?;
    let Some(team) = &t.target_team else {
        let at = settings::At {
            member: Some(&member),
            ..settings::At::default()
        };
        return Ok(settings::switch(tx, settings::Name::AskMemberAccept, &at).await? == Switch::On);
    };
    let team = TeamId::parse(team)?;
    if teams::role_in(tx, &team, &member).await? != Some(TeamRole::Admin) {
        return Ok(false);
    }
    if t.team_own {
        let asker = MemberId::parse(&t.asker_member)?;
        Ok(teams::role_in(tx, &team, &asker).await?.is_some())
    } else {
        teams::bots_answer_org(tx, &team).await
    }
}

/// The thread's own audit row: who, what happened, the text by hash only, in the acting side's
/// conversation and run.
#[allow(clippy::too_many_arguments)]
async fn audit(
    tx: &mut Tx,
    agent: &str,
    member: &str,
    decision: &str,
    thread: Uuid,
    message: Option<Uuid>,
    text: Option<&str>,
    (run, conversation): (Option<Uuid>, Option<Uuid>),
) -> Result<(), StoreError> {
    let entry = AuditEntry {
        agent: AgentId::parse(agent)?,
        member: MemberId::parse(member)?,
        tool: ToolId::parse(AUDIT_TOOL)?,
        args_hash: args_hash(&json!({ "thread": thread, "message": message, "text": text })),
        // Not a call's decision, so Activity's call feed leaves it out; the calls are there.
        decision: decision.to_owned(),
        reason: None,
        approval_id: None,
        approved_by: None,
    };
    store::audit_as(tx, &entry, None, run, conversation)
        .await
        .map(drop)
}

/// A new thread, checked and screened by the tool. Its answering conversation is already inserted
/// in this transaction (`Conversations::open_internal`), opening on the question.
pub struct Open<'a> {
    pub id: Uuid,
    pub asker_agent: &'a AgentId,
    pub asker_member: &'a MemberId,
    pub asker_run: Option<Uuid>,
    pub asker_conversation: Uuid,
    pub root_member: &'a MemberId,
    pub target_agent: &'a AgentId,
    pub target_member: &'a MemberId,
    pub target_team: Option<&'a TeamId>,
    pub target_conversation: Uuid,
    pub team_own: bool,
    pub run_mode: RunMode,
    pub question: &'a str,
    pub hop: i16,
    pub parent: Option<Uuid>,
    pub chain: &'a [String],
    pub expires_at: OffsetDateTime,
}

/// The thread, its first message, their audit rows, `agent_thread.opened.v1` and
/// `agent_message.posted.v1`, in one transaction. Returns the message.
pub async fn open(tx: &mut Tx, o: &Open<'_>) -> Result<Uuid, StoreError> {
    sqlx::query(
        "insert into agent_threads (tenant_id, id, asker_agent, asker_member, asker_run, \
         asker_conversation, target_agent, target_member, target_team, target_conversation, \
         team_own, run_mode, question_hash, hop, parent, chain, expires_at, root_member) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, \
         $12, $13, $14, $15, $16, $17)",
    )
    .bind(o.id)
    .bind(o.asker_agent.as_str())
    .bind(o.asker_member.as_str())
    .bind(o.asker_run)
    .bind(o.asker_conversation)
    .bind(o.target_agent.as_str())
    .bind(o.target_member.as_str())
    .bind(o.target_team.map(TeamId::as_str))
    .bind(o.target_conversation)
    .bind(o.team_own)
    .bind(o.run_mode.as_str())
    .bind(super::requests::question_hash(o.question).as_slice())
    .bind(o.hop)
    .bind(o.parent)
    .bind(o.chain)
    .bind(o.expires_at)
    .bind(o.root_member.as_str())
    .execute(&mut **tx)
    .await?;
    let message = Uuid::new_v4();
    insert_message(tx, message, o.id, 1, ThreadSide::Asker, o.question, false).await?;
    let at = (o.asker_run, Some(o.asker_conversation));
    let (agent, member) = (o.asker_agent.as_str(), o.asker_member.as_str());
    audit(
        tx,
        agent,
        member,
        "thread_opened",
        o.id,
        Some(message),
        Some(o.question),
        at,
    )
    .await?;
    let event = Event::AgentThreadOpened {
        thread: o.id,
        agent: o.asker_agent.clone(),
        target: o.target_agent.clone(),
        // In 0..=1 by the check above and the column's.
        hop: u8::try_from(o.hop).unwrap_or(u8::MAX),
    };
    events::publish(tx, event).await?;
    let event = Event::AgentMessagePosted {
        thread: o.id,
        message,
        side: ThreadSide::Asker,
    };
    events::publish(tx, event).await?;
    Ok(message)
}

async fn insert_message(
    tx: &mut Tx,
    id: Uuid,
    thread: Uuid,
    seq: i16,
    side: ThreadSide,
    text: &str,
    held: bool,
) -> Result<(), StoreError> {
    let (text, draft, state, path) = match (side, held) {
        (_, true) => (None, Some(text), "held", None),
        (ThreadSide::Target, false) => (Some(text), None, "posted", Some("auto")),
        (ThreadSide::Asker, false) => (Some(text), None, "posted", None),
    };
    sqlx::query(
        "insert into agent_messages (tenant_id, id, thread, seq, side, text, draft, state, path) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(id)
    .bind(thread)
    .bind(seq)
    .bind(side.as_str())
    .bind(text)
    .bind(draft)
    .bind(state)
    .bind(path)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Why a change did not happen: absent to this caller (404), the thread ended (409), it is full,
/// a reply is already held, there is no held reply to decide, or a follow-up could carry what a
/// run answering for someone else used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    NotFound,
    Closed,
    Full,
    Held,
    NoDraft,
    PrivateContext,
}

impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Refusal::NotFound => "not_found",
            Refusal::Closed => "closed",
            Refusal::Full => "thread_full",
            Refusal::Held => "held",
            Refusal::NoDraft => "no_draft",
            Refusal::PrivateContext => "private_context",
        }
    }
}

/// What became of a posted message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Posted {
    /// On its way to the other side.
    Sent(Uuid),
    /// A reply that used something private (or unknown): held for its owner.
    Held(Uuid),
}

/// The open thread, locked, and the number of messages it has.
async fn open_locked(tx: &mut Tx, id: Uuid) -> Result<Result<(Thread, i64), Refusal>, StoreError> {
    let Some(t) = load(tx, id, true).await? else {
        return Ok(Err(Refusal::NotFound));
    };
    if !t.is_open(OffsetDateTime::now_utc()) {
        return Ok(Err(Refusal::Closed));
    }
    let n: i64 = sqlx::query_scalar(
        "select count(*) from agent_messages \
         where tenant_id = current_setting('mandate.tenant', true) and thread = $1",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(Ok((t, n)))
}

/// A message from `side` (the caller checked it is that side, and screened the text). Decided
/// under the thread's lock: the asker's follow-up goes, unless it asks from a run answering for
/// someone else that used anything private (refused, as `agents.ask` is); the answering side's
/// reply goes only if every source the thread recorded is safe, else it is held for the owner, and
/// no second reply may be drafted while one is held.
pub async fn post(
    tx: &mut Tx,
    id: Uuid,
    side: ThreadSide,
    text: &str,
) -> Result<Result<Posted, Refusal>, StoreError> {
    let (t, n) = match open_locked(tx, id).await? {
        Ok(x) => x,
        Err(r) => return Ok(Err(r)),
    };
    if !still_allowed(tx, &t).await? {
        return Ok(Err(Refusal::Closed));
    }
    if n >= MAX_MESSAGES {
        return Ok(Err(Refusal::Full));
    }
    let held = match side {
        ThreadSide::Asker => {
            if !sources::may_ask_on(tx, t.asker_conversation).await? {
                return Ok(Err(Refusal::PrivateContext));
            }
            false
        }
        ThreadSide::Target => {
            let waiting: bool = sqlx::query_scalar(
                "select exists (select 1 from agent_messages \
                 where tenant_id = current_setting('mandate.tenant', true) and thread = $1 \
                 and state = 'held')",
            )
            .bind(id)
            .fetch_one(&mut **tx)
            .await?;
            if waiting {
                return Ok(Err(Refusal::Held));
            }
            !sources::thread_safe(&sources::of_thread(tx, id).await?)
        }
    };
    let message = Uuid::new_v4();
    // At most MAX_MESSAGES by the check above.
    let seq = i16::try_from(n + 1).unwrap_or(i16::MAX);
    insert_message(tx, message, id, seq, side, text, held).await?;
    let (agent, member, at) = match side {
        ThreadSide::Asker => (
            &t.asker_agent,
            &t.asker_member,
            (t.asker_run, Some(t.asker_conversation)),
        ),
        ThreadSide::Target => (
            &t.target_agent,
            &t.target_member,
            (Some(t.id), Some(t.target_conversation)),
        ),
    };
    let decision = match (side, held) {
        (ThreadSide::Asker, _) => "message_posted",
        (ThreadSide::Target, false) => "message_auto",
        (ThreadSide::Target, true) => "message_held",
    };
    audit(
        tx,
        agent,
        member,
        decision,
        id,
        Some(message),
        Some(text),
        at,
    )
    .await?;
    if held {
        events::publish(
            tx,
            Event::AgentMessageHeld {
                thread: id,
                message,
            },
        )
        .await?;
        return Ok(Ok(Posted::Held(message)));
    }
    let event = Event::AgentMessagePosted {
        thread: id,
        message,
        side,
    };
    events::publish(tx, event).await?;
    Ok(Ok(Posted::Sent(message)))
}

/// What the owner does with a held reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Review<'a> {
    Send,
    /// Their edit, screened by the caller.
    Edit(&'a str),
    Decline,
}

/// The owner settles a held reply: sent as drafted, sent edited, or declined; the audit row and
/// its event in this transaction. Only the reply's text ever reaches the asker.
pub async fn review(
    tx: &mut Tx,
    thread: Uuid,
    message: Uuid,
    by: &MemberId,
    r: Review<'_>,
) -> Result<Result<(), Refusal>, StoreError> {
    let t = match load(tx, thread, true).await? {
        Some(t) if may_review(tx, &t, by).await? => t,
        _ => return Ok(Err(Refusal::NotFound)),
    };
    let m = match message_of(tx, thread, message).await? {
        Some(m) => m,
        None => return Ok(Err(Refusal::NotFound)),
    };
    if m.state != "held" {
        return Ok(Err(Refusal::NoDraft));
    }
    if !t.is_open(OffsetDateTime::now_utc()) {
        return Ok(Err(Refusal::Closed));
    }
    let draft = m.draft.as_deref().unwrap_or_default();
    let (state, text, path) = match r {
        Review::Send => ("released", Some(draft), Some(AnswerPath::Send)),
        Review::Edit(text) => ("released", Some(text), Some(AnswerPath::Edit)),
        Review::Decline => ("declined", None, None),
    };
    sqlx::query(
        "update agent_messages set state = $2, text = $3, path = $4, draft = null, \
         decided_by = $5, decided_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(message)
    .bind(state)
    .bind(text)
    .bind(path.map(AnswerPath::as_str))
    .bind(by.as_str())
    .execute(&mut **tx)
    .await?;
    let decision = match path {
        Some(p) => format!("message_{}", p.as_str()),
        None => "message_declined".to_owned(),
    };
    let at = (None, Some(t.target_conversation));
    audit(
        tx,
        &t.target_agent,
        by.as_str(),
        &decision,
        thread,
        Some(message),
        text,
        at,
    )
    .await?;
    let event = match path {
        Some(path) => Event::AgentMessageReleased {
            thread,
            message,
            by: by.clone(),
            path,
        },
        None => Event::AgentMessageDeclined {
            thread,
            message,
            by: by.clone(),
        },
    };
    events::publish(tx, event).await?;
    Ok(Ok(()))
}

/// The message if it is this thread's, locked.
async fn message_of(
    tx: &mut Tx,
    thread: Uuid,
    message: Uuid,
) -> Result<Option<Message>, StoreError> {
    Ok(self::message(tx, message, true)
        .await?
        .filter(|m| m.thread == thread))
}

/// Who ends a thread, for its audit row: a side's agent, or the system (expiry, a removal).
pub struct Ender<'a> {
    pub agent: &'a str,
    pub member: &'a str,
    pub run: Option<Uuid>,
    pub conversation: Option<Uuid>,
}

/// Ends an open thread: its state, any held reply dropped (it may carry the owner's private
/// data), the audit row and `agent_thread.closed.v1`, in this transaction. False if it had ended.
pub async fn close(
    tx: &mut Tx,
    id: Uuid,
    reason: ThreadEnd,
    by: Option<Ender<'_>>,
) -> Result<bool, StoreError> {
    if !close_one(tx, id, reason, by).await? {
        return Ok(false);
    }
    // The threads asked from inside it end with it; at most one hop, so they have none.
    let kids: Vec<Uuid> = sqlx::query_scalar(
        "select id from agent_threads where tenant_id = current_setting('mandate.tenant', true) \
         and parent = $1 and state = 'open' order by id for update",
    )
    .bind(id)
    .fetch_all(&mut **tx)
    .await?;
    for kid in kids {
        close_one(tx, kid, reason, None).await?;
    }
    Ok(true)
}

async fn close_one(
    tx: &mut Tx,
    id: Uuid,
    reason: ThreadEnd,
    by: Option<Ender<'_>>,
) -> Result<bool, StoreError> {
    let state = match reason {
        ThreadEnd::Closed => "closed",
        ThreadEnd::Expired => "expired",
        ThreadEnd::Cancelled => "cancelled",
    };
    let row: Option<(String, String, Option<Uuid>)> = sqlx::query_as(
        "update agent_threads set state = $2, closed_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and state = 'open' \
         returning target_agent, target_member, asker_run",
    )
    .bind(id)
    .bind(state)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((target_agent, target_member, asker_run)) = row else {
        return Ok(false);
    };
    sqlx::query(
        "update agent_messages set state = 'dropped', draft = null \
         where tenant_id = current_setting('mandate.tenant', true) and thread = $1 and state = 'held'",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?;
    let decision = format!("thread_{state}");
    let (agent, member, at) = match &by {
        Some(e) => (e.agent, e.member, (e.run, e.conversation)),
        // Nobody acted: accounted to the answering side's owner, as the thread's run.
        None => (
            target_agent.as_str(),
            target_member.as_str(),
            (Some(id), None),
        ),
    };
    audit(tx, agent, member, &decision, id, None, None, at).await?;
    events::publish(tx, Event::AgentThreadClosed { thread: id, reason }).await?;
    // A run held open for this thread may end now, unless its own turn is still going.
    if let Some(run) = asker_run {
        crate::schedules::close_run(tx, run, true).await?;
    }
    Ok(true)
}

/// In the pending sweep: this tenant's open threads past their expiry end, each with its event.
pub async fn expire(tx: &mut Tx, now: OffsetDateTime) -> Result<Vec<Uuid>, StoreError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "select id from agent_threads where tenant_id = current_setting('mandate.tenant', true) \
         and state = 'open' and expires_at <= $1 for update skip locked",
    )
    .bind(now)
    .fetch_all(&mut **tx)
    .await?;
    let mut ended = Vec::new();
    for id in ids {
        if close(tx, id, ThreadEnd::Expired, None).await? {
            ended.push(id);
        }
    }
    Ok(ended)
}

/// In a member's removal transaction: every open thread asked for them or answered for them ends.
pub async fn cancel_for_member(tx: &mut Tx, member: &MemberId) -> Result<(), StoreError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "select id from agent_threads where tenant_id = current_setting('mandate.tenant', true) \
         and state = 'open' and (asker_member = $1 or target_member = $1) order by id for update",
    )
    .bind(member.as_str())
    .fetch_all(&mut **tx)
    .await?;
    for id in ids {
        close(tx, id, ThreadEnd::Cancelled, None).await?;
    }
    Ok(())
}

/// The answering side of thread `run` of `agent`, if it may still act now: the thread open and
/// unexpired, agent threads on, and its accountable member still able to use the agent (which
/// also needs the agent enabled). `None` when there is no such thread.
pub async fn live(
    tx: &mut Tx,
    agent: &AgentId,
    run: Uuid,
    now: OffsetDateTime,
) -> Result<Result<LiveRun, RunRefusal>, StoreError> {
    let Some(t) = load(tx, run, false).await? else {
        return Ok(Err(RunRefusal {
            reason: "agent_principal",
            creator: None,
        }));
    };
    let creator = MemberId::parse(&t.target_member)?;
    let refuse = |reason| {
        Ok(Err(RunRefusal {
            reason,
            creator: (t.target_agent == agent.as_str()).then(|| creator.clone()),
        }))
    };
    if t.target_agent != agent.as_str() || !t.is_open(now) {
        return refuse("agent_principal");
    }
    let on = settings::switch(
        tx,
        settings::Name::ToolsAgentThreads,
        &settings::At::default(),
    )
    .await?
        == Switch::On;
    if !on || !store::may_use_agent(tx, &creator, agent).await? || !still_allowed(tx, &t).await? {
        return refuse("agent_principal");
    }
    Ok(Ok(LiveRun {
        run,
        schedule: None,
        creator: creator.clone(),
        conversation: Some(t.target_conversation),
        // Only reads, whatever the agent's ceiling: its one output is the reply the hold covers.
        run_mode: RunMode::ReadOnly,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread(state: &str, expires_at: OffsetDateTime) -> Thread {
        Thread {
            id: Uuid::nil(),
            asker_agent: "bo-op".into(),
            asker_member: "bo".into(),
            asker_run: None,
            asker_conversation: Uuid::nil(),
            root_member: "bo".into(),
            target_agent: "ana-op".into(),
            target_member: "ana".into(),
            target_team: None,
            target_conversation: Uuid::nil(),
            team_own: false,
            run_mode: "read_only".into(),
            hop: 0,
            chain: vec!["bo-op".into(), "ana-op".into()],
            state: state.into(),
            created_at: OffsetDateTime::UNIX_EPOCH,
            expires_at,
        }
    }

    #[test]
    fn an_open_thread_past_its_expiry_reads_expired() {
        let at = OffsetDateTime::UNIX_EPOCH + Duration::hours(1);
        let t = thread("open", at);
        assert!(t.is_open(OffsetDateTime::UNIX_EPOCH));
        assert_eq!(t.state_at(at), "expired");
        assert!(!t.is_open(at));
        assert_eq!(thread("closed", at).state_at(at), "closed");
        assert!(!thread("closed", at).is_open(OffsetDateTime::UNIX_EPOCH));
    }

    #[test]
    fn the_limits_are_the_decided_ones() {
        assert_eq!(MAX_HOP, 1, "A asks B, B asks C, C asks no one");
        assert_eq!(MAX_MESSAGES, 10);
        assert_eq!(TTL, Duration::hours(24));
        assert_eq!(PER_HOUR, 20);
    }
}
