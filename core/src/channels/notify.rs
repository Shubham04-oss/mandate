//! The `approval-notify` and `card-update` subscribers (docs/channels.md, sections 8 and 10.3):
//! one approval, rendered on every channel its deciders linked, through each kind's `Deliver`.
//!
//! Never twice: each card is claimed in `channel_messages` (keyed by the event, installation and
//! member), in its own committed transaction, before the provider sees it. A redelivered event
//! finds the claim and skips; a send that can succeed later releases its claim and the event
//! retries; one the provider refuses for good keeps its claim. Provider ids reach only the
//! provider, never an event, log or span.
use super::{
    Button, Card, CardDetail, CardState, ChannelError, ChannelKind, Deliver, Destination,
    ExternalId, ExternalUser, Installation, MessageRef, ThreadKey,
};
use crate::api::approvals::{self, State};
use crate::channels::decision::{DecisionKey, DecisionToken};
use crate::events::{self, Decision, Envelope, Event, Handler, HandlerError, Source};
use crate::guard::{Guard, screen};
use crate::ids::{AgentId, MemberId, SpaceId, TenantId};
use crate::settings::{ApprovalChannel, ThreadCards};
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use std::sync::Arc;
use time::OffsetDateTime;
use tracing::Instrument;
use url::Url;
use uuid::Uuid;

/// An arguments summary longer than this is cut: a card is a prompt to look, not the record.
const SUMMARY_CHARS: usize = 300;

/// What both subscribers need: the store, every registered `Deliver`, the output guard for the
/// arguments summary, the decision key for buttons, and the web origin for links.
pub struct Cards {
    store: Store,
    delivers: Vec<Arc<dyn Deliver>>,
    guard: Arc<dyn Guard>,
    key: DecisionKey,
    web_origin: String,
}

impl Cards {
    pub fn new(
        store: Store,
        delivers: Vec<Arc<dyn Deliver>>,
        guard: Arc<dyn Guard>,
        key: DecisionKey,
        web_origin: &str,
    ) -> Arc<Cards> {
        Arc::new(Cards {
            store,
            delivers,
            guard,
            key,
            web_origin: web_origin.trim_end_matches('/').to_owned(),
        })
    }

    fn deliver(&self, kind: ChannelKind) -> Option<&Arc<dyn Deliver>> {
        self.delivers.iter().find(|d| d.kind() == kind)
    }

    fn open_url(&self, approval: Uuid) -> Result<Url, HandlerError> {
        Url::parse(&format!("{}/approvals/{approval}", self.web_origin))
            .map_err(|_| HandlerError::Retry("notify: MANDATE_WEB_ORIGIN is not a URL".into()))
    }
}

/// The `approval-notify` consumer of `approval.requested.v1`.
pub struct ApprovalNotify(pub Arc<Cards>);

/// The `card-update` consumer of `approval.decided.v1` and `approval.expired.v1`.
pub struct CardUpdate(pub Arc<Cards>);

fn retryable(e: &ChannelError) -> bool {
    match e {
        ChannelError::Provider(code) => *code == 429 || *code >= 500,
        ChannelError::Unreachable | ChannelError::Credential(_) | ChannelError::Store(_) => true,
        _ => false,
    }
}

/// One card to post: where, to whom (`None` for a thread status card), with what.
struct Post {
    inst: Installation,
    to: Destination,
    member: Option<MemberId>,
    card: Card,
}

/// The approval as a card, pending, with no buttons and no detail yet.
struct Base {
    approval: Uuid,
    requester: String,
    agent_name: String,
    expires_at: OffsetDateTime,
    open_url: Url,
}

impl Base {
    fn card(&self, state: CardState, detail: Option<CardDetail>, buttons: Vec<Button>) -> Card {
        Card {
            approval: self.approval,
            state,
            requester: self.requester.clone(),
            agent: self.agent_name.clone(),
            detail,
            expires_at: self.expires_at,
            open_url: self.open_url.clone(),
            buttons,
        }
    }
}

async fn base(tx: &mut Tx, cards: &Cards, a: &approvals::Approval) -> Result<Base, HandlerError> {
    let (requester, agent): (Option<String>, Option<String>) = sqlx::query_as(
        "select (select name from members where tenant_id = current_setting('mandate.tenant', true) and id = $1), \
         (select name from agents where tenant_id = current_setting('mandate.tenant', true) and id = $2)",
    )
    .bind(a.requested_by.as_str())
    .bind(a.agent.as_str())
    .fetch_one(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    let named = |n: Option<String>, otherwise: &str| {
        n.filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| otherwise.to_owned())
    };
    Ok(Base {
        approval: a.id,
        requester: named(requester, "A teammate"),
        agent_name: crate::api::agents::display_name(agent),
        expires_at: a.expires_at,
        open_url: cards.open_url(a.id)?,
    })
}

