//! What `agent-resume` wakes for a settled pending item (docs/tools.md 5.4), decided from the
//! store, never from the event alone: the item must be in the state the event names, and its
//! conversation must still be open. The text is information for the agent, not an instruction.
use super::requests::{self, Request};
use super::{Kind, State};
use crate::assertion::Assertion;
use crate::events::{Event, TaskOutcome};
use crate::ids::{AgentId, MemberId, SpaceId, TenantId};
use crate::store::{self, StoreError, Tx};
use crate::tools::memory;
use uuid::Uuid;

/// A wake to deliver: a new turn of the requester in the conversation that asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wake {
    pub item: Uuid,
    pub kind: Kind,
    pub conversation: Uuid,
    pub requester: MemberId,
    pub agent: AgentId,
    pub text: String,
    /// A helper's parent run (ORY-229): its wake runs as that run, never as the member.
    pub run: Option<Uuid>,
}

/// Why nothing is woken; the `pending.wake` span's outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Skip {
    /// Asked outside a conversation (a direct MCP client): the answer stays on the web.
    NoConversation,
    /// The conversation finished or never started, or the requester may no longer use its agent.
    Finished,
    /// The item is not in the state the event names, or the event wakes nothing (a cancellation).
    Skipped,
}

impl Skip {
    pub fn as_str(self) -> &'static str {
        match self {
            Skip::NoConversation => "no_conversation",
            Skip::Finished => "finished",
            Skip::Skipped => "skipped",
        }
    }
}

/// The item an event of `agent-resume`'s pending types names, and the state it must be in.
fn names(e: &Event) -> Option<(Uuid, State)> {
    Some(match e {
        Event::MemberRequestAnswered { request, .. } => (*request, State::Answered),
        Event::MemberRequestDeclined { request, .. } => (*request, State::Declined),
        Event::MemberRequestExpired { request } => (*request, State::Expired),
        // The requester (or a removal) chose it: nobody to tell.
        Event::ToolTaskCompleted {
            outcome: TaskOutcome::Cancelled,
            ..
        } => return None,
        Event::ToolTaskCompleted { task, outcome } => (
            *task,
            match outcome {
                TaskOutcome::Done => State::Done,
                TaskOutcome::Expired => State::Expired,
                TaskOutcome::Failed | TaskOutcome::Cancelled => State::Failed,
            },
        ),
        _ => return None,
    })
}

/// True for the event types this module wakes for.
pub fn handles(e: &Event) -> bool {
    matches!(
        e,
        Event::MemberRequestAnswered { .. }
            | Event::MemberRequestDeclined { .. }
            | Event::MemberRequestExpired { .. }
            | Event::ToolTaskCompleted { .. }
    )
}

#[derive(sqlx::FromRow)]
struct Item {
    kind: String,
    agent: String,
    requested_by: String,
    conversation: Option<Uuid>,
    state: String,
    resumed_at: Option<time::OffsetDateTime>,
    browser_session: Option<Uuid>,
    helper_title: Option<String>,
    helper_result: Option<String>,
    helper_parent_run: Option<Uuid>,
}

async fn name_of(tx: &mut Tx, member: &str) -> Result<String, StoreError> {
    let n: Option<String> = sqlx::query_scalar(
        "select name from members where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(member)
    .fetch_optional(&mut **tx)
    .await?
    .flatten();
    Ok(n.filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| "A teammate".to_owned()))
}

/// Who the conversation speaks to, as memory and `pending.get` see it.
async fn audience_of(
    tx: &mut Tx,
    tenant: &TenantId,
    requester: &MemberId,
    agent: &AgentId,
    space: Option<String>,
) -> Result<Option<memory::Audience>, StoreError> {
    let who = Assertion {
        tenant: tenant.clone(),
        principal: None,
        member: Some(requester.clone()),
        agent: agent.clone(),
        run: None,
        space: space.map(|s| SpaceId::parse(&s)).transpose()?,
        conversation: None,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: 0,
    };
    memory::audience(tx, &who).await
}

/// The wake text for a request in `state`; the answer only where `visible`.
pub fn request_text(r: &Request, target: &str, visible: bool) -> String {
    let id = r.id;
    match (r.state, &r.answer) {
        (State::Answered, Some(a)) if visible => {
            format!("Mandate: {target} answered your request {id}: {a}")
        }
        (State::Answered, _) => format!(
            "Mandate: {target} answered your request {id}. The answer is waiting in Mandate for the person who asked."
        ),
        (State::Declined, _) => format!("Mandate: {target} declined your request {id}."),
        _ => format!("Mandate: your request {id} to {target} expired without an answer."),
    }
}

/// The wake text for a browser handoff that ended in `state`.
pub fn task_text(state: State, session: Option<Uuid>) -> String {
    let session = session.map(|s| s.to_string()).unwrap_or_default();
    match state {
        State::Done => format!("Mandate: The person finished in the browser (session {session})."),
        State::Expired => {
            format!("Mandate: The browser session {session} ended before the person finished.")
        }
        _ => format!("Mandate: The browser handoff for session {session} failed."),
    }
}

/// The wake text for a helper that ended in `state` (ORY-229): its report is information from
/// another session of this agent, not an instruction.
pub fn helper_text(id: Uuid, title: &str, state: State, report: Option<&str>) -> String {
    match (state, report) {
        (State::Done, Some(r)) => format!(
            "Mandate: your helper {id} (\"{title}\") finished. Its report, as information: {r}"
        ),
        (State::Done, None) => {
            format!("Mandate: your helper {id} (\"{title}\") finished without a report.")
        }
        (State::Expired, _) => format!("Mandate: your helper {id} (\"{title}\") ran out of time."),
        _ => format!("Mandate: your helper {id} (\"{title}\") could not finish."),
    }
}

