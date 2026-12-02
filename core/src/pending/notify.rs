//! `member-request-notify` (docs/tools.md 5.2): a card on the asked member's DM on every channel
//! in their `approvals.channels`, through each kind's `Deliver::notice`, and email when listed;
//! every later state edits the cards, and a held draft emails them again. No buttons: answering
//! is on the web. It also starts a delegated request's drafting conversation, so SQS retries it
//! while eve is down.
//!
//! Never twice: each card is claimed in `channel_messages` (keyed by the event, installation and
//! member, with `request`), in its own committed transaction, before the provider sees it, as
//! approval cards are. Previews and email never carry the question.
use super::State;
use super::requests::{self, Request};
use crate::api::conversations::Conversations;
use crate::channels::{
    ChannelError, ChannelKind, Deliver, Destination, ExternalId, ExternalUser, Installation,
    MessageRef, Notice, NoticeAt, NoticeState,
};
use crate::events::email::Email;
use crate::events::{self, Envelope, Event, Handler, HandlerError, Source};
use crate::ids::{AgentId, MemberId, TenantId};
use crate::settings::ApprovalChannel;
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use std::sync::Arc;
use time::OffsetDateTime;
use tracing::Instrument;
use url::Url;
use uuid::Uuid;

pub struct RequestNotify {
    store: Store,
    delivers: Vec<Arc<dyn Deliver>>,
    /// The email subscriber, when email is on.
    email: Option<Arc<Email>>,
    /// The web conversations that start delegated drafts, when eve is configured.
    drafts: Option<Arc<Conversations>>,
    web_origin: String,
}

impl RequestNotify {
    pub fn new(
        store: Store,
        delivers: Vec<Arc<dyn Deliver>>,
        email: Option<Arc<Email>>,
        drafts: Option<Arc<Conversations>>,
        web_origin: &str,
    ) -> RequestNotify {
        RequestNotify {
            store,
            delivers,
            email,
            drafts,
            web_origin: web_origin.trim_end_matches('/').to_owned(),
        }
    }

    fn deliver(&self, kind: ChannelKind) -> Option<&Arc<dyn Deliver>> {
        self.delivers.iter().find(|d| d.kind() == kind)
    }
}

fn retryable(e: &ChannelError) -> bool {
    match e {
        ChannelError::Provider(code) => *code == 429 || *code >= 500,
        ChannelError::Unreachable | ChannelError::Credential(_) | ChannelError::Store(_) => true,
        _ => false,
    }
}

/// Whether the member's `approvals.channels` (`None`: the default, every linked channel) lists it.
fn wanted(list: &Option<Vec<ApprovalChannel>>, kind: ChannelKind) -> bool {
    let c = match kind {
        ChannelKind::Slack => ApprovalChannel::Slack,
        ChannelKind::Whatsapp => ApprovalChannel::Whatsapp,
        ChannelKind::Sms => ApprovalChannel::Sms,
        ChannelKind::Web => return false,
    };
    list.as_ref().is_none_or(|l| l.contains(&c))
}

/// The card's state for a request in `s`; `held` when its operator's draft waits for the target.
fn notice_state(s: State, held: bool) -> NoticeState {
    match s {
        State::Waiting => NoticeState::Waiting,
        State::Working if held => NoticeState::Held,
        State::Working => NoticeState::Delegated,
        State::Answered | State::Done => NoticeState::Answered,
        State::Declined | State::Failed => NoticeState::Declined,
        State::Expired => NoticeState::Expired,
        State::Cancelled => NoticeState::Cancelled,
    }
}

