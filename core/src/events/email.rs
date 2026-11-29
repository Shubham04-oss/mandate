//! The `email` subscriber: turns events into emails. Today one: `approval.requested.v1` tells
//! everyone who may decide it, through the same rule the approve and deny endpoints use.
//!
//! Never twice: each email is claimed in `email_sends`, in its own committed transaction, before
//! SES sees it. A redelivered event finds the claim and skips; a send that can succeed later
//! (throttling, an outage) releases its claim and the event retries; a send SES rejects for good
//! keeps its claim and the others go on; a crash between SES and our commit leaves the claim, so
//! that one email is not retried. Addresses reach only SES, never an event, log or span.
use super::{EmailTemplate, Envelope, Event, Handler, HandlerError, Source, publish};
use crate::api::approvals::{self, Decider};
use crate::email::templates::Templates;
use crate::email::{Mail, MailError, Mailer, Names, address_hash, expires_in};
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use std::sync::Arc;
use time::OffsetDateTime;
use tracing::Instrument;
use uuid::Uuid;

/// The templates the subscriber sends and the placeholders it fills in each; the core refuses
/// to start if a built template needs anything else.
pub const TEMPLATES: &[(&str, &[&str])] = &[
    (
        "approval-requested",
        &[
            "email",
            "requester",
            "agent",
            "agent_inline",
            "organization",
            "url",
            "expires_in",
        ],
    ),
    // Who asked and the link only: the question shows after sign-in, as an approval's call does.
    (
        "member-request",
        &[
            "email",
            "requester",
            "agent",
            "organization",
            "url",
            "expires_in",
        ],
    ),
];

pub struct Email {
    store: Store,
    templates: Arc<Templates>,
    mailer: Arc<dyn Mailer>,
    names: Arc<dyn Names>,
    /// `MANDATE_WEB_ORIGIN`, e.g. `https://app.oryxa.in`: every link points into the app.
    web_origin: String,
}

impl Email {
    pub fn new(
        store: Store,
        templates: Arc<Templates>,
        mailer: Arc<dyn Mailer>,
        names: Arc<dyn Names>,
        web_origin: &str,
    ) -> Email {
        Email {
            store,
            templates,
            mailer,
            names,
            web_origin: web_origin.trim_end_matches('/').to_owned(),
        }
    }
}

fn retry(e: impl std::fmt::Display) -> HandlerError {
    HandlerError::Retry(format!("email: {e}"))
}

#[async_trait]
impl Handler for Email {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        if env.source != Source::core() {
            return Ok(());
        }
        match Event::from_envelope(env) {
            Ok(Event::ApprovalRequested { approval, .. }) => {
                self.approval_requested(tx, env, approval).await
            }
            // Data that doesn't decode won't decode on a retry either.
            _ => Ok(()),
        }
    }
}

/// The subscriber shared with `member-request-notify`, which sends its email through it.
#[async_trait]
impl Handler for Arc<Email> {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        self.as_ref().handle(tx, env).await
    }
}

/// What a member-request email needs: the asked member and their address, who asked, through
/// which agent, its expiry and the organization.
type RequestRow = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    OffsetDateTime,
    String,
);

type NamesRow = (
    String,
    OffsetDateTime,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    Option<String>,
    String,
);

/// Who to email: every decider but the one who asked, who knows already and still sees it in the
/// app. Empty when the requester is the only decider, as when they ask their own agent.
fn recipients(deciders: Vec<Decider>, requested_by: &str) -> Vec<Decider> {
    deciders
        .into_iter()
        .filter(|d| d.member.as_str() != requested_by)
        .collect()
}

