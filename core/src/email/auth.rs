//! Auth and invitation emails: a sign-in code, an email verification code, a password reset link
//! and an invitation, sent from WorkOS's own events now that WorkOS sends none. This loop is those
//! events' subscriber, as directory sync is for `dsync.*`: it reads them after a stored cursor,
//! fetches the code, link or invitation from WorkOS by id at send time, and sends it through SES.
//!
//! Never twice: each email is claimed by WorkOS event id, in its own committed transaction,
//! before SES sees it, with the same release rules as `events::email`. Codes, links, tokens and
//! addresses are never stored, logged or put in an event or span; only ids are.
//!
//! Sign-up codes are Mandate's own (ORY-291): nothing reaches WorkOS until one is verified. The
//! loop also sends those, from the `sign_ups` rows waiting for one, keeping only each code's hash.
use super::templates::Templates;
use super::{Mail, MailError, Mailer, Names, address_hash, expires_in};
use crate::api::ratelimit;
use crate::store::{Store, StoreError};
use async_trait::async_trait;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tracing::Instrument;
use uuid::Uuid;

/// The WorkOS event types the loop reads.
pub const EVENTS: [&str; 5] = [
    "magic_auth.created",
    "email_verification.created",
    "password_reset.created",
    "invitation.created",
    "invitation.resent",
];

/// The templates the loop sends and the placeholders it fills in each.
pub const TEMPLATES: &[(&str, &[&str])] = &[
    ("sign-in-code", &["email", "code", "expires_in"]),
    ("verify-email", &["email", "code", "expires_in"]),
    ("reset-password", &["email", "url", "expires_in"]),
    (
        "invitation",
        &["email", "inviter", "organization", "url", "expires_in"],
    ),
];

/// With no cursor yet (the first run), only events this recent are read: older codes have
/// expired, and an old invitation must not be emailed again.
const FIRST_LOOK_BACK: time::Duration = time::Duration::minutes(2);
const TICK: Duration = Duration::from_secs(2);

/// Auth emails one address gets at most in an hour, whatever asked for them, so the sign-in form
/// can't flood an inbox. No daily cap: anyone who knows an address could spend it to stop that
/// person's sign-in codes until midnight.
pub const PER_ADDRESS_PER_HOUR: i32 = 10;
/// Auth emails to everyone in an hour. Past it they stop until the hour ends and an error is
/// reported, so sends sprayed at made-up addresses can't bounce SES into pausing every tenant's mail.
pub const ALL_PER_HOUR: i32 = 1000;

const ALL_KEY: &str = "auth-email-all";

/// The key of one address's hourly budget, however the address is typed.
fn hour_key(to: &str) -> String {
    format!("auth-email-hour:{}", to.trim().to_lowercase())
}

/// A WorkOS event, as far as the loop needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkosEvent {
    pub id: String,
    pub kind: String,
    /// The id of the code, reset or invitation the event is about.
    pub object: String,
}

/// What WorkOS holds for an event's object, fetched at send time. No `Debug`: it holds a secret.
pub struct Message {
    pub email: String,
    pub expires_at: OffsetDateTime,
    pub body: Body,
}

pub enum Body {
    /// A one-time code: sign-in or email verification.
    Code(String),
    /// A password reset token.
    Reset(String),
    Invitation {
        token: String,
        /// The WorkOS organization; WorkOS also allows invitations to no organization.
        organization: Option<String>,
        /// The WorkOS user who sent it; none when it came from the WorkOS dashboard.
        inviter: Option<String>,
        /// Still pending: neither accepted, revoked nor expired.
        pending: bool,
    },
}

/// WorkOS in production, a fake in tests.
#[async_trait]
pub trait AuthSource: Send + Sync {
    /// Up to a page of the [`EVENTS`] after `after`, oldest first; with no cursor yet, those
    /// created since `since`.
    async fn events(
        &self,
        after: Option<&str>,
        since: OffsetDateTime,
    ) -> Result<Vec<WorkosEvent>, MailError>;
    /// The event's object; `None` when WorkOS no longer has it.
    async fn message(&self, event: &WorkosEvent) -> Result<Option<Message>, MailError>;
}

