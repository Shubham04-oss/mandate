//! Member requests (docs/tools.md 5.2): what `ask_member`, `member_request.answer`, `pending.*`
//! and `/v1/requests` share. Text is screened by the caller before any of these run; each
//! transition is conditional and publishes its event in the caller's transaction.
use super::{Kind, New, State, create, transition};
use crate::events::{self, Actor, AnswerVia, Audience, Event};
use crate::ids::{AgentId, MemberId, SpaceId};
use crate::store::{StoreError, Tx};
use crate::tools::memory;
use sha2::{Digest, Sha256};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// Unanswered requests expire after this long.
pub const TTL: Duration = Duration::hours(24);
/// A drafting conversation may ask on, at most this many hops from the first ask.
pub const MAX_HOP: i16 = 2;
/// Asks per member per hour.
pub const PER_HOUR: i64 = 10;
pub const MAX_QUESTION_CHARS: usize = 2000;
pub const MAX_ANSWER_CHARS: usize = 4000;

/// One request as stored.
#[derive(Debug, Clone)]
pub struct Request {
    pub id: Uuid,
    pub agent: String,
    pub requested_by: String,
    pub conversation: Option<Uuid>,
    pub space: Option<String>,
    pub state: State,
    pub expires_at: OffsetDateTime,
    pub created_at: OffsetDateTime,
    pub target: String,
    pub question: String,
    pub hop: i16,
    pub answer: Option<String>,
    pub answer_audience: Option<String>,
    pub answered_by: Option<String>,
    pub delegated_conversation: Option<Uuid>,
}

type Row = (
    Uuid,
    String,
    String,
    Option<Uuid>,
    Option<String>,
    String,
    OffsetDateTime,
    OffsetDateTime,
    String,
    String,
    i16,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<Uuid>,
);

const SELECT: &str = "select p.id, p.agent, p.requested_by, p.conversation, p.space, p.state, \
    p.expires_at, p.created_at, r.target, r.question, r.hop, r.answer, r.answer_audience, \
    r.answered_by, r.delegated_conversation \
    from pending_items p join member_requests r on r.tenant_id = p.tenant_id and r.id = p.id \
    where p.tenant_id = current_setting('mandate.tenant', true)";

fn from_row(r: Row) -> Option<Request> {
    Some(Request {
        id: r.0,
        agent: r.1,
        requested_by: r.2,
        conversation: r.3,
        space: r.4,
        state: State::parse(&r.5)?,
        expires_at: r.6,
        created_at: r.7,
        target: r.8,
        question: r.9,
        hop: r.10,
        answer: r.11,
        answer_audience: r.12,
        answered_by: r.13,
        delegated_conversation: r.14,
    })
}

impl Request {
    /// Its state as anyone should see it: an open request past its expiry is expired, whether or
    /// not the sweep has got to it.
    pub fn state_at(&self, now: OffsetDateTime) -> State {
        self.state.at(self.expires_at, now)
    }

    /// Whether the answer text may be shown to a turn with this audience in `conversation`: the
    /// asker alone, or the thread it was asked in when the target chose `thread`.
    pub fn answer_visible(
        &self,
        audience: Option<&memory::Audience>,
        conversation: Option<Uuid>,
    ) -> bool {
        let thread = self.answer_audience.as_deref() == Some("thread")
            && conversation.is_some()
            && conversation == self.conversation;
        let asker = matches!(audience, Some(memory::Audience::Member(m)) if m.as_str() == self.requested_by);
        thread || asker
    }
}

/// The request, if this tenant has it; `lock` holds it for a transition.
pub async fn load(tx: &mut Tx, id: Uuid, lock: bool) -> Result<Option<Request>, StoreError> {
    let q = format!(
        "{SELECT} and p.id = $1{}",
        if lock { " for update of p" } else { "" }
    );
    let row: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(q))
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
    Ok(row.and_then(from_row))
}

