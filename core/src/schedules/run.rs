//! `schedule-run`: starts the eve session of a fired run (docs/tools.md, section 4.4), as the
//! `agent` principal for that run. Idempotent by event id (the consumer's inbox) and keyed by the
//! run for eve, so a redelivery opens nothing new.
use super::{effective_mode, live_run, load, run_thread_key};
use crate::assertion::{Assertion, PrincipalKind, Purpose, TTL_SECS, sign};
use crate::channels::ThreadKey;
use crate::channels::registry::bind_started;
use crate::eve::{EveClient, EveError, StartTarget};
use crate::events::{Envelope, Event, Handler, HandlerError, Source};
use crate::ids::{AgentId, MemberId, SpaceId, TenantId};
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use ed25519_dalek::SigningKey;
use std::sync::Arc;
use time::OffsetDateTime;
use tracing::Instrument;
use uuid::Uuid;

/// Why a run could not be started: a retry may help, or it will not.
#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error("start failed, will retry: {0}")]
    Retry(String),
    #[error("start refused: {0}")]
    Refused(String),
}

impl From<EveError> for StartError {
    fn from(e: EveError) -> Self {
        match e {
            // eve's 5xx and transport errors retry (5 receives); anything else will not pass.
            EveError::Request(_) | EveError::Status(500..=599) => StartError::Retry(e.to_string()),
            _ => StartError::Refused(e.to_string()),
        }
    }
}

impl From<StoreError> for StartError {
    fn from(e: StoreError) -> Self {
        StartError::Retry(e.to_string())
    }
}

/// A web conversation the core opens itself, without a browser request.
#[derive(Debug, Clone)]
pub struct OpenInternal {
    pub tenant: TenantId,
    /// Fixed before the call (on `schedule_runs.conversation`), so a repeat names the same one.
    pub id: Uuid,
    /// Its owner: the schedule's creator.
    pub member: MemberId,
    pub agent: AgentId,
    pub title: String,
    /// The first message, from the core.
    pub message: String,
    /// The run it is for (`conversations.schedule_run`); its eve calls carry an agent-principal
    /// turn token for this run.
    pub run: Uuid,
    /// eve's `idempotencyKey` for the message (`run:<run>`).
    pub key: String,
}

/// The web side of a run: stream T3's `Conversations::open_internal`. Inserts conversation
/// `id` if absent (owner, agent, `schedule_run`, title), its first message and
/// `conversation.started.v1` in one transaction, then `EveClient::create` and `send` with an
/// agent-principal turn token naming the conversation and run, and starts the relay. A repeat
/// for the same `id` starts nothing new.
#[async_trait]
pub trait WebRuns: Send + Sync {
    async fn open_internal(&self, o: &OpenInternal) -> Result<(), StartError>;
}

/// eve's `POST /mandate/v1/sessions`, behind a trait for tests.
#[async_trait]
pub trait SessionStarter: Send + Sync {
    async fn start(
        &self,
        token: &str,
        target: &StartTarget,
        message: &str,
        key: &str,
    ) -> Result<(), StartError>;
}

#[async_trait]
impl SessionStarter for EveClient {
    async fn start(
        &self,
        token: &str,
        target: &StartTarget,
        message: &str,
        key: &str,
    ) -> Result<(), StartError> {
        EveClient::start(self, token, target, Some(message), &[], key).await?;
        Ok(())
    }
}

/// The `schedule-run` consumer (docs/tools.md, section 9).
pub struct Run {
    pub store: Store,
    pub signing: SigningKey,
    /// `None` until T3's `open_internal` is wired: a web run then fails (logged).
    pub web: Option<Arc<dyn WebRuns>>,
    pub slack: Arc<dyn SessionStarter>,
}

/// What a run starts with: eve's instructions say a scheduled run has nobody to ask.
pub fn message(title: &str, mode: crate::policy::RunMode, prompt: &str) -> String {
    format!(
        "Scheduled run \"{title}\" ({}). Task: {prompt}",
        mode.as_str()
    )
}