#[derive(Debug, thiserror::Error)]
pub enum AuthMailError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Mail(#[from] MailError),
    #[error("template {0}: {1}")]
    Template(&'static str, String),
    #[error("system random source failed")]
    Random,
}

impl From<sqlx::Error> for AuthMailError {
    fn from(e: sqlx::Error) -> Self {
        AuthMailError::Store(e.into())
    }
}

pub struct AuthMail {
    store: Store,
    templates: Arc<Templates>,
    mailer: Arc<dyn Mailer>,
    names: Arc<dyn Names>,
    source: Arc<dyn AuthSource>,
    /// `MANDATE_WEB_ORIGIN`: reset and invitation links point into the app.
    web_origin: String,
}

/// The template an event type sends, and its tag (SES returns tags with bounces).
fn template_for(kind: &str) -> Option<(&'static str, &'static str)> {
    Some(match kind {
        "magic_auth.created" => ("sign-in-code", "sign_in_code"),
        "email_verification.created" => ("verify-email", "verify_email"),
        "password_reset.created" => ("reset-password", "reset_password"),
        "invitation.created" | "invitation.resent" => ("invitation", "invitation"),
        _ => return None,
    })
}

impl AuthMail {
    pub fn new(
        store: Store,
        templates: Arc<Templates>,
        mailer: Arc<dyn Mailer>,
        names: Arc<dyn Names>,
        source: Arc<dyn AuthSource>,
        web_origin: &str,
    ) -> AuthMail {
        AuthMail {
            store,
            templates,
            mailer,
            names,
            source,
            web_origin: web_origin.trim_end_matches('/').to_owned(),
        }
    }

    /// Every couple of seconds: a sign-in code is no use a minute late.
    pub async fn run(self) {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let now = OffsetDateTime::now_utc();
            if let Err(error) = self.run_once(now).await {
                tracing::warn!(%error, "auth email round failed; retrying");
            }
            if let Err(error) = self.send_sign_up_codes(now).await {
                tracing::warn!(%error, "sign-up code round failed; retrying");
            }
        }
    }

    /// One page of events, in order; the cursor passes each one as it is done. A failure that
    /// can pass (SES throttling, WorkOS down) stops the round before its event, which is retried.
    /// Returns how many emails were sent.
    pub async fn run_once(&self, now: OffsetDateTime) -> Result<usize, AuthMailError> {
        let mut tx = self.store.begin_untenanted().await?;
        let after: Option<String> = sqlx::query_scalar("select after from auth_email_cursor")
            .fetch_optional(&mut *tx)
            .await?;
        tx.commit().await?;
        let events = self
            .source
            .events(after.as_deref(), now - FIRST_LOOK_BACK)
            .await?;
        let mut sent = 0;
        for e in events {
            if self.handle(&e, now).await? {
                sent += 1;
            }
            // `greatest`: a second runner can never move the cursor back (WorkOS ids sort by time).
            let mut tx = self.store.begin_untenanted().await?;
            sqlx::query(
                "insert into auth_email_cursor (id, after) values (true, $1) \
                 on conflict (id) do update set after = greatest(auth_email_cursor.after, excluded.after)",
            )
            .bind(&e.id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
        }
        Ok(sent)
    }

    /// True if this event's email was sent now.
    async fn handle(&self, e: &WorkosEvent, now: OffsetDateTime) -> Result<bool, AuthMailError> {
        let Some((name, tag)) = template_for(&e.kind) else {
            return Ok(false);
        };
        let Some(m) = self.source.message(e).await? else {
            tracing::info!(workos_event = %e.id, "auth email: object gone; skipped");
            return Ok(false);
        };
        let skip = |why: &str| {
            tracing::info!(workos_event = %e.id, template = tag, why, "auth email skipped");
            Ok(false)
        };
        if m.expires_at <= now {
            return skip("expired");
        }
        if let Body::Invitation { pending: false, .. } = m.body {
            return skip("invitation no longer pending");
        }
        if self.suppressed(&m.email).await? {
            return skip("address suppressed");
        }
        if let Some(why) = self.over_budget(&m.email, now).await? {
            return skip(why);
        }
        let Some(values) = self.values(&m, now).await? else {
            return skip("invitation to no organization");
        };
        let template = self
            .templates
            .get(name)
            .ok_or_else(|| AuthMailError::Template(name, "not loaded".into()))?;
        let pairs: Vec<(&str, &str)> = values.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let filled = template
            .fill(&pairs)
            .map_err(|err| AuthMailError::Template(name, err.to_string()))?;
        let mail = Mail {
            to: m.email,
            subject: filled.subject,
            html: filled.html,
            text: filled.text,
            tags: vec![("template", tag.to_owned()), ("event", e.id.clone())],
        };
        let sent = self.send_once(e, tag, &mail).await?;
        if sent {
            self.spend(&mail.to, now).await;
        }
        Ok(sent)
    }

    /// The template's values; `None` for an invitation to no organization, which Mandate has no
    /// use for.
    async fn values(
        &self,
        m: &Message,
        now: OffsetDateTime,
    ) -> Result<Option<Vec<(&'static str, String)>>, AuthMailError> {
        let mut v = vec![
            ("email", m.email.clone()),
            ("expires_in", expires_in(m.expires_at - now)),
        ];
        match &m.body {
            Body::Code(code) => v.push(("code", code.clone())),
            Body::Reset(token) => v.push(("url", self.link("reset-password", token))),
            Body::Invitation {
                token,
                organization,
                inviter,
                ..
            } => {
                let Some(org) = organization else {
                    return Ok(None);
                };
                let inviter = match inviter {
                    Some(u) => self.names.person(u).await,
                    None => None,
                }
                // Only ever the start of a sentence in the template.
                .unwrap_or_else(|| "A teammate".to_owned());
                v.push(("organization", self.names.organization(org).await?));
                v.push(("inviter", inviter));
                v.push(("url", self.link("invite", token)));
            }
        }
        Ok(Some(v))
    }

    /// `<web origin>/<page>?token=…`, the token query-encoded.
    fn link(&self, page: &str, token: &str) -> String {
        let query: String = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("token", token)
            .finish();
        format!("{}/{page}?{query}", self.web_origin)
    }

    /// Claims, sends and records one email; false when an earlier round already claimed it.
    async fn send_once(
        &self,
        e: &WorkosEvent,
        tag: &'static str,
        mail: &Mail,
    ) -> Result<bool, AuthMailError> {
        let mut tx = self.store.begin_untenanted().await?;
        let claimed = sqlx::query(
            "insert into auth_email_sends (workos_event, template) values ($1, $2) \
             on conflict do nothing",
        )
        .bind(&e.id)
        .bind(tag)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            == 1;
        tx.commit().await?;
        if !claimed {
            return Ok(false);
        }
        let span = tracing::info_span!("email.send", "email.template" = tag);
        match self.mailer.send(mail).instrument(span).await {
            Ok(()) => {}
            // Final for this address: keep the claim and go on to the next event.
            Err(MailError::Rejected(code)) => {
                tracing::warn!(workos_event = %e.id, template = tag, %code, "auth email rejected");
                return Ok(false);
            }
            Err(err @ MailError::Retryable(_)) => {
                let mut tx = self.store.begin_untenanted().await?;
                sqlx::query(
                    "delete from auth_email_sends where workos_event = $1 and sent_at is null",
                )
                .bind(&e.id)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                return Err(err.into());
            }
        }
        if let Err(error) = self.record_sent(&e.id).await {
            // Already sent; only the record is missing.
            tracing::warn!(workos_event = %e.id, %error, "auth email sent but not recorded");
        }
        Ok(true)
    }
}

impl AuthMail {
    async fn suppressed(&self, email: &str) -> Result<bool, AuthMailError> {
        let mut tx = self.store.begin_untenanted().await?;
        let suppressed: bool = sqlx::query_scalar(
            "select exists (select 1 from email_suppressions where address_hash = $1)",
        )
        .bind(address_hash(email))
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(suppressed)
    }

    /// Sends a code to each sign-up waiting for one, soonest to expire first; returns how many
    /// were sent. A failure that can pass (SES throttling) stops the round, and that code is
    /// sent again next round.
    pub async fn send_sign_up_codes(&self, now: OffsetDateTime) -> Result<usize, AuthMailError> {
        let mut tx = self.store.begin_untenanted().await?;
        let waiting: Vec<Uuid> = sqlx::query_scalar(
            "select id from sign_ups where sent_at is null and claimed_at is null and expires_at > $1 \
             order by expires_at limit 100",
        )
        .bind(now)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        let mut sent = 0;
        for id in waiting {
            if self.send_sign_up_code(id, now).await? {
                sent += 1;
            }
        }
        Ok(sent)
    }

    /// Claims, sends and records one sign-up code, as `send_once` does a WorkOS email: the claim
    /// (the code's hash) commits before SES sees the email.
    async fn send_sign_up_code(
        &self,
        id: Uuid,
        now: OffsetDateTime,
    ) -> Result<bool, AuthMailError> {
        const NAME: &str = "verify-email";
        const TAG: &str = "verify_email";
        let Some(c) = issue_sign_up_code(&self.store, id, now).await? else {
            return Ok(false);
        };
        // A code that is never sent is voided, so it can't be guessed; the person can ask again.
        let hash = sign_up_code_hash(id, &c.code);
        if self.suppressed(&c.email).await? {
            void_sign_up_code(&self.store, id, &hash).await?;
            tracing::info!(sign_up = %id, template = TAG, why = "address suppressed", "auth email skipped");
            return Ok(false);
        }
        if let Some(why) = self.over_budget(&c.email, now).await? {
            void_sign_up_code(&self.store, id, &hash).await?;
            tracing::info!(sign_up = %id, template = TAG, why, "auth email skipped");
            return Ok(false);
        }
        let template = self
            .templates
            .get(NAME)
            .ok_or_else(|| AuthMailError::Template(NAME, "not loaded".into()))?;
        let expires_in = expires_in(c.expires_at - now);
        let values = [
            ("email", c.email.as_str()),
            ("code", c.code.as_str()),
            ("expires_in", expires_in.as_str()),
        ];
        let filled = template
            .fill(&values)
            .map_err(|err| AuthMailError::Template(NAME, err.to_string()))?;
        let mail = Mail {
            to: c.email,
            subject: filled.subject,
            html: filled.html,
            text: filled.text,
            tags: vec![("template", TAG.to_owned()), ("sign_up", id.to_string())],
        };
        let span = tracing::info_span!("email.send", "email.template" = TAG);
        match self.mailer.send(&mail).instrument(span).await {
            Ok(()) => {
                self.spend(&mail.to, now).await;
                Ok(true)
            }
            // Final for this address; the person can ask for the code again.
            Err(MailError::Rejected(code)) => {
                tracing::warn!(sign_up = %id, template = TAG, %code, "auth email rejected");
                void_sign_up_code(&self.store, id, &hash).await?;
                Ok(false)
            }
            Err(err @ MailError::Retryable(_)) => {
                let mut tx = self.store.begin_untenanted().await?;
                sqlx::query(
                    "update sign_ups set sent_at = null, code_hash = null where id = $1 and code_hash = $2",
                )
                    .bind(id)
                    .bind(hash.as_slice())
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
                Err(err.into())
            }
        }
    }

    /// Which budget this email is over, if any. Only reads: an email counts once it is sent
    /// (`spend`), so a retry after a throttled send costs nothing.
    // ponytail: read, then counted after the send, so two runners can each pass the last slot.
    async fn over_budget(
        &self,
        to: &str,
        now: OffsetDateTime,
    ) -> Result<Option<&'static str>, AuthMailError> {
        let hour = ratelimit::window_count(&self.store, &hour_key(to), 3600, now).await?;
        if hour >= PER_ADDRESS_PER_HOUR {
            return Ok(Some("address over its hourly budget"));
        }
        let all = ratelimit::window_count(&self.store, ALL_KEY, 3600, now).await?;
        if all >= ALL_PER_HOUR {
            // The alert: errors reach error tracking, once an hour here.
            if ratelimit::count_window(&self.store, "auth-email-ceiling-alert", 3600, now).await?
                == 1
            {
                tracing::error!(
                    ceiling = ALL_PER_HOUR,
                    "auth emails stopped for the hour: ceiling reached"
                );
            }
            return Ok(Some("hourly ceiling reached"));
        }
        Ok(None)
    }

    /// Counts a sent email against the address's budget and everyone's.
    async fn spend(&self, to: &str, now: OffsetDateTime) {
        for key in [hour_key(to), ALL_KEY.to_owned()] {
            if let Err(error) = ratelimit::count_window(&self.store, &key, 3600, now).await {
                // Already sent; an uncounted email only loosens the budget by one.
                tracing::warn!(%error, "auth email sent but not counted");
            }
        }
    }

    async fn record_sent(&self, event: &str) -> Result<(), AuthMailError> {
        let mut tx = self.store.begin_untenanted().await?;
        sqlx::query("update auth_email_sends set sent_at = now() where workos_event = $1")
            .bind(event)
            .execute(&mut *tx)
            .await?;
        Ok(tx.commit().await?)
    }
}