/// The live installation of this kind in the tenant, if the org has one.
async fn installation(tx: &mut Tx, kind: ChannelKind) -> Result<Option<Installation>, StoreError> {
    let row: Option<(Uuid, Option<String>, Option<String>)> = sqlx::query_as(
        "select id, external_id, agent from channel_installations \
         where tenant_id = current_setting('mandate.tenant', true) and kind = $1 and disabled_at is null",
    )
    .bind(kind.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    let Some((id, external, agent)) = row else {
        return Ok(None);
    };
    let tenant: String = sqlx::query_scalar("select current_setting('mandate.tenant', true)")
        .fetch_one(&mut **tx)
        .await?;
    Ok(Some(Installation {
        tenant: TenantId::parse(&tenant)?,
        id,
        kind,
        external_id: external.and_then(|e| ExternalId::parse(&e).ok()),
        agent: agent.map(|a| AgentId::parse(&a)).transpose()?,
    }))
}

/// A member's `approvals.channels`; `None` when they never set it (every linked channel, then
/// email). A stored value that does not parse reads as the default.
pub async fn approval_channels(
    tx: &mut Tx,
    member: &MemberId,
) -> Result<Option<Vec<ApprovalChannel>>, StoreError> {
    crate::settings::approval_channels(tx, member).await
}

/// `approvals.thread_cards` for this space, else the org's, else the default.
async fn thread_cards(tx: &mut Tx, space: &SpaceId) -> Result<ThreadCards, StoreError> {
    crate::settings::thread_cards(tx, Some(space)).await
}

fn wanted(list: &Option<Vec<ApprovalChannel>>, kind: ChannelKind) -> bool {
    let c = match kind {
        ChannelKind::Slack => ApprovalChannel::Slack,
        ChannelKind::Whatsapp => ApprovalChannel::Whatsapp,
        ChannelKind::Sms => ApprovalChannel::Sms,
        ChannelKind::Web => return false,
    };
    list.as_ref().is_none_or(|l| l.contains(&c))
}

/// Where the asking conversation lives on a channel: its installation's kind, thread, space,
/// the space's kind and who started it.
struct Thread {
    kind: ChannelKind,
    key: ThreadKey,
    space: SpaceId,
    direct: bool,
    starter: MemberId,
}

async fn asking_thread(tx: &mut Tx, conversation: &str) -> Result<Option<Thread>, StoreError> {
    let Ok(id) = Uuid::parse_str(conversation) else {
        return Ok(None);
    };
    let row: Option<(String, String, String, String, String)> = sqlx::query_as(
        "select c.channel, t.thread_key, s.id, s.kind, c.member from conversations c \
         join channel_threads t on t.tenant_id = c.tenant_id and t.id = c.thread \
         join channel_spaces s on s.tenant_id = c.tenant_id and s.id = t.space \
         where c.tenant_id = current_setting('mandate.tenant', true) and c.id = $1",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((channel, key, space, kind, starter)) = row else {
        return Ok(None);
    };
    let Ok(kind_) = serde_json::from_value(serde_json::Value::String(channel)) else {
        return Ok(None);
    };
    let Ok(key) = ThreadKey::parse(&key) else {
        return Ok(None);
    };
    Ok(Some(Thread {
        kind: kind_,
        key,
        space: SpaceId::parse(&space)?,
        direct: kind == "direct",
        starter: MemberId::parse(&starter)?,
    }))
}

impl Cards {
    /// The guarded arguments summary for a decider's own card; `None` if the guard blocks it.
    async fn detail(&self, a: &approvals::Approval) -> Option<CardDetail> {
        let mut summary: String = a.args.to_string().chars().take(SUMMARY_CHARS).collect();
        if a.args.to_string().chars().count() > SUMMARY_CHARS {
            summary.push('…');
        }
        // A masked summary shows only the masked copy.
        let masked = screen(self.guard.as_ref(), &summary).await.ok()?;
        Some(CardDetail {
            tool: a.tool.to_string(),
            masked: masked.is_some(),
            args_summary: masked.unwrap_or(summary),
        })
    }

    fn buttons(
        &self,
        tenant: &TenantId,
        b: &Base,
        kind: ChannelKind,
        recipient: &MemberId,
    ) -> Result<Vec<Button>, HandlerError> {
        // SMS has no buttons: its card links to the web.
        if kind == ChannelKind::Sms {
            return Ok(vec![]);
        }
        [Decision::Approved, Decision::Denied]
            .into_iter()
            .map(|decision| {
                let t = DecisionToken {
                    approval: b.approval,
                    decision,
                    recipient: Some(recipient.clone()),
                    expires_at: b.expires_at.unix_timestamp(),
                };
                let token = self
                    .key
                    .sign(tenant, &t)
                    .map_err(|e| HandlerError::Retry(format!("notify: {e}")))?;
                Ok(Button { decision, token })
            })
            .collect()
    }

    /// Every card an `approval.requested.v1` asks for.
    async fn plan(
        &self,
        tx: &mut Tx,
        tenant: &TenantId,
        approval: Uuid,
    ) -> Result<Vec<Post>, HandlerError> {
        let now = OffsetDateTime::now_utc();
        let Some(a) = approvals::load(tx, approval, now).await? else {
            return Ok(vec![]);
        };
        if a.state != State::Pending {
            return Ok(vec![]);
        }
        let b = base(tx, self, &a).await?;
        let deciders = approvals::decider_members(tx, approval, now).await?;
        let mut posts = Vec::new();
        let mut detail = None;
        let mut own_dm = None;
        if let Some(t) = match &a.conversation {
            Some(c) => asking_thread(tx, c).await?,
            None => None,
        } && self.deliver(t.kind).is_some()
            && let Some(inst) = installation(tx, t.kind).await?
        {
            let to = Destination::Thread {
                thread: t.key.clone(),
                space: t.space.clone(),
            };
            if t.direct && deciders.contains(&t.starter) {
                // The decider's own DM: the thread card is their card, whatever the setting.
                detail = self.detail(&a).await;
                let buttons = self.buttons(tenant, &b, t.kind, &t.starter)?;
                let card = b.card(CardState::Pending, detail.clone(), buttons);
                own_dm = Some((t.starter.clone(), t.kind));
                posts.push(Post {
                    inst,
                    to,
                    member: Some(t.starter.clone()),
                    card,
                });
            } else if thread_cards(tx, &t.space).await? == ThreadCards::Status {
                // Shared threads show who asked and that it waits: no tool, no arguments, no buttons.
                posts.push(Post {
                    inst,
                    to,
                    member: None,
                    card: b.card(CardState::Pending, None, vec![]),
                });
            }
        }
        for d in deciders {
            let list = approval_channels(tx, &d).await?;
            let links: Vec<(String, String)> = sqlx::query_as(
                "select kind, external_id from channel_identities \
                 where tenant_id = current_setting('mandate.tenant', true) and member = $1 order by linked_at",
            )
            .bind(d.as_str())
            .fetch_all(&mut **tx)
            .await
            .map_err(StoreError::from)?;
            for (kind, external) in links {
                let Ok(kind) = serde_json::from_value::<ChannelKind>(kind.into()) else {
                    continue;
                };
                if !wanted(&list, kind)
                    || self.deliver(kind).is_none()
                    || own_dm.as_ref() == Some(&(d.clone(), kind))
                {
                    continue;
                }
                let (Ok(id), Some(inst)) =
                    (ExternalId::parse(&external), installation(tx, kind).await?)
                else {
                    continue;
                };
                if detail.is_none() {
                    detail = self.detail(&a).await;
                }
                let buttons = self.buttons(tenant, &b, kind, &d)?;
                posts.push(Post {
                    inst,
                    to: Destination::Direct {
                        to: ExternalUser { kind, id },
                    },
                    member: Some(d.clone()),
                    card: b.card(CardState::Pending, detail.clone(), buttons),
                });
            }
        }
        Ok(posts)
    }

    /// Claims, sends and records one card. `Ok(false)`: a later retry may still send it.
    async fn post(&self, env: &Envelope, p: &Post) -> Result<bool, StoreError> {
        let Some(deliver) = self.deliver(p.inst.kind) else {
            return Ok(true);
        };
        let id = Uuid::new_v4();
        let mut claim = self.store.begin(&env.tenant).await?;
        // A card for an approval decided since `plan` would read "pending" forever: skip it. The
        // share lock holds a decision back until this claim commits.
        // ponytail: a decision landing while the provider takes the card is not edited onto it
        // (`card-update` only sees cards already sent).
        let pending: Option<i32> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "select 1 from approvals a where a.tenant_id = current_setting('mandate.tenant', true) \
             and a.id = $1 and {} and a.expires_at > $2 for share",
            approvals::PENDING
        )))
        .bind(p.card.approval)
        .bind(OffsetDateTime::now_utc())
        .fetch_optional(&mut *claim)
        .await?;
        if pending.is_none() {
            return Ok(true);
        }
        let claimed = sqlx::query(
            "insert into channel_messages (tenant_id, id, installation, approval, member, cause) \
             values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5) on conflict do nothing",
        )
        .bind(id)
        .bind(p.inst.id)
        .bind(p.card.approval)
        .bind(p.member.as_ref().map(MemberId::as_str))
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
            "channel.kind" = p.inst.kind.as_str(),
            outcome = tracing::field::Empty
        );
        let sent = deliver
            .post(&p.inst, &p.to, &p.card)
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
                events::publish(
                    &mut tx,
                    Event::NotificationSent {
                        kind: p.inst.kind,
                        cause: env.id,
                        member: p.member.clone(),
                        approval: Some(p.card.approval),
                    },
                )
                .await?;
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
            Err(e) => tracing::warn!(error = %e, "approval card refused by the provider"),
        }
        tx.commit().await?;
        Ok(true)
    }
}

