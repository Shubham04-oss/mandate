//! Sends unsent outbox rows, signed, to a sink: the EventBridge bus, or consumers in this
//! process when no bus is configured. At least once; consumers deduplicate.
use super::consume::{Consumer, Outcome};
use super::sign::{Keyring, SignedEnvelope, Signer};
use super::{Envelope, Event, EventType, TraceParent};
use crate::ids::TenantId;
use crate::store::{Store, StoreError};
use async_trait::async_trait;
use aws_sdk_eventbridgev2::operation::put_events::PutEventsOutput;
use aws_sdk_eventbridgev2::types::{PutEventsRequestEntry, PutEventsSystemMetadata};
use std::sync::Arc;
use time::OffsetDateTime;
use uuid::Uuid;

/// Rows per round; PutEvents takes at most 10 entries, so the bus sink sends in chunks.
const BATCH: i64 = 100;
const PUT_EVENTS_MAX: usize = 10;

#[derive(Debug, thiserror::Error)]
pub enum SinkError {
    #[error("event bus: {0}")]
    Bus(String),
    #[error("consumer {0} failed")]
    Consumer(&'static str),
}

#[derive(Debug, thiserror::Error)]
pub enum PublishError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Sink(#[from] SinkError),
}

/// What became of one envelope a sink was given.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Delivery {
    Sent,
    /// Not taken this time (throttled, a service error); the row is resent next round.
    Retry,
    /// Never will be: the row is set aside as failed with this error code (never content).
    Refused(String),
}

#[async_trait]
pub trait Sink: Send + Sync {
    /// One `Delivery` per envelope, in order. An error means nothing was delivered: every row
    /// stays unsent and is resent.
    async fn send(&self, batch: &[SignedEnvelope]) -> Result<Vec<Delivery>, SinkError>;
}

/// PutEvents to the enhanced custom bus: ordered by `group_id`, deduplicated by id.
pub struct BusSink {
    client: aws_sdk_eventbridgev2::Client,
    bus: String,
}

impl BusSink {
    pub fn new(aws: &aws_config::SdkConfig, bus: String) -> BusSink {
        BusSink {
            client: aws_sdk_eventbridgev2::Client::new(aws),
            bus,
        }
    }
}

/// A PutEvents entry error code that no retry can fix: the entry itself is bad.
/// Anything else (throttling, access, a deploy mid-flight) retries, so a config slip
/// can't mark every pending row failed at once.
fn permanent(code: &str) -> bool {
    code.contains("Malformed") || code.contains("InvalidArgument") || code.contains("Validation")
}

/// The code as stored: an identifier only, so nothing from the request can ride along.
fn code(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        .take(64)
        .collect()
}

/// The `k`th entry's outcome. The results come back in request order.
fn outcome(out: &PutEventsOutput, k: usize) -> Delivery {
    match out.entries().get(k) {
        Some(r) => match r.error_code() {
            None => Delivery::Sent,
            Some(c) if permanent(c) => Delivery::Refused(code(c)),
            Some(_) => Delivery::Retry,
        },
        // No result for it: sent only if the call says nothing failed.
        None if out.failed_entry_count() == 0 => Delivery::Sent,
        None => Delivery::Retry,
    }
}

/// The FIFO message group: the tenant, narrowed by the type's order key (docs/events.md rule 6).
/// Derived from the signed `data` at send time, so the envelope and its signature don't change.
/// Ids only: a tenant id (no `:`), a scope name and a uuid, at most 114 characters.
pub fn group_id(env: &Envelope) -> String {
    let scope = Event::from_envelope(env)
        .ok()
        .and_then(|e| e.order_key().scope());
    match scope {
        Some((name, id)) => format!("{}:{name}:{id}", env.tenant.as_str()),
        // Data this core can't decode keeps the widest order rather than guess.
        None => env.tenant.as_str().to_owned(),
    }
}