/// A sign-up's code as it is emailed. No `Debug`: it holds the code, which exists only in the
/// email; `sign_ups` keeps its hash.
pub struct SignUpCode {
    pub email: String,
    pub code: String,
    pub expires_at: OffsetDateTime,
}

/// What `sign_ups.code_hash` holds for a sign-up's code.
pub fn sign_up_code_hash(id: Uuid, code: &str) -> [u8; 32] {
    Sha256::digest(format!("sign-up-code:{id}:{code}").as_bytes()).into()
}

/// Voids a sign-up code that was never sent; a newer code (another round's) is left alone.
async fn void_sign_up_code(store: &Store, id: Uuid, hash: &[u8; 32]) -> Result<(), AuthMailError> {
    let mut tx = store.begin_untenanted().await?;
    sqlx::query("update sign_ups set code_hash = null where id = $1 and code_hash = $2")
        .bind(id)
        .bind(hash.as_slice())
        .execute(&mut *tx)
        .await?;
    Ok(tx.commit().await?)
}

/// Gives a sign-up waiting for a code a new one and marks it sent, in one committed statement;
/// `None` if it isn't waiting (sent already, being verified, expired or gone). A new code
/// replaces the last one.
pub async fn issue_sign_up_code(
    store: &Store,
    id: Uuid,
    now: OffsetDateTime,
) -> Result<Option<SignUpCode>, AuthMailError> {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).map_err(|_| AuthMailError::Random)?;
    let code = format!("{:06}", u64::from_le_bytes(b) % 1_000_000);
    let mut tx = store.begin_untenanted().await?;
    let row: Option<(String, OffsetDateTime)> = sqlx::query_as(
        "update sign_ups set code_hash = $2, sent_at = $3, sends = sends + 1 \
         where id = $1 and sent_at is null and claimed_at is null and expires_at > $3 \
         returning email, expires_at",
    )
    .bind(id)
    .bind(sign_up_code_hash(id, &code).as_slice())
    .bind(now)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row.map(|(email, expires_at)| SignUpCode {
        email,
        code,
        expires_at,
    }))
}