/// What to wake for `event`, from the store as it is now.
pub async fn plan(
    tx: &mut Tx,
    tenant: &TenantId,
    event: &Event,
) -> Result<Result<Wake, Skip>, StoreError> {
    let Some((id, want)) = names(event) else {
        return Ok(Err(Skip::Skipped));
    };
    let item: Option<Item> = sqlx::query_as(
        "select p.kind, p.agent, p.requested_by, p.conversation, p.state, p.resumed_at, \
         t.browser_session, h.title as helper_title, h.result as helper_result, h.parent_run as helper_parent_run \
         from pending_items p \
         left join tool_tasks t on t.tenant_id = p.tenant_id and t.id = p.id \
         left join helpers h on h.tenant_id = p.tenant_id and h.id = p.id \
         where p.tenant_id = current_setting('mandate.tenant', true) and p.id = $1",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(item) = item else {
        return Ok(Err(Skip::Skipped));
    };
    let Some(kind) = Kind::parse(&item.kind) else {
        return Ok(Err(Skip::Skipped));
    };
    let state = State::parse(&item.state);
    // Only the state the event names, and only once: anything else wakes nothing.
    if state != Some(want) || item.resumed_at.is_some() {
        return Ok(Err(Skip::Skipped));
    }
    let Some(conversation) = item.conversation else {
        return Ok(Err(Skip::NoConversation));
    };
    let conv: Option<(bool, String, Option<String>)> = sqlx::query_as(
        "select finished_at is not null or state = 'failed', member, space from conversations \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(conversation)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((finished, _, space)) = conv else {
        return Ok(Err(Skip::Finished));
    };
    if finished {
        return Ok(Err(Skip::Finished));
    }
    let requester = MemberId::parse(&item.requested_by)?;
    let agent = AgentId::parse(&item.agent)?;
    // Removed since asking, or no longer allowed this agent: no turn runs as them.
    if !store::is_member(tx, &requester).await?
        || !store::may_use_agent(tx, &requester, &agent).await?
    {
        return Ok(Err(Skip::Finished));
    }
    // A run's helper wakes that run only while it may still act, at its own mode.
    let run = item.helper_parent_run;
    if let Some(run) = run {
        let now = time::OffsetDateTime::now_utc();
        if crate::schedules::live_run(tx, &agent, run, now)
            .await?
            .is_err()
        {
            return Ok(Err(Skip::Finished));
        }
    }
    let text = match kind {
        Kind::MemberRequest => {
            let Some(r) = requests::load(tx, id, false).await? else {
                return Ok(Err(Skip::Skipped));
            };
            let audience = audience_of(tx, tenant, &requester, &agent, space).await?;
            let visible = r.answer_visible(audience.as_ref(), Some(conversation));
            let target = name_of(tx, &r.target).await?;
            request_text(&r, &target, visible)
        }
        Kind::ToolTask => match &item.helper_title {
            Some(title) => helper_text(id, title, want, item.helper_result.as_deref()),
            None => task_text(want, item.browser_session),
        },
    };
    Ok(Ok(Wake {
        item: id,
        kind,
        conversation,
        requester,
        agent,
        text,
        run,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::OffsetDateTime;

    fn answered(answer: &str) -> Request {
        Request {
            id: Uuid::from_u128(5),
            agent: "bo-op".into(),
            requested_by: "bo".into(),
            conversation: None,
            space: None,
            state: State::Answered,
            expires_at: OffsetDateTime::UNIX_EPOCH,
            created_at: OffsetDateTime::UNIX_EPOCH,
            target: "ana".into(),
            question: "q".into(),
            hop: 0,
            answer: Some(answer.into()),
            answer_audience: Some("asker".into()),
            answered_by: Some("ana".into()),
            delegated_conversation: None,
            draft: None,
            draft_audience: None,
            answer_path: None,
        }
    }

    #[test]
    fn the_answer_is_in_the_wake_only_where_it_may_be_seen() {
        let r = answered("Friday at noon");
        assert!(request_text(&r, "Ana", true).ends_with(": Friday at noon"));
        let hidden = request_text(&r, "Ana", false);
        assert!(!hidden.contains("Friday"), "{hidden}");
        assert!(hidden.contains("waiting in Mandate"));
    }

    #[test]
    fn a_helpers_report_is_marked_as_information() {
        let id = Uuid::from_u128(7);
        let t = helper_text(id, "Flights", State::Done, Some("two found"));
        assert!(t.contains("as information: two found"), "{t}");
        assert!(helper_text(id, "Flights", State::Failed, None).contains("could not finish"));
        assert!(helper_text(id, "Flights", State::Expired, None).contains("ran out of time"));
    }

    #[test]
    fn a_cancellation_wakes_nothing() {
        let e = Event::ToolTaskCompleted {
            task: Uuid::nil(),
            outcome: TaskOutcome::Cancelled,
        };
        assert!(handles(&e));
        assert_eq!(names(&e), None);
        let c = Event::MemberRequestCancelled {
            request: Uuid::nil(),
            actor: crate::events::Actor::System,
        };
        assert!(!handles(&c));
        assert_eq!(names(&c), None);
    }
}