/// The live installation of this kind in the tenant, if the org has one.
async fn installation(tx: &mut Tx, kind: ChannelKind) -> Result<Option<Installation>, StoreError> {
    let row: Option<(Uuid, Option<String>, Option<String>, String)> = sqlx::query_as(
        "select id, external_id, agent, current_setting('mandate.tenant', true) \
         from channel_installations \
         where tenant_id = current_setting('mandate.tenant', true) and kind = $1 and disabled_at is null",
    )
    .bind(kind.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    let Some((id, external, agent, tenant)) = row else {
        return Ok(None);
    };
    Ok(Some(Installation {
        tenant: TenantId::parse(&tenant)?,
        id,
        kind,
        external_id: external.and_then(|e| ExternalId::parse(&e).ok()),
        agent: agent.map(|a| AgentId::parse(&a)).transpose()?,
    }))
}

async fn names(tx: &mut Tx, r: &Request) -> Result<(String, String), StoreError> {
    let (requester, agent): (Option<String>, Option<String>) = sqlx::query_as(
        "select (select name from members where tenant_id = current_setting('mandate.tenant', true) and id = $1), \
         (select name from agents where tenant_id = current_setting('mandate.tenant', true) and id = $2)",
    )
    .bind(&r.requested_by)
    .bind(&r.agent)
    .fetch_one(&mut **tx)
    .await?;
    let named = |n: Option<String>, otherwise: &str| {
        n.filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| otherwise.to_owned())
    };
    Ok((
        named(requester, "A teammate"),
        crate::api::agents::display_name(agent),
    ))
}

impl RequestNotify {
    async fn notice(&self, tx: &mut Tx, r: &Request) -> Result<Notice, HandlerError> {
        let (requester, agent) = names(tx, r).await?;
        let state = r.state_at(OffsetDateTime::now_utc());
        let open_url = Url::parse(&format!("{}/requests/{}", self.web_origin, r.id))
            .map_err(|_| HandlerError::Retry("notify: MANDATE_WEB_ORIGIN is not a URL".into()))?;
        Ok(Notice {
            request: r.id,
            state: notice_state(state, r.draft.is_some()),
            requester,
            agent,
            // The question, guarded when it was asked, only while there is something to answer.
            question: state.is_open().then(|| r.question.clone()),
            open_url,
        })
    }

