//! The consumer kit: verify the signature, deduplicate through `events_inbox` in the handler's
//! own transaction, run the handler, and quarantine what cannot be trusted or decoded.
use super::Envelope;
use super::sign::{Keyring, VerifyError};
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use aws_sdk_sqs::types::{
    ChangeMessageVisibilityBatchRequestEntry, Message, MessageSystemAttributeName,
    QueueAttributeName,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use time::OffsetDateTime;
use tracing::{Instrument, Span};
use tracing_opentelemetry::OpenTelemetrySpanExt;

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

pub struct Consumer {
    name: &'static str,
    handler: Box<dyn Handler>,
}

/// `name` keys the consumer's inbox and its queue (`MANDATE_QUEUE_<NAME>`).
pub fn consumer(name: &'static str, handler: impl Handler + 'static) -> Consumer {
    Consumer {
        name,
        handler: Box::new(handler),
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
        let verified = envelope_bytes(raw)
            .ok_or(VerifyError::Undecodable)
            .and_then(|b| keys.verify(&b, now));
        let env = match verified {
            Ok(env) => env,
            Err(reason) => return self.quarantine(store, raw, reason).await,
        };
        async {
            match self.handle(store, &env).await {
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

    async fn handle(&self, store: &Store, env: &Envelope) -> Result<Outcome, HandlerError> {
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
        self.handler.handle(&mut tx, env).await?;
        tx.commit().await.map_err(StoreError::from)?;
        Ok(Outcome::Handled)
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

    /// Makes received but unprocessed messages visible again at once.
    async fn release(&self, sqs: &aws_sdk_sqs::Client, queue: &str, rest: &[Message]) {
        let entries: Vec<_> = rest
            .iter()
            .enumerate()
            .filter_map(|(i, m)| {
                ChangeMessageVisibilityBatchRequestEntry::builder()
                    .id(i.to_string())
                    .set_receipt_handle(m.receipt_handle().map(str::to_owned))
                    .visibility_timeout(0)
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
                    "release partly failed"
                )
            }
            Ok(_) => {}
            // They reappear after their timeout instead.
            Err(e) => tracing::warn!(consumer = self.name, error = %e, "release failed"),
        }
    }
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