fn entry(s: &SignedEnvelope) -> Result<PutEventsRequestEntry, &'static str> {
    let detail = serde_json::to_string(s).map_err(|_| "encode")?;
    PutEventsRequestEntry::builder()
        .source(s.envelope.source.as_str())
        .detail_type(s.envelope.r#type.as_str())
        .detail(detail)
        .system_metadata(
            PutEventsSystemMetadata::builder()
                .event_group_id(group_id(&s.envelope))
                .deduplication_id(s.envelope.id.to_string())
                .build(),
        )
        .build()
        .map_err(|_| "entry")
}

#[async_trait]
impl Sink for BusSink {
    async fn send(&self, batch: &[SignedEnvelope]) -> Result<Vec<Delivery>, SinkError> {
        let mut out: Vec<Delivery> = Vec::with_capacity(batch.len());
        let mut stalled = false;
        for chunk in batch.chunks(PUT_EVENTS_MAX) {
            let start = out.len();
            out.resize(start + chunk.len(), Delivery::Retry);
            // After a retry, later chunks wait too, so no group's later event overtakes it.
            if stalled {
                continue;
            }
            let mut req = self.client.put_events().event_bus_arn(&self.bus);
            let mut asked = Vec::with_capacity(chunk.len());
            for (i, s) in chunk.iter().enumerate() {
                match entry(s) {
                    Ok(e) => {
                        req = req.entries(e);
                        asked.push(start + i);
                    }
                    Err(c) => out[start + i] = Delivery::Refused(c.into()),
                }
            }
            if asked.is_empty() {
                continue;
            }
            let res = match req.send().await {
                Ok(res) => res,
                // The SDK error's kind only; its text can carry request details.
                Err(e) if !out.contains(&Delivery::Sent) => {
                    return Err(SinkError::Bus(format!("{e}")));
                }
                Err(e) => {
                    tracing::warn!(error = %e, "event bus call failed; the rest is resent");
                    stalled = true;
                    continue;
                }
            };
            // ponytail: a retried entry can still be overtaken by a later one of its group in
            // the same call; PutEvents gives no way to stop that.
            for (k, pos) in asked.into_iter().enumerate() {
                out[pos] = outcome(&res, k);
                stalled |= out[pos] == Delivery::Retry;
            }
        }
        Ok(out)
    }
}

/// No bus: each envelope goes, as JSON, through the same verify-and-deduplicate path a queue
/// message takes.
pub struct InProcessSink {
    store: Store,
    keys: Keyring,
    consumers: Vec<Arc<Consumer>>,
}

impl InProcessSink {
    pub fn new(store: Store, keys: Keyring, consumers: Vec<Arc<Consumer>>) -> InProcessSink {
        InProcessSink {
            store,
            keys,
            consumers,
        }
    }
}

#[async_trait]
impl Sink for InProcessSink {
    async fn send(&self, batch: &[SignedEnvelope]) -> Result<Vec<Delivery>, SinkError> {
        let mut out = Vec::with_capacity(batch.len());
        for s in batch {
            let raw = serde_json::to_vec(s).map_err(|_| SinkError::Bus("encode".into()))?;
            for c in &self.consumers {
                let res = c
                    .process(&self.store, &self.keys, &raw, OffsetDateTime::now_utc())
                    .await;
                if res == Outcome::Failed {
                    if out.is_empty() {
                        return Err(SinkError::Consumer(c.name()));
                    }
                    // What went before is delivered; this and the rest are resent, in order.
                    tracing::warn!(
                        consumer = c.name(),
                        "event consumer failed; the rest is resent"
                    );
                    out.resize(batch.len(), Delivery::Retry);
                    return Ok(out);
                }
            }
            out.push(Delivery::Sent);
        }
        Ok(out)
    }
}

