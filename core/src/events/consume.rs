//! The consumer kit: verify the signature, deduplicate through `events_inbox` in the handler's
//! own transaction, run the handler, and quarantine what cannot be trusted or decoded. A consumer
//! whose work is a call to an outside service claims its events instead and calls with no
//! transaction open (ORY-276).
use super::Envelope;
use super::sign::{Keyring, VerifyError};
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use aws_sdk_sqs::types::{
    ChangeMessageVisibilityBatchRequestEntry, DeleteMessageBatchRequestEntry, Message,
    MessageSystemAttributeName, QueueAttributeName,
};
use opentelemetry::trace::TraceContextExt;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use time::OffsetDateTime;
use tracing::{Instrument, Span};
use tracing_opentelemetry::OpenTelemetrySpanExt;
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum HandlerError {
    #[error(transparent)]
    Store(#[from] StoreError),
    /// Left for redelivery; after the queue's receive limit it goes to the dead-letter queue.
    #[error("{0}")]
    Retry(String),
}

#[async_trait]
pub trait Handler: Send + Sync {
    /// Runs in a transaction scoped to `env.tenant`, together with the inbox row that marks
    /// the event as handled: both commit, or neither does.
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError>;
}

/// A consumer whose work is a call to an outside service, which must deduplicate by event id.
#[async_trait]
pub trait BatchHandler: Send + Sync {
    /// Runs with no transaction open, once the kit has claimed every event in `envs` (up to an
    /// SQS receive, 10). At least once per event: an error releases them all for redelivery.
    async fn handle_batch(&self, envs: &[Envelope]) -> Result<(), HandlerError>;
}

/// How long a claim keeps a concurrent delivery of its event away; well past any outside call's
/// timeout, so it only lapses for an attempt that crashed before finishing or releasing.
// ponytail: a call that outlives this can be repeated by a concurrent duplicate; harmless while
// the service deduplicates by event id, which a `BatchHandler` must.
const CLAIM_LEASE_SECS: i32 = 5 * 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Handled,
    /// Already handled by this consumer: a duplicate delivery or a replay.
    Skipped,
    /// Never handled: unsigned, forged, from the wrong source, stale or undecodable.
    Quarantined,
    /// Handler or database error; nothing committed, deliver again.
    Failed,
}

enum Kind {
    One(Box<dyn Handler>),
    Batch(Box<dyn BatchHandler>),
}

pub struct Consumer {
    name: &'static str,
    handler: Kind,
}

/// `name` keys the consumer's inbox and its queue (`MANDATE_QUEUE_<NAME>`).
pub fn consumer(name: &'static str, handler: impl Handler + 'static) -> Consumer {
    Consumer {
        name,
        handler: Kind::One(Box::new(handler)),
    }
}

/// A consumer that calls out: each received batch is claimed, committed, then handed over whole.
pub fn batch_consumer(name: &'static str, handler: impl BatchHandler + 'static) -> Consumer {
    Consumer {
        name,
        handler: Kind::Batch(Box::new(handler)),
    }
}

/// An inbox claim's answer for one event (migration 0095).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Claim {
    Claimed,
    Done,
    /// Another attempt's live claim: deliver again rather than ack an event that may yet fail.
    Held,
}

fn claim_state(s: &str) -> Claim {
    match s {
        "claimed" => Claim::Claimed,
        "done" => Claim::Done,
        _ => Claim::Held,
    }
}

/// An EventBridge delivery wraps the envelope in `detail`; an in-process one is the envelope.
fn envelope_bytes(raw: &[u8]) -> Option<Vec<u8>> {
    let v: Value = serde_json::from_slice(raw).ok()?;
    match v.get("detail") {
        Some(Value::String(s)) => Some(s.clone().into_bytes()),
        Some(d @ Value::Object(_)) => serde_json::to_vec(d).ok(),
        Some(_) => None,
        None => Some(raw.to_vec()),
    }
}