#[async_trait]
impl Handler for ApprovalNotify {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        if env.source != Source::core() {
            return Ok(());
        }
        let Ok(Event::ApprovalRequested { approval, .. }) = Event::from_envelope(env) else {
            return Ok(());
        };
        let posts = self.0.plan(tx, &env.tenant, approval).await?;
        let mut again = false;
        for p in &posts {
            again |= !self.0.post(env, p).await?;
        }
        if again {
            return Err(HandlerError::Retry(
                "notify: a provider is unavailable".into(),
            ));
        }
        Ok(())
    }
}

#[async_trait]
impl Handler for CardUpdate {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        if env.source != Source::core() {
            return Ok(());
        }
        let (approval, decided) = match Event::from_envelope(env) {
            Ok(Event::ApprovalDecided {
                approval,
                decision,
                by,
                via,
            }) => (approval, Some((decision, by, via))),
            Ok(Event::ApprovalExpired { approval }) => (approval, None),
            _ => return Ok(()),
        };
        let cards = &self.0;
        let Some(a) = approvals::load(tx, approval, OffsetDateTime::now_utc()).await? else {
            return Ok(());
        };
        let b = base(tx, cards, &a).await?;
        let state = match decided {
            Some((decision, by, via)) => {
                let name: Option<String> = sqlx::query_scalar(
                    "select name from members where tenant_id = current_setting('mandate.tenant', true) and id = $1",
                )
                .bind(by.as_str())
                .fetch_optional(&mut **tx)
                .await
                .map_err(StoreError::from)?
                .flatten();
                let by = name
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or_else(|| "a teammate".into());
                let via = via.unwrap_or(ChannelKind::Web);
                match decision {
                    Decision::Approved => CardState::Approved { by, via },
                    Decision::Denied => CardState::Denied { by, via },
                }
            }
            None => CardState::Expired,
        };
        let card = b.card(state, None, vec![]);
        let rows: Vec<(String, Option<String>, String)> = sqlx::query_as(
            "select i.kind, m.member, m.external_ref from channel_messages m \
             join channel_installations i on i.tenant_id = m.tenant_id and i.id = m.installation \
             where m.tenant_id = current_setting('mandate.tenant', true) and m.approval = $1 \
             and m.external_ref is not null and i.disabled_at is null order by m.claimed_at",
        )
        .bind(approval)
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
            let (Some(deliver), Some(inst)) = (cards.deliver(kind), installation(tx, kind).await?)
            else {
                continue;
            };
            match deliver.update(&inst, &msg, &card).await {
                Ok(()) => {
                    events::publish(
                        tx,
                        Event::NotificationSent {
                            kind,
                            cause: env.id,
                            member: member
                                .map(|m| MemberId::parse(&m))
                                .transpose()
                                .map_err(StoreError::from)?,
                            approval: Some(approval),
                        },
                    )
                    .await?;
                }
                // An edit is the same edit again, so the whole event can retry.
                Err(e) if retryable(&e) => {
                    return Err(HandlerError::Retry(format!("card-update: {e}")));
                }
                Err(e) => tracing::warn!(error = %e, "approval card edit refused by the provider"),
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_channels_filter_kinds() {
        assert!(wanted(&None, ChannelKind::Slack));
        assert!(!wanted(&None, ChannelKind::Web));
        let only_sms = Some(vec![ApprovalChannel::Sms, ApprovalChannel::Email]);
        assert!(wanted(&only_sms, ChannelKind::Sms));
        assert!(!wanted(&only_sms, ChannelKind::Slack));
        assert!(!wanted(&Some(vec![]), ChannelKind::Whatsapp));
    }

    #[test]
    fn only_outages_retry() {
        assert!(retryable(&ChannelError::Provider(503)));
        assert!(retryable(&ChannelError::Provider(429)));
        assert!(retryable(&ChannelError::Unreachable));
        assert!(!retryable(&ChannelError::Provider(400)));
        assert!(!retryable(&ChannelError::Refused));
        assert!(!retryable(&ChannelError::NotInstalled));
    }
}