/// One round: sign and send up to `BATCH` unsent rows in order, mark what was delivered sent and
/// set aside, as failed, what never can be. Returns how many rows it settled either way. Rows
/// stay locked while sending, so a second publisher waits instead of sending them again.
pub async fn publish_pending(
    store: &Store,
    signer: &Signer,
    sink: &dyn Sink,
) -> Result<usize, PublishError> {
    let mut tx = store.begin_untenanted().await?;
    // The outbox's one RLS exception, opted into for this transaction only.
    sqlx::query("select set_config('mandate.outbox_publisher', 'on', true)")
        .execute(&mut *tx)
        .await
        .map_err(StoreError::from)?;
    type Row = (
        String,
        Uuid,
        String,
        serde_json::Value,
        OffsetDateTime,
        Option<String>,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "select tenant_id, id, type, data, created_at, traceparent from outbox \
         where sent_at is null and failed_at is null order by seq limit $1 for update",
    )
    .bind(BATCH)
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    if rows.is_empty() {
        return Ok(0);
    }
    let mut batch = Vec::with_capacity(rows.len());
    let mut ids = Vec::with_capacity(rows.len());
    let mut failed: Vec<(Uuid, String)> = Vec::new();
    for (tenant, id, ty, data, at, traceparent) in rows {
        let Ok(r#type) = EventType::parse(&ty) else {
            failed.push((id, "invalid_type".into()));
            continue;
        };
        let Ok(tenant) = TenantId::parse(&tenant) else {
            failed.push((id, "invalid_tenant".into()));
            continue;
        };
        let env = Envelope {
            id,
            source: signer.source().clone(),
            r#type,
            tenant,
            occurred_at: at,
            data,
            // Telemetry never holds up an event: a bad one only loses the trace.
            traceparent: traceparent.and_then(|t| TraceParent::parse(&t).ok()),
        };
        let Some(signed) = signer.sign(env) else {
            failed.push((id, "unsigned".into()));
            continue;
        };
        batch.push(signed);
        ids.push(id);
    }
    let delivered = if batch.is_empty() {
        Vec::new()
    } else {
        sink.send(&batch).await?
    };
    let mut sent = Vec::with_capacity(ids.len());
    // A sink that answers for fewer entries than it was given leaves the rest to retry.
    for (id, d) in ids.into_iter().zip(delivered) {
        match d {
            Delivery::Sent => sent.push(id),
            Delivery::Retry => {}
            Delivery::Refused(c) => failed.push((id, c)),
        }
    }
    sqlx::query("update outbox set sent_at = now() where id = any($1) and sent_at is null")
        .bind(&sent)
        .execute(&mut *tx)
        .await
        .map_err(StoreError::from)?;
    for (id, failure) in &failed {
        sqlx::query(
            "update outbox set failed_at = now(), failure = $2 \
             where id = $1 and sent_at is null and failed_at is null",
        )
        .bind(id)
        .bind(failure)
        .execute(&mut *tx)
        .await
        .map_err(StoreError::from)?;
    }
    tx.commit().await.map_err(StoreError::from)?;
    for (id, failure) in &failed {
        tracing::error!(event = %id, code = %failure, "outbox row failed; it will not be sent");
    }
    Ok(sent.len() + failed.len())
}