impl Consumer {
    pub fn name(&self) -> &'static str {
        self.name
    }

    /// One delivered message, as received. Verification comes before anything else reads it.
    pub async fn process(
        &self,
        store: &Store,
        keys: &Keyring,
        raw: &[u8],
        now: OffsetDateTime,
    ) -> Outcome {
        match &self.handler {
            Kind::One(h) => self.process_one(h.as_ref(), store, keys, raw, now).await,
            Kind::Batch(h) => {
                let out = self
                    .process_claimed(h.as_ref(), store, keys, &[raw], now)
                    .await;
                out.first().copied().unwrap_or(Outcome::Failed)
            }
        }
    }

    async fn process_one(
        &self,
        handler: &dyn Handler,
        store: &Store,
        keys: &Keyring,
        raw: &[u8],
        now: OffsetDateTime,
    ) -> Outcome {
        let env = match verify(keys, raw, now) {
            Ok(env) => env,
            Err(reason) => return self.quarantine(store, raw, reason).await,
        };
        async {
            match self.handle(handler, store, &env).await {
                Ok(o) => o,
                Err(e) => {
                    tracing::warn!(consumer = self.name, event = %env.id, error = %e, "event handler failed");
                    Outcome::Failed
                }
            }
        }
        .instrument(self.span(&env))
        .await
    }

    /// One span per delivery, a child of the span that published the event. The envelope's
    /// `traceparent` was signed with it by a trusted source, so unlike a caller's header it may
    /// parent. Keys the telemetry collector allows (infra/envs/dev/ecs.tf).
    fn span(&self, env: &Envelope) -> Span {
        let span = tracing::info_span!(
            "event.consume",
            otel.name = %format_args!("{} {}", self.name, env.r#type),
            otel.kind = "consumer",
            "tenant.id" = env.tenant.as_str(),
            "event.id" = %env.id,
        );
        if let Some(tp) = &env.traceparent {
            // Fails only once the span has started, which it hasn't.
            let _ = span.set_parent(tp.context());
        }
        span
    }

    async fn handle(
        &self,
        handler: &dyn Handler,
        store: &Store,
        env: &Envelope,
    ) -> Result<Outcome, HandlerError> {
        let mut tx = store.begin(&env.tenant).await?;
        // Concurrent deliveries wait on the key; the loser then sees the winner's row.
        let fresh = sqlx::query(
            "insert into events_inbox (consumer, event_id) values ($1, $2) on conflict do nothing",
        )
        .bind(self.name)
        .bind(env.id)
        .execute(&mut *tx)
        .await
        .map_err(StoreError::from)?
        .rows_affected()
            == 1;
        if !fresh {
            return Ok(Outcome::Skipped);
        }
        handler.handle(&mut tx, env).await?;
        tx.commit().await.map_err(StoreError::from)?;
        Ok(Outcome::Handled)
    }

    /// Delivered messages, as received, with one outcome each in order. A batch consumer's
    /// verified events are claimed and committed, handed over in one call, then marked done or
    /// released; any other consumer takes them one by one.
    pub async fn process_batch(
        &self,
        store: &Store,
        keys: &Keyring,
        raws: &[&[u8]],
        now: OffsetDateTime,
    ) -> Vec<Outcome> {
        let handler = match &self.handler {
            Kind::Batch(h) => h.as_ref(),
            Kind::One(h) => {
                let mut out = Vec::with_capacity(raws.len());
                for raw in raws {
                    out.push(self.process_one(h.as_ref(), store, keys, raw, now).await);
                }
                return out;
            }
        };
        self.process_claimed(handler, store, keys, raws, now).await
    }

    async fn process_claimed(
        &self,
        handler: &dyn BatchHandler,
        store: &Store,
        keys: &Keyring,
        raws: &[&[u8]],
        now: OffsetDateTime,
    ) -> Vec<Outcome> {
        let mut out = vec![Outcome::Failed; raws.len()];
        let mut envs = Vec::new();
        for (i, raw) in raws.iter().enumerate() {
            match verify(keys, raw, now) {
                Ok(env) => envs.push((i, env)),
                Err(reason) => out[i] = self.quarantine(store, raw, reason).await,
            }
        }
        if envs.is_empty() {
            return out;
        }
        let verified: Vec<&Envelope> = envs.iter().map(|(_, e)| e).collect();
        let outcomes = self
            .handle_batch(handler, store, &verified)
            .instrument(self.batch_span(&verified))
            .await;
        for ((i, _), o) in envs.iter().zip(outcomes) {
            out[*i] = o;
        }
        out
    }

    /// One outcome per envelope, in order. Nothing is held open while `handler` runs.
    async fn handle_batch(
        &self,
        handler: &dyn BatchHandler,
        store: &Store,
        envs: &[&Envelope],
    ) -> Vec<Outcome> {
        let ids: Vec<Uuid> = envs.iter().map(|e| e.id).collect();
        let states = match self.claim(store, &ids).await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(consumer = self.name, error = %e, "event claim failed");
                return vec![Outcome::Failed; envs.len()];
            }
        };
        let state = |id: &Uuid| states.iter().find(|(i, _)| i == id).map(|(_, s)| *s);
        // The first copy of each claimed event; a repeat within the batch rides along with it.
        let mut claimed: Vec<Envelope> = Vec::new();
        let mut first = vec![false; envs.len()];
        for (k, env) in envs.iter().enumerate() {
            if state(&env.id) == Some(Claim::Claimed) && !claimed.iter().any(|c| c.id == env.id) {
                claimed.push((*env).clone());
                first[k] = true;
            }
        }
        let sent = claimed.is_empty() || self.call(handler, store, &claimed).await;
        envs.iter()
            .enumerate()
            .map(|(k, env)| match state(&env.id) {
                Some(Claim::Claimed) if sent && first[k] => Outcome::Handled,
                Some(Claim::Claimed) if sent => Outcome::Skipped,
                Some(Claim::Done) => Outcome::Skipped,
                _ => Outcome::Failed,
            })
            .collect()
    }

    /// Claims `ids` in one committed statement; the state of each.
    async fn claim(&self, store: &Store, ids: &[Uuid]) -> Result<Vec<(Uuid, Claim)>, StoreError> {
        let mut tx = store.begin_untenanted().await?;
        let rows: Vec<(Uuid, String)> =
            sqlx::query_as("select event_id, state from claim_events($1, $2, $3)")
                .bind(self.name)
                .bind(ids)
                .bind(CLAIM_LEASE_SECS)
                .fetch_all(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok(rows
            .into_iter()
            .map(|(id, s)| (id, claim_state(&s)))
            .collect())
    }

    /// Hands the claimed events over, then marks them done or releases them; true once done.
    async fn call(&self, handler: &dyn BatchHandler, store: &Store, claimed: &[Envelope]) -> bool {
        let ids: Vec<Uuid> = claimed.iter().map(|e| e.id).collect();
        if let Err(e) = handler.handle_batch(claimed).await {
            tracing::warn!(consumer = self.name, events = ids.len(), error = %e, "event handler failed");
            if let Err(e) = self
                .settle(store, "select release_events($1, $2)", &ids)
                .await
            {
                // The claims lapse on their own after the lease.
                tracing::warn!(consumer = self.name, error = %e, "event release failed");
            }
            return false;
        }
        match self
            .settle(store, "select finish_events($1, $2)", &ids)
            .await
        {
            Ok(()) => true,
            // Sent but not marked: redelivered once the claims lapse, and deduplicated outside.
            Err(e) => {
                tracing::warn!(consumer = self.name, error = %e, "event finish failed");
                false
            }
        }
    }

    /// Runs `sql`, `finish_events` or `release_events`, for `ids` and commits.
    async fn settle(
        &self,
        store: &Store,
        sql: &'static str,
        ids: &[Uuid],
    ) -> Result<(), StoreError> {
        let mut tx = store.begin_untenanted().await?;
        sqlx::query(sql)
            .bind(self.name)
            .bind(ids)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// One span per batch; it links each event's publishing span, as it can have one parent only.
    fn batch_span(&self, envs: &[&Envelope]) -> Span {
        let span = tracing::info_span!(
            "event.consume",
            otel.name = %format_args!("{} batch", self.name),
            otel.kind = "consumer",
            "event.count" = envs.len(),
        );
        for tp in envs.iter().filter_map(|e| e.traceparent.as_ref()) {
            span.add_link(tp.context().span().span_context().clone());
        }
        span
    }

    /// Records why, never the content: a forged message is attacker text.
    async fn quarantine(&self, store: &Store, raw: &[u8], reason: VerifyError) -> Outcome {
        // Fixed message and code: the quarantine alarms (infra/envs/dev/alarms.tf) match on them.
        tracing::warn!(
            consumer = self.name,
            reason = reason.code(),
            "event quarantined"
        );
        match self.record_quarantine(store, raw, reason).await {
            Ok(()) => Outcome::Quarantined,
            // Not recorded: deliver again rather than drop it silently.
            Err(e) => {
                tracing::error!(consumer = self.name, error = %e, "quarantine failed");
                Outcome::Failed
            }
        }
    }

    async fn record_quarantine(
        &self,
        store: &Store,
        raw: &[u8],
        reason: VerifyError,
    ) -> Result<(), StoreError> {
        let mut tx = store.begin_untenanted().await?;
        sqlx::query("insert into events_quarantine (consumer, digest, reason) values ($1, $2, $3)")
            .bind(self.name)
            .bind(Sha256::digest(raw).to_vec())
            .bind(reason.to_string())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Long-polls the consumer's SQS FIFO queue until the task is aborted. Handled, skipped and
    /// quarantined messages are deleted; failed ones stay for redelivery and, past the queue's
    /// receive limit, its dead-letter queue, holding back the rest of their group in the batch.
    /// A message stays hidden while its handler runs.
    pub async fn run_sqs(
        self: Arc<Self>,
        store: Store,
        keys: Keyring,
        sqs: aws_sdk_sqs::Client,
        queue: String,
    ) {
        let visibility = match sqs
            .get_queue_attributes()
            .queue_url(&queue)
            .attribute_names(QueueAttributeName::VisibilityTimeout)
            .send()
            .await
        {
            Ok(r) => visibility_secs(
                r.attributes()
                    .and_then(|a| a.get(&QueueAttributeName::VisibilityTimeout))
                    .map(String::as_str),
            ),
            Err(e) => {
                tracing::warn!(consumer = self.name, error = %e, "visibility timeout unread");
                visibility_secs(None)
            }
        };
        loop {
            let received = sqs
                .receive_message()
                .queue_url(&queue)
                .message_system_attribute_names(MessageSystemAttributeName::MessageGroupId)
                .max_number_of_messages(10)
                .wait_time_seconds(20)
                .send()
                .await;
            let messages = match received {
                Ok(r) => r.messages.unwrap_or_default(),
                Err(e) => {
                    tracing::error!(consumer = self.name, error = %e, "receive failed");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    continue;
                }
            };
            if matches!(self.handler, Kind::Batch(_)) {
                self.take_batch(&store, &keys, &sqs, &queue, visibility, &messages)
                    .await;
                continue;
            }
            let mut held = Held::default();
            let mut waiting: Vec<Message> = Vec::new();
            for m in &messages {
                let (Some(body), Some(handle)) = (m.body(), m.receipt_handle()) else {
                    continue;
                };
                let group = m
                    .attributes()
                    .and_then(|a| a.get(&MessageSystemAttributeName::MessageGroupId))
                    .map(String::as_str);
                if held.holds(group) {
                    waiting.push(m.clone());
                    continue;
                }
                let work = self.process(&store, &keys, body.as_bytes(), OffsetDateTime::now_utc());
                let (sqs, queue, name) = (&sqs, &queue, self.name);
                let outcome = heartbeat(work, heartbeat_every(visibility), move || async move {
                    if let Err(e) = sqs
                        .change_message_visibility()
                        .queue_url(queue)
                        .receipt_handle(handle)
                        .visibility_timeout(visibility)
                        .send()
                        .await
                    {
                        tracing::warn!(consumer = name, error = %e, "visibility extend failed");
                    }
                })
                .await;
                if outcome == Outcome::Failed {
                    held.hold(group);
                    continue;
                }
                if let Err(e) = sqs
                    .delete_message()
                    .queue_url(queue)
                    .receipt_handle(handle)
                    .send()
                    .await
                {
                    tracing::error!(consumer = self.name, error = %e, "delete failed");
                }
            }
            // FIFO keeps them behind their group's failed message, so they can go back now.
            self.release(&sqs, &queue, &waiting).await;
        }
    }

    /// A batch consumer's receive, handled in one go while every message stays hidden. Failed
    /// ones stay hidden until their timeout; the rest are deleted, so order is not kept.
    async fn take_batch(
        &self,
        store: &Store,
        keys: &Keyring,
        sqs: &aws_sdk_sqs::Client,
        queue: &str,
        visibility: i32,
        messages: &[Message],
    ) {
        let taken: Vec<&Message> = messages
            .iter()
            .filter(|m| m.body().is_some() && m.receipt_handle().is_some())
            .collect();
        let raws: Vec<&[u8]> = taken
            .iter()
            .map(|m| m.body().unwrap_or_default().as_bytes())
            .collect();
        let work = self.process_batch(store, keys, &raws, OffsetDateTime::now_utc());
        let outcomes = heartbeat(work, heartbeat_every(visibility), || {
            self.set_visibility(sqs, queue, messages, visibility)
        })
        .await;
        let entries: Vec<_> = taken
            .iter()
            .zip(&outcomes)
            .enumerate()
            .filter(|(_, (_, o))| **o != Outcome::Failed)
            .filter_map(|(i, (m, _))| {
                DeleteMessageBatchRequestEntry::builder()
                    .id(i.to_string())
                    .set_receipt_handle(m.receipt_handle().map(str::to_owned))
                    .build()
                    .ok()
            })
            .collect();
        if entries.is_empty() {
            return;
        }
        match sqs
            .delete_message_batch()
            .queue_url(queue)
            .set_entries(Some(entries))
            .send()
            .await
        {
            Ok(r) if !r.failed().is_empty() => {
                tracing::error!(
                    consumer = self.name,
                    failed = r.failed().len(),
                    "delete partly failed"
                )
            }
            Ok(_) => {}
            Err(e) => tracing::error!(consumer = self.name, error = %e, "delete failed"),
        }
    }

    /// Makes received but unprocessed messages visible again at once.
    async fn release(&self, sqs: &aws_sdk_sqs::Client, queue: &str, rest: &[Message]) {
        self.set_visibility(sqs, queue, rest, 0).await;
    }

    /// Sets `messages`' visibility timeout to `secs` from now, in one call.
    async fn set_visibility(
        &self,
        sqs: &aws_sdk_sqs::Client,
        queue: &str,
        messages: &[Message],
        secs: i32,
    ) {
        let entries: Vec<_> = messages
            .iter()
            .enumerate()
            .filter_map(|(i, m)| {
                ChangeMessageVisibilityBatchRequestEntry::builder()
                    .id(i.to_string())
                    .set_receipt_handle(m.receipt_handle().map(str::to_owned))
                    .visibility_timeout(secs)
                    .build()
                    .ok()
            })
            .collect();
        if entries.is_empty() {
            return;
        }
        match sqs
            .change_message_visibility_batch()
            .queue_url(queue)
            .set_entries(Some(entries))
            .send()
            .await
        {
            Ok(r) if !r.failed().is_empty() => {
                tracing::warn!(
                    consumer = self.name,
                    failed = r.failed().len(),
                    secs,
                    "visibility change partly failed"
                )
            }
            Ok(_) => {}
            // They reappear after their timeout instead.
            Err(e) => {
                tracing::warn!(consumer = self.name, error = %e, secs, "visibility change failed")
            }
        }
    }
}

/// The envelope in a delivery, once its signature, source and age check out.
fn verify(keys: &Keyring, raw: &[u8], now: OffsetDateTime) -> Result<Envelope, VerifyError> {
    envelope_bytes(raw)
        .ok_or(VerifyError::Undecodable)
        .and_then(|b| keys.verify(&b, now))
}

/// SQS's default, used when the queue's own timeout can't be read.
const DEFAULT_VISIBILITY: i32 = 30;

/// The queue's `VisibilityTimeout` attribute in seconds.
fn visibility_secs(attr: Option<&str>) -> i32 {
    attr.and_then(|s| s.parse().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_VISIBILITY)
}

/// Half the timeout, so one late or failed extension still leaves the message hidden.
fn heartbeat_every(visibility: i32) -> Duration {
    Duration::from_secs(u64::try_from(visibility / 2).unwrap_or(0).max(1))
}

/// The longest a handler keeps its message hidden: a hung one lets it reappear (and, after its
/// receive count, reach the DLQ) instead of holding its tenant's FIFO group for SQS's 12 hours.
const MAX_HOLD: Duration = Duration::from_secs(15 * 60);

/// Runs `work`, calling `extend` every `every` until it finishes or `MAX_HOLD` has passed.
async fn heartbeat<T, F>(
    work: impl Future<Output = T>,
    every: Duration,
    extend: impl Fn() -> F,
) -> T
where
    F: Future<Output = ()>,
{
    tokio::pin!(work);
    let beats = MAX_HOLD.as_secs() / every.as_secs().max(1);
    let beat = async {
        let mut tick = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        for _ in 0..beats {
            tick.tick().await;
            extend().await;
        }
        std::future::pending::<()>().await;
    };
    tokio::select! {
        out = &mut work => out,
        // Never: the beat only ends with `work`.
        () = beat => work.await,
    }
}

/// The groups of a received batch with a failed message: their later messages are left to
/// redeliver behind it, in order, while other groups' messages go on (docs/events.md rule 6).
#[derive(Debug, Default)]
struct Held {
    groups: HashSet<String>,
    /// A failed message without a group: hold everything after it, as before groups narrowed.
    all: bool,
}

impl Held {
    fn holds(&self, group: Option<&str>) -> bool {
        match group {
            Some(g) => self.all || self.groups.contains(g),
            None => self.all || !self.groups.is_empty(),
        }
    }

    fn hold(&mut self, group: Option<&str>) {
        match group {
            Some(g) => {
                self.groups.insert(g.to_owned());
            }
            None => self.all = true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{EventType, Source, TraceParent};
    use crate::ids::TenantId;
    use opentelemetry::trace::{SpanId, TraceId, TracerProvider as _};
    use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider, SpanData};
    use tracing::subscriber::with_default;
    use tracing_subscriber::Registry;
    use tracing_subscriber::layer::SubscriberExt;
    use uuid::Uuid;

    const PARENT: &str = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

    struct Nothing;

    #[async_trait]
    impl Handler for Nothing {
        async fn handle(&self, _: &mut Tx, _: &Envelope) -> Result<(), HandlerError> {
            Ok(())
        }
    }

    fn env(traceparent: Option<&str>) -> Envelope {
        Envelope {
            id: Uuid::from_u128(7),
            source: Source::core(),
            r#type: EventType::parse("approval.decided.v1").unwrap(),
            tenant: TenantId::parse("acme").unwrap(),
            occurred_at: OffsetDateTime::UNIX_EPOCH,
            data: serde_json::json!({}),
            traceparent: traceparent.map(|t| TraceParent::parse(t).unwrap()),
        }
    }

    /// The span `consumer.span` makes for `env`, as exported.
    fn consumed(env: &Envelope) -> SpanData {
        let exporter = InMemorySpanExporter::default();
        let provider = SdkTracerProvider::builder()
            .with_simple_exporter(exporter.clone())
            .build();
        let subscriber =
            Registry::default().with(crate::telemetry::span_layer(provider.tracer("test")));
        with_default(subscriber, || {
            consumer("agent-resume", Nothing).span(env).in_scope(|| {});
        });
        provider.force_flush().unwrap();
        let mut spans = exporter.get_finished_spans().unwrap();
        assert_eq!(spans.len(), 1, "{spans:?}");
        spans.remove(0)
    }

    #[test]
    fn a_failed_message_holds_only_its_own_group() {
        let mut held = Held::default();
        assert!(!held.holds(Some("t:conversation:1")));
        held.hold(Some("t:conversation:1"));
        assert!(held.holds(Some("t:conversation:1")));
        assert!(!held.holds(Some("t:conversation:2")));
        // A message whose group is unknown might be in the held one.
        assert!(held.holds(None));
        held.hold(None);
        assert!(held.holds(Some("t:conversation:2")));
    }

    #[test]
    fn the_handler_span_is_a_child_of_the_publishing_span() {
        let span = consumed(&env(Some(PARENT)));
        assert_eq!(
            span.span_context.trace_id(),
            TraceId::from_hex("0af7651916cd43dd8448eb211c80319c").unwrap()
        );
        assert_eq!(
            span.parent_span_id,
            SpanId::from_hex("b7ad6b7169203331").unwrap()
        );
        assert_eq!(span.name, "agent-resume approval.decided.v1");
        assert_eq!(span.span_kind, opentelemetry::trace::SpanKind::Consumer);
        let attr = |k: &str| {
            span.attributes
                .iter()
                .find(|kv| kv.key.as_str() == k)
                .map(|kv| kv.value.to_string())
        };
        assert_eq!(attr("tenant.id").as_deref(), Some("acme"));
        assert_eq!(attr("event.id"), Some(Uuid::from_u128(7).to_string()));
    }

    #[test]
    fn visibility_falls_back_to_the_sqs_default() {
        assert_eq!(visibility_secs(Some("180")), 180);
        assert_eq!(visibility_secs(Some("0")), DEFAULT_VISIBILITY);
        assert_eq!(visibility_secs(Some("soon")), DEFAULT_VISIBILITY);
        assert_eq!(visibility_secs(None), DEFAULT_VISIBILITY);
    }

    #[test]
    fn the_heartbeat_runs_at_half_the_timeout_and_at_least_each_second() {
        assert_eq!(heartbeat_every(60), Duration::from_secs(30));
        assert_eq!(heartbeat_every(181), Duration::from_secs(90));
        assert_eq!(heartbeat_every(1), Duration::from_secs(1));
    }

    #[tokio::test(start_paused = true)]
    async fn the_heartbeat_extends_until_the_work_ends_and_then_stops() {
        let beats = std::sync::atomic::AtomicUsize::new(0);
        let every = Duration::from_secs(30);
        let work = async {
            tokio::time::sleep(Duration::from_secs(95)).await;
            7
        };
        let out = heartbeat(work, every, || async {
            beats.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        })
        .await;
        assert_eq!(out, 7);
        // At 30, 60 and 90 seconds; none once the work is done.
        assert_eq!(beats.load(std::sync::atomic::Ordering::SeqCst), 3);
        tokio::time::sleep(Duration::from_secs(120)).await;
        assert_eq!(beats.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn a_hung_handler_stops_extending_after_the_max_hold() {
        let beats = std::sync::atomic::AtomicUsize::new(0);
        let work = tokio::time::sleep(Duration::from_secs(3600));
        heartbeat(work, Duration::from_secs(30), || async {
            beats.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        })
        .await;
        // 15 minutes of 30-second beats, then none for the rest of the hour.
        assert_eq!(beats.load(std::sync::atomic::Ordering::SeqCst), 30);
    }

    #[tokio::test(start_paused = true)]
    async fn quick_work_never_extends() {
        let beats = std::sync::atomic::AtomicUsize::new(0);
        let out = heartbeat(async { "done" }, Duration::from_secs(30), || async {
            beats.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        })
        .await;
        assert_eq!(out, "done");
        assert_eq!(beats.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[test]
    fn without_a_traceparent_the_handler_span_starts_a_trace() {
        let span = consumed(&env(None));
        assert_eq!(span.parent_span_id, SpanId::INVALID);
        assert!(span.span_context.is_valid());
        assert!(span.links.links.is_empty());
    }
}