/// WorkOS's events and objects.
pub struct WorkosAuth(pub workos::Client);

/// A WorkOS failure by kind only: its text can echo the request.
fn workos_failure(e: &workos::Error) -> MailError {
    MailError::Retryable(match e {
        workos::Error::Api(a) => format!("workos status {}", a.status),
        workos::Error::Network(_) => "workos network".into(),
        workos::Error::Decode(_) => "workos decode".into(),
        _ => "workos other".into(),
    })
}

fn parse_time(s: &str) -> Result<OffsetDateTime, MailError> {
    OffsetDateTime::parse(s, &Rfc3339).map_err(|_| MailError::Retryable("workos expires_at".into()))
}

#[async_trait]
impl AuthSource for WorkosAuth {
    async fn events(
        &self,
        after: Option<&str>,
        since: OffsetDateTime,
    ) -> Result<Vec<WorkosEvent>, MailError> {
        let mut p = workos::events::ListEventsParams::new(EVENTS.map(String::from).to_vec());
        p.limit = Some(100);
        match after {
            Some(a) => p.after = Some(a.to_owned()),
            // WorkOS takes UTC with a `Z` suffix only, which Rfc3339 gives for UTC.
            None => {
                p.range_start = Some(
                    since
                        .to_offset(time::UtcOffset::UTC)
                        .replace_nanosecond(0)
                        .unwrap_or(since)
                        .format(&Rfc3339)
                        .map_err(|_| MailError::Retryable("range_start".into()))?,
                )
            }
        }
        let list = self
            .0
            .events()
            .list_events(p)
            .await
            .map_err(|e| workos_failure(&e))?;
        Ok(list
            .data
            .into_iter()
            .filter_map(|e| {
                let object = e.data.get("id")?.as_str()?.to_owned();
                Some(WorkosEvent {
                    id: e.id,
                    kind: e.event,
                    object,
                })
            })
            .collect())
    }