/// How far the publisher is behind: the unsent row count and the oldest unsent row's age in
/// seconds (0 when none). Consumers refuse envelopes older than `sign::MAX_AGE`, so this alarms.
pub async fn outbox_lag(store: &Store) -> Result<(i64, i64), StoreError> {
    let mut tx = store.begin_untenanted().await?;
    // Read only, so the publisher opt-in here can never mark a row.
    sqlx::query("set transaction read only")
        .execute(&mut *tx)
        .await?;
    sqlx::query("select set_config('mandate.outbox_publisher', 'on', true)")
        .execute(&mut *tx)
        .await?;
    // Only unsent rows, through the outbox_unsent partial index; a healthy outbox has few.
    let lag = sqlx::query_as(
        "select count(*), coalesce(extract(epoch from now() - min(created_at))::bigint, 0) \
         from outbox where sent_at is null",
    )
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(lag)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_sdk_eventbridgev2::types::PutEventsResultEntry;

    fn result(codes: &[Option<&str>]) -> PutEventsOutput {
        let mut b = PutEventsOutput::builder()
            .failed_entry_count(codes.iter().filter(|c| c.is_some()).count() as i32);
        for c in codes {
            let mut e = PutEventsResultEntry::builder();
            if let Some(c) = c {
                e = e
                    .error_code(*c)
                    .error_message("detail that must not be kept");
            }
            b = b.entries(e.build());
        }
        b.build()
    }

    #[test]
    fn entries_are_sent_retried_or_refused_by_their_code() {
        let out = result(&[
            None,
            Some("ThrottlingException"),
            Some("InternalException"),
            Some("ValidationException"),
            Some("AccessDeniedException"),
            Some("ConcurrentModificationException"),
            Some("MalformedDetail"),
        ]);
        assert_eq!(outcome(&out, 0), Delivery::Sent);
        assert_eq!(outcome(&out, 1), Delivery::Retry);
        assert_eq!(outcome(&out, 2), Delivery::Retry);
        assert_eq!(
            outcome(&out, 3),
            Delivery::Refused("ValidationException".into())
        );
        assert_eq!(outcome(&out, 4), Delivery::Retry);
        assert_eq!(outcome(&out, 5), Delivery::Retry);
        assert_eq!(
            outcome(&out, 6),
            Delivery::Refused("MalformedDetail".into())
        );
    }

    #[test]
    fn a_missing_result_is_sent_only_when_nothing_failed() {
        assert_eq!(outcome(&result(&[]), 0), Delivery::Sent);
        assert_eq!(outcome(&result(&[Some("X")]), 1), Delivery::Retry);
    }

    fn envelope(tenant: &str, e: &crate::events::Event) -> Envelope {
        Envelope {
            id: Uuid::from_u128(9),
            source: crate::events::Source::core(),
            r#type: EventType::parse(e.event_type()).unwrap(),
            tenant: TenantId::parse(tenant).unwrap(),
            occurred_at: OffsetDateTime::UNIX_EPOCH,
            data: e.data(),
            traceparent: None,
        }
    }

    #[test]
    fn the_group_is_the_tenant_narrowed_by_the_order_key() {
        use crate::events::Event;
        let c = Uuid::from_u128(1);
        let started = Event::ConversationStarted {
            conversation: c,
            channel: None,
            handoff_from: None,
        };
        let finished = Event::ConversationFinished { conversation: c };
        let other = Event::ConversationFinished {
            conversation: Uuid::from_u128(2),
        };
        let g = group_id(&envelope("acme", &started));
        assert_eq!(g, format!("acme:conversation:{c}"));
        assert_eq!(g, group_id(&envelope("acme", &finished)));
        assert_ne!(g, group_id(&envelope("acme", &other)));
        // The same conversation id in another tenant is another group.
        assert_ne!(g, group_id(&envelope("beta", &started)));
        let removed = Event::MemberRemoved {
            member: crate::ids::MemberId::parse("m1").unwrap(),
            actor: crate::events::Actor::Directory,
        };
        assert_eq!(group_id(&envelope("acme", &removed)), "acme");
    }

    #[test]
    fn data_that_does_not_decode_keeps_the_tenant_group() {
        let mut env = envelope(
            "acme",
            &crate::events::Event::ApprovalExpired {
                approval: Uuid::from_u128(1),
            },
        );
        env.data = serde_json::json!({ "approval": "not a uuid" });
        assert_eq!(group_id(&env), "acme");
    }

    /// SQS: at most 128 characters, alphanumerics and punctuation; ours are ids only.
    #[test]
    fn every_group_fits_sqs() {
        let tenant = "t".repeat(64);
        for e in crate::events::samples() {
            let g = group_id(&envelope(&tenant, &e));
            assert!(g.len() <= 128, "{g}");
            assert!(
                g.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':')),
                "{g}"
            );
        }
    }

    #[test]
    fn a_stored_code_is_an_identifier_only() {
        assert_eq!(code("Bad Request: {\"to\":\"a@b\"}"), "BadRequesttoab");
        assert_eq!(code(&"A".repeat(100)).len(), 64);
    }
}