fn nonempty(s: Option<String>) -> Option<String> {
    s.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

/// The agent as it starts a sentence and as it reads inside one. Its own name when it has one;
/// otherwise who it belongs to, from the reader's side: a personal agent is decided only by its
/// owner, so it is "your agent"; a team agent goes to the team.
fn agent_names(name: Option<String>, kind: &str, team: Option<String>) -> (String, String) {
    if let Some(n) = name {
        return (n.clone(), n);
    }
    let inline = match (kind, team) {
        ("team", Some(t)) => format!("the {t} team's agent"),
        ("team", None) => "your team's agent".to_owned(),
        _ => "your agent".to_owned(),
    };
    let mut start = inline.clone();
    if let Some(first) = start.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    (start, inline)
}

impl Email {
    /// `member_request.created.v1` (for `member-request-notify`): tells the asked member, when
    /// `email` is in their `approvals.channels`, who asked and where to answer; never the question.
    pub async fn member_request(
        &self,
        tx: &mut Tx,
        env: &Envelope,
        request: Uuid,
    ) -> Result<(), HandlerError> {
        let now = OffsetDateTime::now_utc();
        let row: Option<RequestRow> = sqlx::query_as(
            "select r.target, m.email, req.name, g.name, p.expires_at, t.workos_org_id \
             from pending_items p \
             join member_requests r on r.tenant_id = p.tenant_id and r.id = p.id \
             join members m on m.tenant_id = p.tenant_id and m.id = r.target \
             join tenants t on t.id = p.tenant_id \
             left join members req on req.tenant_id = p.tenant_id and req.id = p.requested_by \
             left join agents g on g.tenant_id = p.tenant_id and g.id = p.agent \
             where p.tenant_id = current_setting('mandate.tenant', true) and p.id = $1 \
             and p.state in ('waiting', 'working') and p.expires_at > $2",
        )
        .bind(request)
        .bind(now)
        .fetch_optional(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        // Settled, gone, or nobody to write to: nothing to say.
        let Some((target, Some(email), requester, agent, expires_at, workos_org)) = row else {
            return Ok(());
        };
        let target = crate::ids::MemberId::parse(&target).map_err(StoreError::from)?;
        let channels = crate::channels::notify::approval_channels(tx, &target).await?;
        if channels.is_some_and(|c| !c.contains(&crate::settings::ApprovalChannel::Email)) {
            return Ok(());
        }
        let suppressed: bool = sqlx::query_scalar(
            "select exists (select 1 from email_suppressions where address_hash = $1)",
        )
        .bind(address_hash(&email))
        .fetch_one(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        if suppressed {
            return Ok(());
        }
        let organization = self.names.organization(&workos_org).await.map_err(retry)?;
        let named = |n: Option<String>, otherwise: &str| {
            n.filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| otherwise.to_owned())
        };
        let requester = named(requester, "A teammate");
        let agent = named(agent, "their agent");
        let url = format!("{}/requests/{request}", self.web_origin);
        let expires = expires_in(expires_at - now);
        let template = self
            .templates
            .get("member-request")
            .ok_or_else(|| retry("member-request template not loaded"))?;
        let filled = template
            .fill(&[
                ("email", &email),
                ("requester", &requester),
                ("agent", &agent),
                ("organization", &organization),
                ("url", &url),
                ("expires_in", &expires),
            ])
            .map_err(retry)?;
        let mail = Mail {
            to: email,
            subject: filled.subject,
            html: filled.html,
            text: filled.text,
            tags: vec![
                ("tenant", env.tenant.as_str().to_owned()),
                ("member", target.as_str().to_owned()),
                ("event", env.id.to_string()),
                ("template", EmailTemplate::MemberRequest.as_str().to_owned()),
            ],
        };
        self.send_once(env, &target, EmailTemplate::MemberRequest, &mail)
            .await
    }

    async fn approval_requested(
        &self,
        tx: &mut Tx,
        env: &Envelope,
        approval: Uuid,
    ) -> Result<(), HandlerError> {
        let now = OffsetDateTime::now_utc();
        let deciders = approvals::deciders(tx, approval, now).await?;
        if deciders.is_empty() {
            return Ok(());
        }
        let row: NamesRow = sqlx::query_as(
            "select a.requested_by, a.expires_at, req.name, req.workos_user_id, g.name, g.kind, team.name, \
             t.workos_org_id from approvals a \
             join agents g on g.tenant_id = a.tenant_id and g.id = a.agent \
             join tenants t on t.id = a.tenant_id \
             left join members req on req.tenant_id = a.tenant_id and req.id = a.requested_by \
             left join teams team on team.tenant_id = a.tenant_id and team.id = g.owner_team \
             where a.tenant_id = current_setting('mandate.tenant', true) and a.id = $1",
        )
        .bind(approval)
        .fetch_one(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        let (
            requested_by,
            expires_at,
            requester,
            requester_workos,
            agent_name,
            kind,
            team,
            workos_org,
        ) = row;
        let deciders = recipients(deciders, &requested_by);
        if deciders.is_empty() {
            return Ok(());
        }
        let organization = self.names.organization(&workos_org).await.map_err(retry)?;
        let suppressed: Vec<Vec<u8>> = sqlx::query_scalar(
            "select address_hash from email_suppressions where address_hash = any($1)",
        )
        .bind(
            deciders
                .iter()
                .map(|d| address_hash(&d.email))
                .collect::<Vec<_>>(),
        )
        .fetch_all(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        let requester = match nonempty(requester) {
            Some(n) => n,
            None => match requester_workos {
                Some(u) => self.names.person(&u).await,
                None => None,
            }
            // Only ever the start of a sentence in the template.
            .unwrap_or_else(|| "A teammate".to_owned()),
        };
        let (agent, agent_inline) = agent_names(nonempty(agent_name), &kind, nonempty(team));
        let url = format!("{}/approvals", self.web_origin);
        let expires = expires_in(expires_at - now);
        let template = self
            .templates
            .get("approval-requested")
            .ok_or_else(|| retry("approval-requested template not loaded"))?;
        for d in deciders {
            if suppressed.contains(&address_hash(&d.email)) {
                continue;
            }
            // A decider who took `email` off their `approvals.channels` gets cards only.
            let channels = crate::channels::notify::approval_channels(tx, &d.member).await?;
            if channels.is_some_and(|c| !c.contains(&crate::settings::ApprovalChannel::Email)) {
                continue;
            }
            let filled = template
                .fill(&[
                    ("email", &d.email),
                    ("requester", &requester),
                    ("agent", &agent),
                    ("agent_inline", &agent_inline),
                    ("organization", &organization),
                    ("url", &url),
                    ("expires_in", &expires),
                ])
                .map_err(retry)?;
            let mail = Mail {
                to: d.email,
                subject: filled.subject,
                html: filled.html,
                text: filled.text,
                tags: vec![
                    ("tenant", env.tenant.as_str().to_owned()),
                    ("member", d.member.as_str().to_owned()),
                    ("event", env.id.to_string()),
                    (
                        "template",
                        EmailTemplate::ApprovalRequested.as_str().to_owned(),
                    ),
                ],
            };
            self.send_once(env, &d.member, EmailTemplate::ApprovalRequested, &mail)
                .await?;
        }
        Ok(())
    }

    /// Claims, sends and records one email. `Ok` also when an earlier delivery already claimed it.
    async fn send_once(
        &self,
        env: &Envelope,
        member: &crate::ids::MemberId,
        template: EmailTemplate,
        mail: &Mail,
    ) -> Result<(), HandlerError> {
        let mut claim = self.store.begin(&env.tenant).await?;
        let claimed = sqlx::query(
            "insert into email_sends (tenant_id, event_id, member_id, template) \
             values (current_setting('mandate.tenant'), $1, $2, $3) on conflict do nothing",
        )
        .bind(env.id)
        .bind(member.as_str())
        .bind(template.as_str())
        .execute(&mut *claim)
        .await
        .map_err(StoreError::from)?
        .rows_affected()
            == 1;
        claim.commit().await.map_err(StoreError::from)?;
        if !claimed {
            return Ok(());
        }
        // Keys the telemetry collector allows (infra/envs/dev/ecs.tf); never the address.
        let span = tracing::info_span!(
            "email.send",
            "tenant.id" = env.tenant.as_str(),
            "event.id" = %env.id,
            "email.template" = template.as_str()
        );
        match self.mailer.send(mail).instrument(span).await {
            Ok(()) => {}
            // Final for this address: keep the claim and go on, so one bad address neither holds
            // up the organization's queue nor costs the next decider their email.
            Err(MailError::Rejected(code)) => {
                tracing::warn!(event_id = %env.id, member_id = member.as_str(), %code, "email rejected");
                return Ok(());
            }
            Err(e @ MailError::Retryable(_)) => {
                self.release(env, member).await?;
                return Err(retry(e));
            }
        }
        if let Err(e) = self.record_sent(env, member, template).await {
            // Already sent; only the record and `email.sent.v1` are missing.
            tracing::warn!(event_id = %env.id, error = %e, "email sent but not recorded");
        }
        Ok(())
    }

    async fn release(
        &self,
        env: &Envelope,
        member: &crate::ids::MemberId,
    ) -> Result<(), StoreError> {
        let mut tx = self.store.begin(&env.tenant).await?;
        sqlx::query(
            "delete from email_sends where event_id = $1 and member_id = $2 and sent_at is null",
        )
        .bind(env.id)
        .bind(member.as_str())
        .execute(&mut *tx)
        .await?;
        Ok(tx.commit().await?)
    }

    async fn record_sent(
        &self,
        env: &Envelope,
        member: &crate::ids::MemberId,
        template: EmailTemplate,
    ) -> Result<(), StoreError> {
        let mut tx = self.store.begin(&env.tenant).await?;
        sqlx::query(
            "update email_sends set sent_at = now() where event_id = $1 and member_id = $2",
        )
        .bind(env.id)
        .bind(member.as_str())
        .execute(&mut *tx)
        .await?;
        publish(
            &mut tx,
            Event::EmailSent {
                member: member.clone(),
                template,
                cause: env.id,
            },
        )
        .await?;
        Ok(tx.commit().await?)
    }
}

#[cfg(test)]
mod tests {
    use super::{Decider, agent_names, recipients};
    use crate::ids::MemberId;

    #[test]
    fn the_requester_is_left_out_and_the_other_deciders_kept() {
        let d = |m: &str| Decider {
            member: MemberId::parse(m).unwrap(),
            email: format!("{m}@example.com"),
        };
        let ids = |v: Vec<Decider>| {
            v.into_iter()
                .map(|d| d.member.as_str().to_owned())
                .collect::<Vec<_>>()
        };
        assert!(recipients(vec![d("ann")], "ann").is_empty());
        assert_eq!(
            ids(recipients(vec![d("ann"), d("cy"), d("dee")], "cy")),
            ["ann", "dee"]
        );
        assert_eq!(ids(recipients(vec![d("cy")], "bob")), ["cy"]);
    }

    #[test]
    fn an_agent_reads_right_at_the_start_of_a_sentence_and_inside_one() {
        let n = |name: Option<&str>, kind, team: Option<&str>| {
            agent_names(name.map(Into::into), kind, team.map(Into::into))
        };
        assert_eq!(
            n(Some("Research agent"), "team", Some("eng")),
            ("Research agent".into(), "Research agent".into())
        );
        assert_eq!(
            n(None, "personal", None),
            ("Your agent".into(), "your agent".into())
        );
        assert_eq!(
            n(None, "team", Some("Growth")),
            (
                "The Growth team's agent".into(),
                "the Growth team's agent".into()
            )
        );
        assert_eq!(
            n(None, "team", None),
            ("Your team's agent".into(), "your team's agent".into())
        );
    }
}