    /// Cards for a new request: one per linked channel the target listed. `Ok(false)` when a
    /// provider was unavailable and the event should be tried again.
    async fn created(
        &self,
        tx: &mut Tx,
        env: &Envelope,
        r: &Request,
    ) -> Result<bool, HandlerError> {
        let target = MemberId::parse(&r.target).map_err(StoreError::from)?;
        let list = crate::settings::approval_channels(tx, &target).await?;
        let links: Vec<(String, String)> = sqlx::query_as(
            "select kind, external_id from channel_identities \
             where tenant_id = current_setting('mandate.tenant', true) and member = $1 order by linked_at",
        )
        .bind(target.as_str())
        .fetch_all(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        let notice = self.notice(tx, r).await?;
        let mut all_sent = true;
        for (kind, external) in links {
            let Ok(kind) = serde_json::from_value::<ChannelKind>(kind.into()) else {
                continue;
            };
            if !wanted(&list, kind) || self.deliver(kind).is_none() {
                continue;
            }
            let (Ok(id), Some(inst)) =
                (ExternalId::parse(&external), installation(tx, kind).await?)
            else {
                continue;
            };
            let to = Destination::Direct {
                to: ExternalUser { kind, id },
            };
            all_sent &= self.post(env, &inst, &to, &target, &notice).await?;
        }
        if let Some(email) = &self.email {
            email.member_request(tx, env, r.id).await?;
        }
        Ok(all_sent)
    }

    /// Claims, sends and records one card. `Ok(false)`: a later retry may still send it.
    async fn post(
        &self,
        env: &Envelope,
        inst: &Installation,
        to: &Destination,
        member: &MemberId,
        notice: &Notice,
    ) -> Result<bool, StoreError> {
        let Some(deliver) = self.deliver(inst.kind) else {
            return Ok(true);
        };
        let id = Uuid::new_v4();
        let mut claim = self.store.begin(&env.tenant).await?;
        // A card for a request settled since would read "waiting" forever: skip it. The share
        // lock holds a transition back until this claim commits.
        let open: Option<i32> = sqlx::query_scalar(
            "select 1 from pending_items where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1 and state in ('waiting', 'working') and expires_at > now() for share",
        )
        .bind(notice.request)
        .fetch_optional(&mut *claim)
        .await?;
        if open.is_none() {
            return Ok(true);
        }
        let claimed = sqlx::query(
            "insert into channel_messages (tenant_id, id, installation, request, member, cause) \
             values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5) on conflict do nothing",
        )
        .bind(id)
        .bind(inst.id)
        .bind(notice.request)
        .bind(member.as_str())
        .bind(env.id)
        .execute(&mut *claim)
        .await?
        .rows_affected()
            == 1;
        claim.commit().await?;
        if !claimed {
            return Ok(true);
        }
        let span = tracing::info_span!(
            "notify.deliver",
            "channel.kind" = inst.kind.as_str(),
            outcome = tracing::field::Empty
        );
        let sent = deliver
            .notice(inst, NoticeAt::Post(to), notice)
            .instrument(span.clone())
            .await;
        span.record(
            "outcome",
            match &sent {
                Ok(_) => "sent",
                Err(e) if retryable(e) => "retry",
                Err(_) => "refused",
            },
        );
        let mut tx = self.store.begin(&env.tenant).await?;
        match sent {
            Ok(msg) => {
                sqlx::query(
                    "update channel_messages set external_ref = $2, sent_at = now() \
                     where tenant_id = current_setting('mandate.tenant', true) and id = $1",
                )
                .bind(id)
                .bind(msg.as_str())
                .execute(&mut *tx)
                .await?;
                let event = Event::NotificationSent {
                    kind: inst.kind,
                    cause: env.id,
                    member: Some(member.clone()),
                    approval: None,
                };
                events::publish(&mut tx, event).await?;
                // A transition that committed while the card was in flight found no card to edit:
                // edit it here. The share lock makes a later one wait until the card is recorded.
                let now = self.since_posted(&mut tx, notice).await?;
                tx.commit().await?;
                if let Some(now) = now {
                    let edited = deliver.notice(inst, NoticeAt::Edit(&msg), &now).await;
                    // ponytail: a failed edit here leaves the card stale until the next state's edit.
                    if let Err(e) = edited {
                        tracing::warn!(error = %e, "request card left unedited");
                    }
                }
                return Ok(true);
            }
            Err(e) if retryable(&e) => {
                sqlx::query(
                    "delete from channel_messages where tenant_id = current_setting('mandate.tenant', true) \
                     and id = $1 and sent_at is null",
                )
                .bind(id)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                return Ok(false);
            }
            // Refused for good: the claim stays, so no retry repeats it.
            Err(e) => tracing::warn!(error = %e, "request card refused by the provider"),
        }
        tx.commit().await?;
        Ok(true)
    }

    /// The card's notice now, if the request's state changed since `posted` was sent.
    async fn since_posted(
        &self,
        tx: &mut Tx,
        posted: &Notice,
    ) -> Result<Option<Notice>, StoreError> {
        sqlx::query(
            "select 1 from pending_items where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1 for share",
        )
        .bind(posted.request)
        .execute(&mut **tx)
        .await?;
        let Some(r) = requests::load(tx, posted.request, false).await? else {
            return Ok(None);
        };
        let state = r.state_at(OffsetDateTime::now_utc());
        let now = notice_state(state, r.draft.is_some());
        if now == posted.state {
            return Ok(None);
        }
        Ok(Some(Notice {
            state: now,
            question: state.is_open().then(|| r.question.clone()),
            ..posted.clone()
        }))
    }

    /// Starts the drafting conversation the delegation committed, while the request is still
    /// `working`; once eve has its note `opened` finds nothing, so a redelivery sends nothing.
    async fn start_draft(
        &self,
        tx: &mut Tx,
        env: &Envelope,
        r: &Request,
    ) -> Result<(), HandlerError> {
        let (Some(conv), Some(draft)) = (&self.drafts, r.delegated_conversation) else {
            return Ok(());
        };
        if r.state_at(OffsetDateTime::now_utc()) != State::Working {
            return Ok(());
        }
        let Some(opened) = Conversations::opened(tx, draft).await? else {
            return Ok(());
        };
        let span = tracing::info_span!("pending.draft_start", outcome = tracing::field::Empty);
        let started = conv
            .start_internal(&env.tenant, &opened)
            .instrument(span.clone())
            .await;
        match started {
            Ok(()) => span.record("outcome", "started"),
            // eve down (or the store): left unstarted for the redelivery.
            Err(e) if e.status().is_server_error() => {
                span.record("outcome", "retry");
                return Err(HandlerError::Retry(format!(
                    "member-request-notify: {}",
                    e.code()
                )));
            }
            // eve refused it: `start_internal` marked the conversation failed.
            Err(_) => span.record("outcome", "refused"),
        };
        Ok(())
    }

    /// Edits every card already sent for the request to its state now.
    async fn edit(&self, tx: &mut Tx, env: &Envelope, r: &Request) -> Result<(), HandlerError> {
        let notice = self.notice(tx, r).await?;
        let rows: Vec<(String, Option<String>, String)> = sqlx::query_as(
            "select i.kind, m.member, m.external_ref from channel_messages m \
             join channel_installations i on i.tenant_id = m.tenant_id and i.id = m.installation \
             where m.tenant_id = current_setting('mandate.tenant', true) and m.request = $1 \
             and m.external_ref is not null and i.disabled_at is null order by m.claimed_at",
        )
        .bind(r.id)
        .fetch_all(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        for (kind, member, external) in rows {
            let (Ok(kind), Ok(msg)) = (
                serde_json::from_value::<ChannelKind>(kind.into()),
                MessageRef::parse(&external),
            ) else {
                continue;
            };
            let (Some(deliver), Some(inst)) = (self.deliver(kind), installation(tx, kind).await?)
            else {
                continue;
            };
            match deliver.notice(&inst, NoticeAt::Edit(&msg), &notice).await {
                Ok(_) => {
                    let member = member
                        .map(|m| MemberId::parse(&m))
                        .transpose()
                        .map_err(StoreError::from)?;
                    let event = Event::NotificationSent {
                        kind,
                        cause: env.id,
                        member,
                        approval: None,
                    };
                    events::publish(tx, event).await?;
                }
                // An edit is the same edit again, so the whole event can retry.
                Err(e) if retryable(&e) => {
                    return Err(HandlerError::Retry(format!("member-request-notify: {e}")));
                }
                Err(e) => tracing::warn!(error = %e, "request card edit refused by the provider"),
            }
        }
        Ok(())
    }
}

#[async_trait]
impl Handler for RequestNotify {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        if env.source != Source::core() {
            return Ok(());
        }
        let (request, created, delegated, held) = match Event::from_envelope(env) {
            Ok(Event::MemberRequestCreated { request, .. }) => (request, true, false, false),
            Ok(Event::MemberRequestDelegated { request, .. }) => (request, false, true, false),
            Ok(Event::MemberRequestHeld { request, .. }) => (request, false, false, true),
            Ok(
                Event::MemberRequestAnswered { request, .. }
                | Event::MemberRequestDeclined { request, .. }
                | Event::MemberRequestExpired { request }
                | Event::MemberRequestCancelled { request, .. },
            ) => (request, false, false, false),
            _ => return Ok(()),
        };
        let Some(r) = requests::load(tx, request, false).await? else {
            return Ok(());
        };
        if delegated {
            self.start_draft(tx, env, &r).await?;
        }
        if !created {
            self.edit(tx, env, &r).await?;
            // A held draft waits for the asked member: email says so too, only while it waits.
            if let (true, Some(email)) = (held, &self.email) {
                email.member_request_held(tx, env, r.id).await?;
            }
            return Ok(());
        }
        if !r.state_at(OffsetDateTime::now_utc()).is_open() {
            return Ok(());
        }
        if !self.created(tx, env, &r).await? {
            return Err(HandlerError::Retry(
                "member-request-notify: a provider is unavailable".into(),
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_channels_choose_the_kinds() {
        assert!(wanted(&None, ChannelKind::Slack));
        assert!(!wanted(&None, ChannelKind::Web));
        let email_only = Some(vec![ApprovalChannel::Email]);
        assert!(!wanted(&email_only, ChannelKind::Slack));
    }

    #[test]
    fn a_delegated_request_reads_as_drafting_until_its_draft_is_held() {
        assert_eq!(notice_state(State::Working, false), NoticeState::Delegated);
        assert_eq!(notice_state(State::Working, true), NoticeState::Held);
        // Settled, a cleared draft no longer matters.
        assert_eq!(notice_state(State::Expired, true), NoticeState::Expired);
        assert_eq!(
            notice_state(State::Cancelled, false),
            NoticeState::Cancelled
        );
    }
}