/// The requests `member` asked (`sent`) or was asked (`inbox`), newest first.
pub async fn list(tx: &mut Tx, member: &MemberId, inbox: bool) -> Result<Vec<Request>, StoreError> {
    let who = if inbox { "r.target" } else { "p.requested_by" };
    let q = format!("{SELECT} and {who} = $1 order by p.created_at desc limit 100");
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(q))
        .bind(member.as_str())
        .fetch_all(&mut **tx)
        .await?;
    Ok(rows.into_iter().filter_map(from_row).collect())
}

/// Normalised so a repeat differing only in case or spacing is still a repeat.
pub fn question_hash(question: &str) -> [u8; 32] {
    let words: Vec<String> = question.split_whitespace().map(str::to_lowercase).collect();
    Sha256::digest(words.join(" ").as_bytes()).into()
}

/// The same agent, asker, target and question, open or settled in the last day as of `now`: its
/// id and state. An open request past its expiry counts as settled then, swept or not.
pub async fn repeat_of(
    tx: &mut Tx,
    agent: &AgentId,
    from: &MemberId,
    to: &MemberId,
    hash: &[u8],
    now: OffsetDateTime,
) -> Result<Option<(Uuid, State)>, StoreError> {
    let row: Option<(Uuid, String, OffsetDateTime)> = sqlx::query_as(
        "select p.id, p.state, p.expires_at from pending_items p \
         join member_requests r on r.tenant_id = p.tenant_id and r.id = p.id \
         where p.tenant_id = current_setting('mandate.tenant', true) and r.question_hash = $1 \
         and p.agent = $2 and p.requested_by = $3 and r.target = $4 \
         and case when p.state in ('waiting', 'working') then p.expires_at \
           else p.settled_at end > $5 - interval '24 hours' \
         order by p.created_at desc limit 1",
    )
    .bind(hash)
    .bind(agent.as_str())
    .bind(from.as_str())
    .bind(to.as_str())
    .bind(now)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.and_then(|(id, s, expires_at)| State::parse(&s).map(|s| (id, s.at(expires_at, now)))))
}

/// How many requests `member` made in the last hour.
pub async fn asked_last_hour(tx: &mut Tx, member: &MemberId) -> Result<i64, StoreError> {
    Ok(sqlx::query_scalar(
        "select count(*) from pending_items where tenant_id = current_setting('mandate.tenant', true) \
         and kind = 'member_request' and requested_by = $1 and created_at > now() - interval '1 hour'",
    )
    .bind(member.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

/// The request a core-opened drafting conversation answers, and its hop.
pub async fn origin_of(tx: &mut Tx, conversation: Uuid) -> Result<Option<(Uuid, i16)>, StoreError> {
    Ok(sqlx::query_as(
        "select r.id, r.hop from conversations c \
         join member_requests r on r.tenant_id = c.tenant_id and r.id = c.origin_request \
         where c.tenant_id = current_setting('mandate.tenant', true) and c.id = $1",
    )
    .bind(conversation)
    .fetch_optional(&mut **tx)
    .await?)
}

/// A new request, already screened and checked by the tool.
pub struct Ask<'a> {
    pub id: Uuid,
    pub agent: &'a AgentId,
    pub from: &'a MemberId,
    pub to: &'a MemberId,
    pub conversation: Option<Uuid>,
    pub space: Option<&'a SpaceId>,
    pub question: &'a str,
    pub hop: i16,
    pub parent: Option<Uuid>,
    pub expires_at: OffsetDateTime,
}

/// The item, its `member_requests` row and `member_request.created.v1`, in one transaction.
pub async fn create_request(tx: &mut Tx, a: &Ask<'_>) -> Result<(), StoreError> {
    create(
        tx,
        &New {
            id: a.id,
            kind: Kind::MemberRequest,
            agent: a.agent,
            requested_by: a.from,
            conversation: a.conversation,
            space: a.space,
            expires_at: a.expires_at,
        },
    )
    .await?;
    sqlx::query(
        "insert into member_requests (tenant_id, id, target, question, question_hash, hop, parent) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6)",
    )
    .bind(a.id)
    .bind(a.to.as_str())
    .bind(a.question)
    .bind(question_hash(a.question).as_slice())
    .bind(a.hop)
    .bind(a.parent)
    .execute(&mut **tx)
    .await?;
    let event = Event::MemberRequestCreated {
        request: a.id,
        agent: a.agent.clone(),
        from: a.from.clone(),
        to: a.to.clone(),
        // In 0..=2 by the check above and the column's.
        hop: u8::try_from(a.hop).unwrap_or(u8::MAX),
    };
    events::publish(tx, event).await
}

/// Why a transition did not happen: absent to this caller (404), or already settled (409).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    NotFound,
    Settled(State),
}

/// The open request `by` may act on as its target, locked.
async fn as_target(
    tx: &mut Tx,
    id: Uuid,
    by: &MemberId,
) -> Result<Result<Request, Refusal>, StoreError> {
    let Some(r) = load(tx, id, true).await? else {
        return Ok(Err(Refusal::NotFound));
    };
    if r.target != by.as_str() {
        return Ok(Err(Refusal::NotFound));
    }
    let state = r.state_at(OffsetDateTime::now_utc());
    if !state.is_open() {
        return Ok(Err(Refusal::Settled(state)));
    }
    Ok(Ok(r))
}

/// An answer, screened by the caller.
pub struct Answer<'a> {
    pub by: &'a MemberId,
    pub text: &'a str,
    pub audience: Audience,
    pub via: AnswerVia,
}