async fn fail(tx: &mut Tx, run: Uuid) -> Result<(), StoreError> {
    sqlx::query(
        "update schedule_runs set outcome = 'failed', finished_at = coalesce(finished_at, now()) \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(run)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

impl Run {
    /// Starts run `run` of `schedule`; `Ok(None)` when there is nothing to start.
    async fn start(
        &self,
        tx: &mut Tx,
        tenant: &TenantId,
        schedule: Uuid,
        run: Uuid,
    ) -> Result<Option<&'static str>, StartError> {
        let Some(s) = load(tx, schedule, false).await? else {
            return Ok(None);
        };
        let live = live_run(tx, &s.agent, run, OffsetDateTime::now_utc()).await?;
        let Ok(live) = live else {
            // Removed, paused or no longer allowed since it fired: it never starts.
            fail(tx, run).await?;
            return Ok(None);
        };
        let mode = effective_mode(tx, &s.agent, s.run_mode).await?;
        let text = message(&s.title, mode, &s.prompt);
        let key = format!("run:{run}");
        match &s.space {
            None => {
                let web = self
                    .web
                    .as_ref()
                    .ok_or_else(|| StartError::Refused("web runs are not wired".into()))?;
                // Fixed and committed first, so the gate and a repeat see the same conversation.
                let mut own = self.store.begin(tenant).await?;
                let id: Uuid = sqlx::query_scalar(
                    "update schedule_runs set conversation = coalesce(conversation, $2) \
                     where tenant_id = current_setting('mandate.tenant', true) and id = $1 \
                     returning conversation",
                )
                .bind(run)
                .bind(Uuid::new_v4())
                .fetch_one(&mut *own)
                .await
                .map_err(StoreError::from)?;
                own.commit().await.map_err(StoreError::from)?;
                let open = OpenInternal {
                    tenant: tenant.clone(),
                    id,
                    member: live.creator,
                    agent: s.agent.clone(),
                    title: s.title.clone(),
                    message: text,
                    run,
                    key,
                };
                web.open_internal(&open).await?;
                Ok(Some("web"))
            }
            Some(space) => {
                self.slack(tenant, &s.agent, space, run, &text, &key)
                    .await?;
                Ok(Some("slack"))
            }
        }
    }

    /// Binds the run's thread (committed, so the registry and proxy see it), then starts eve's
    /// session there with a forward token for the run.
    async fn slack(
        &self,
        tenant: &TenantId,
        agent: &AgentId,
        space: &SpaceId,
        run: Uuid,
        text: &str,
        key: &str,
    ) -> Result<(), StartError> {
        let mut own = self.store.begin(tenant).await?;
        let place: Option<(Uuid, String, Option<String>)> = sqlx::query_as(
            "select s.installation, s.external_id, i.external_id from channel_spaces s \
               join channel_installations i on i.tenant_id = s.tenant_id and i.id = s.installation \
             where s.tenant_id = current_setting('mandate.tenant', true) and s.id = $1 \
             and i.kind = 'slack' and i.disabled_at is null",
        )
        .bind(space.as_str())
        .fetch_optional(&mut *own)
        .await
        .map_err(StoreError::from)?;
        let Some((installation, channel, Some(team))) = place else {
            return Err(StartError::Refused("the run's Slack space is gone".into()));
        };
        let thread_key = ThreadKey::parse(&run_thread_key(&channel, run))
            .map_err(|_| StartError::Refused("the run's thread key is invalid".into()))?;
        let thread = bind_started(&mut own, installation, space, agent, &thread_key).await?;
        own.commit().await.map_err(StoreError::from)?;
        let a = Assertion {
            tenant: tenant.clone(),
            principal: Some(PrincipalKind::Agent),
            member: None,
            agent: agent.clone(),
            run: Some(run),
            space: Some(space.clone()),
            conversation: None,
            thread: Some(thread),
            body: None,
            purpose: Some(Purpose::Forward),
            expires_at: OffsetDateTime::now_utc().unix_timestamp() + TTL_SECS,
        };
        let target = StartTarget::Slack {
            team_id: team,
            channel_id: channel,
            thread_ts: None,
        };
        self.slack
            .start(&sign(&a, &self.signing), &target, text, key)
            .await
    }
}

#[async_trait]
impl Handler for Run {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        if env.source != Source::core() {
            return Ok(());
        }
        let Ok(Event::ScheduleFired { schedule, run }) = Event::from_envelope(env) else {
            return Ok(());
        };
        let span = tracing::info_span!(
            "schedule.run",
            target = tracing::field::Empty,
            outcome = tracing::field::Empty
        );
        let res = self
            .start(tx, &env.tenant, schedule, run)
            .instrument(span.clone())
            .await;
        match res {
            Ok(target) => {
                if let Some(t) = target {
                    span.record("target", t);
                }
                span.record(
                    "outcome",
                    if target.is_some() {
                        "started"
                    } else {
                        "skipped"
                    },
                );
                Ok(())
            }
            Err(StartError::Retry(e)) => {
                span.record("outcome", "retry");
                Err(HandlerError::Retry(e))
            }
            Err(StartError::Refused(e)) => {
                // Bookkeeping: the run is over, so the next firing is not an overlap.
                span.record("outcome", "failed");
                tracing::warn!(parent: &span, error = %e, "scheduled run not started");
                fail(tx, run).await?;
                Ok(())
            }
        }
    }
}
