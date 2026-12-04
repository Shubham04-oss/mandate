//! The consumer kit: verify the signature, deduplicate through `events_inbox` in the handler's
//! own transaction, run the handler, and quarantine what cannot be trusted or decoded.
use super::Envelope;
use super::sign::{Keyring, VerifyError};
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use aws_sdk_sqs::types::MessageSystemAttributeName;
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
    pub async fn run_sqs(
        self: Arc<Self>,
        store: Store,
        keys: Keyring,
        sqs: aws_sdk_sqs::Client,
        queue: String,
    ) {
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
            for m in messages {
                let (Some(body), Some(handle)) = (m.body(), m.receipt_handle()) else {
                    continue;
                };
                let group = m
                    .attributes()
                    .and_then(|a| a.get(&MessageSystemAttributeName::MessageGroupId))
                    .map(String::as_str);
                if held.holds(group) {
                    continue;
                }
                let outcome = self
                    .process(&store, &keys, body.as_bytes(), OffsetDateTime::now_utc())
                    .await;
                if outcome == Outcome::Failed {
                    held.hold(group);
                    continue;
                }
                if let Err(e) = sqs
                    .delete_message()
                    .queue_url(&queue)
                    .receipt_handle(handle)
                    .send()
                    .await
                {
                    tracing::error!(consumer = self.name, error = %e, "delete failed");
                }
            }
        }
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
    fn without_a_traceparent_the_handler_span_starts_a_trace() {
        let span = consumed(&env(None));
        assert_eq!(span.parent_span_id, SpanId::INVALID);
        assert!(span.span_context.is_valid());
        assert!(span.links.links.is_empty());
    }
}