/// The target answers: the answer, `answered`, and `member_request.answered.v1`.
pub async fn answer(
    tx: &mut Tx,
    id: Uuid,
    a: &Answer<'_>,
) -> Result<Result<(), Refusal>, StoreError> {
    if let Err(r) = as_target(tx, id, a.by).await? {
        return Ok(Err(r));
    }
    if !transition(tx, id, State::Answered).await? {
        return Ok(Err(Refusal::Settled(State::Answered)));
    }
    let audience = match a.audience {
        Audience::Asker => "asker",
        Audience::Thread => "thread",
    };
    let via_str = match a.via {
        AnswerVia::Direct => "direct",
        AnswerVia::Operator => "operator",
    };
    sqlx::query(
        "update member_requests set answer = $2, answer_audience = $3, answered_by = $4, \
         answered_via = $5 where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .bind(a.text)
    .bind(audience)
    .bind(a.by.as_str())
    .bind(via_str)
    .execute(&mut **tx)
    .await?;
    let event = Event::MemberRequestAnswered {
        request: id,
        by: a.by.clone(),
        via: a.via,
        audience: a.audience,
    };
    events::publish(tx, event).await?;
    Ok(Ok(()))
}

/// The target declines: `declined` and `member_request.declined.v1`.
pub async fn decline(
    tx: &mut Tx,
    id: Uuid,
    by: &MemberId,
) -> Result<Result<(), Refusal>, StoreError> {
    if let Err(r) = as_target(tx, id, by).await? {
        return Ok(Err(r));
    }
    if !transition(tx, id, State::Declined).await? {
        return Ok(Err(Refusal::Settled(State::Declined)));
    }
    let event = Event::MemberRequestDeclined {
        request: id,
        by: by.clone(),
    };
    events::publish(tx, event).await?;
    Ok(Ok(()))
}

/// The target hands it to their operator: `working` and `member_request.delegated.v1`. Only a
/// waiting request can be delegated, so it is delegated once.
pub async fn delegate(
    tx: &mut Tx,
    id: Uuid,
    by: &MemberId,
) -> Result<Result<Request, Refusal>, StoreError> {
    let r = match as_target(tx, id, by).await? {
        Ok(r) => r,
        Err(e) => return Ok(Err(e)),
    };
    if !transition(tx, id, State::Working).await? {
        return Ok(Err(Refusal::Settled(r.state)));
    }
    let event = Event::MemberRequestDelegated {
        request: id,
        by: by.clone(),
    };
    events::publish(tx, event).await?;
    Ok(Ok(r))
}

/// Names the conversation the core opened for the target's operator to draft in.
pub async fn set_delegated(tx: &mut Tx, id: Uuid, conversation: Uuid) -> Result<(), StoreError> {
    sqlx::query(
        "update member_requests set delegated_conversation = $2 \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .bind(conversation)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The requester cancels: `cancelled` and `member_request.cancelled.v1`. Cancelling a request
/// already cancelled is done again (`Ok(Ok(false))`), silently.
pub async fn cancel(
    tx: &mut Tx,
    id: Uuid,
    by: &MemberId,
) -> Result<Result<bool, Refusal>, StoreError> {
    let Some(r) = load(tx, id, true).await? else {
        return Ok(Err(Refusal::NotFound));
    };
    if r.requested_by != by.as_str() {
        return Ok(Err(Refusal::NotFound));
    }
    if r.state == State::Cancelled {
        return Ok(Ok(false));
    }
    let state = r.state_at(OffsetDateTime::now_utc());
    if !state.is_open() || !transition(tx, id, State::Cancelled).await? {
        return Ok(Err(Refusal::Settled(state)));
    }
    let actor = Actor::Member(by.clone());
    events::publish(tx, Event::MemberRequestCancelled { request: id, actor }).await?;
    Ok(Ok(true))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(audience: Option<&str>, conversation: Option<Uuid>) -> Request {
        Request {
            id: Uuid::nil(),
            agent: "bo-op".into(),
            requested_by: "bo".into(),
            conversation,
            space: None,
            state: State::Answered,
            expires_at: OffsetDateTime::UNIX_EPOCH,
            created_at: OffsetDateTime::UNIX_EPOCH,
            target: "ana".into(),
            question: "q".into(),
            hop: 0,
            answer: Some("a".into()),
            answer_audience: audience.map(str::to_owned),
            answered_by: Some("ana".into()),
            delegated_conversation: None,
        }
    }

    #[test]
    fn an_asker_answer_is_shown_to_the_asker_alone() {
        let c = Some(Uuid::from_u128(1));
        let bo = memory::Audience::Member(MemberId::parse("bo").unwrap());
        let other = memory::Audience::Member(MemberId::parse("cy").unwrap());
        let space = memory::Audience::Space(SpaceId::parse("sp-1").unwrap());
        let r = req(Some("asker"), c);
        assert!(r.answer_visible(Some(&bo), c));
        assert!(r.answer_visible(Some(&bo), None));
        assert!(
            !r.answer_visible(Some(&space), c),
            "never into a shared space"
        );
        assert!(!r.answer_visible(Some(&other), c));
        assert!(!r.answer_visible(None, c));
    }

    #[test]
    fn a_thread_answer_is_shown_only_in_the_thread_it_was_asked_in() {
        let c = Some(Uuid::from_u128(1));
        let space = memory::Audience::Space(SpaceId::parse("sp-1").unwrap());
        let r = req(Some("thread"), c);
        assert!(r.answer_visible(Some(&space), c));
        assert!(!r.answer_visible(Some(&space), Some(Uuid::from_u128(2))));
        assert!(!req(Some("thread"), None).answer_visible(Some(&space), None));
    }

    #[test]
    fn an_open_request_past_its_expiry_reads_expired() {
        let mut r = req(None, None);
        r.state = State::Waiting;
        r.expires_at = OffsetDateTime::UNIX_EPOCH + Duration::hours(1);
        assert_eq!(r.state_at(OffsetDateTime::UNIX_EPOCH), State::Waiting);
        assert_eq!(r.state_at(r.expires_at), State::Expired);
        r.state = State::Answered;
        assert_eq!(r.state_at(r.expires_at), State::Answered);
    }

    #[test]
    fn repeats_ignore_case_and_spacing_only() {
        assert_eq!(
            question_hash("Is the  deck ready?"),
            question_hash(" is the deck READY? ")
        );
        assert_ne!(
            question_hash("Is the deck ready?"),
            question_hash("Is the deck done?")
        );
    }
}