    async fn message(&self, e: &WorkosEvent) -> Result<Option<Message>, MailError> {
        let um = self.0.user_management();
        let gone = |err: workos::Error| match &err {
            workos::Error::Api(a) if a.status == 404 => Ok(None),
            _ => Err(workos_failure(&err)),
        };
        let m = match e.kind.as_str() {
            "magic_auth.created" => match um.get_magic_auth(&e.object).await {
                Ok(o) => (
                    o.email,
                    o.expires_at,
                    Body::Code(o.code.expose().to_owned()),
                ),
                Err(err) => return gone(err),
            },
            "email_verification.created" => match um.get_email_verification(&e.object).await {
                Ok(o) => (
                    o.email,
                    o.expires_at,
                    Body::Code(o.code.expose().to_owned()),
                ),
                Err(err) => return gone(err),
            },
            "password_reset.created" => match um.get_password_reset(&e.object).await {
                Ok(o) => (
                    o.email,
                    o.expires_at,
                    Body::Reset(o.password_reset_token.expose().to_owned()),
                ),
                Err(err) => return gone(err),
            },
            "invitation.created" | "invitation.resent" => {
                match um.get_invitation(&e.object).await {
                    Ok(o) => (
                        o.email,
                        o.expires_at,
                        Body::Invitation {
                            token: o.token.expose().to_owned(),
                            organization: o.organization_id,
                            inviter: o.inviter_user_id,
                            pending: matches!(o.state, workos::UserInviteState::Pending),
                        },
                    ),
                    Err(err) => return gone(err),
                }
            }
            _ => return Ok(None),
        };
        let (email, expires_at, body) = m;
        Ok(Some(Message {
            email,
            expires_at: parse_time(&expires_at)?,
            body,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_event_has_a_template_and_every_template_an_event() {
        for e in EVENTS {
            let (name, tag) = template_for(e).unwrap();
            assert!(TEMPLATES.iter().any(|(t, _)| *t == name), "{e}");
            // SES tag values: letters, digits, `_` and `-` only.
            assert!(tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
        }
        for (name, _) in TEMPLATES {
            assert!(EVENTS.iter().any(|e| template_for(e).unwrap().0 == *name));
        }
        assert_eq!(template_for("invitation.accepted"), None);
    }
}
