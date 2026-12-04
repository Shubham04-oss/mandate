//! Live tests: need DATABASE_URL (a superuser), run with `--ignored`.
mod common;
use async_trait::async_trait;
use common::app_store;
use ed25519_dalek::SigningKey;
use mandate::events::consume::{Consumer, Outcome};
use mandate::events::posthog::Posthog;
use mandate::events::publisher::{
    Delivery, InProcessSink, Sink, SinkError, group_id, outbox_lag, publish_pending,
};
use mandate::events::sign::{Keyring, SignedEnvelope, Signer};
use mandate::events::{
    Actor, Envelope, Event, EventType, Handler, HandlerError, Source, batch_consumer, consumer,
    publish,
};
use mandate::ids::{AgentId, MemberId, TenantId};
use mandate::store::{Store, Tx};
use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use uuid::Uuid;

/// Publisher rounds take every tenant's unsent rows; run them one test at a time.
static PUBLISHER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}

fn member(s: &str) -> MemberId {
    MemberId::parse(s).unwrap()
}

/// A fresh key per test; never a fixed one.
fn key() -> SigningKey {
    let mut b = [0u8; 32];
    b[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    b[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    SigningKey::from_bytes(&b)
}

fn keys_for(signer: &Signer) -> Keyring {
    let mut k = Keyring::default();
    k.add(signer.source().clone(), signer.verifying_key());
    k
}

fn unique(prefix: &str) -> &'static str {
    Box::leak(format!("{prefix}-{}", Uuid::new_v4().simple()).into_boxed_str())
}

async fn publish_one(store: &Store, t: &TenantId, e: Event) {
    let mut tx = store.begin(t).await.unwrap();
    publish(&mut tx, e).await.unwrap();
    tx.commit().await.unwrap();
}

async fn count(store: &Store, t: &TenantId, sql: &'static str) -> i64 {
    let mut tx = store.begin(t).await.unwrap();
    sqlx::query_scalar(sql).fetch_one(&mut *tx).await.unwrap()
}

fn signed(signer: &Signer, t: &TenantId, e: &Event) -> Vec<u8> {
    let env = Envelope {
        id: Uuid::new_v4(),
        source: Source::core(),
        r#type: EventType::parse(e.event_type()).unwrap(),
        tenant: t.clone(),
        occurred_at: OffsetDateTime::now_utc(),
        data: e.data(),
        traceparent: None,
    };
    serde_json::to_vec(&signer.sign(env).unwrap()).unwrap()
}

fn started(n: u128) -> Event {
    Event::ConversationStarted {
        conversation: Uuid::from_u128(n),
        channel: None,
        handoff_from: None,
    }
}

/// Counts calls, checks the transaction is the event's tenant, and fails while `fail` > 0.
#[derive(Clone, Default)]
struct Counting {
    calls: Arc<AtomicUsize>,
    fail: Arc<AtomicUsize>,
    seen: Arc<Mutex<Vec<Envelope>>>,
}

#[async_trait]
impl Handler for Counting {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        let t: String = sqlx::query_scalar("select current_setting('mandate.tenant')")
            .fetch_one(&mut **tx)
            .await
            .map_err(mandate::store::StoreError::from)?;
        assert_eq!(t, env.tenant.as_str());
        if self.fail.load(Ordering::SeqCst) > 0 {
            self.fail.fetch_sub(1, Ordering::SeqCst);
            return Err(HandlerError::Retry("not yet".into()));
        }
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.seen.lock().unwrap().push(env.clone());
        Ok(())
    }
}

#[derive(Default)]
struct Recording(Mutex<Vec<SignedEnvelope>>);

#[async_trait]
impl Sink for Recording {
    async fn send(&self, batch: &[SignedEnvelope]) -> Result<Vec<Delivery>, SinkError> {
        self.0.lock().unwrap().extend_from_slice(batch);
        Ok(vec![Delivery::Sent; batch.len()])
    }
}

struct Failing;

#[async_trait]
impl Sink for Failing {
    async fn send(&self, _: &[SignedEnvelope]) -> Result<Vec<Delivery>, SinkError> {
        Err(SinkError::Bus("down".into()))
    }
}

async fn drain(store: &Store, signer: &Signer, sink: &dyn Sink) {
    while publish_pending(store, signer, sink).await.unwrap() > 0 {}
}

#[tokio::test]
#[ignore]
async fn publish_writes_in_the_callers_transaction() {
    let store = app_store().await;
    let t = tenant();
    let mut tx = store.begin(&t).await.unwrap();
    publish(&mut tx, started(1)).await.unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(count(&store, &t, "select count(*) from outbox").await, 0);

    publish_one(&store, &t, started(1)).await;
    let mut tx = store.begin(&t).await.unwrap();
    let (ty, data, tenant_id): (String, serde_json::Value, String) =
        sqlx::query_as("select type, data, tenant_id from outbox")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(ty, "conversation.started.v1");
    assert_eq!(data, started(1).data());
    assert_eq!(tenant_id, t.as_str());
}

#[tokio::test]
#[ignore]
async fn publish_without_a_tenant_fails() {
    let store = app_store().await;
    let mut tx = store.begin_untenanted().await.unwrap();
    assert!(publish(&mut tx, started(1)).await.is_err());
}

#[tokio::test]
#[ignore]
async fn outbox_is_tenant_isolated() {
    let store = app_store().await;
    let (a, b) = (tenant(), tenant());
    publish_one(&store, &a, started(1)).await;
    assert_eq!(count(&store, &b, "select count(*) from outbox").await, 0);
    assert_eq!(count(&store, &a, "select count(*) from outbox").await, 1);
}

#[tokio::test]
#[ignore]
async fn lifecycle_events_land_in_lifecycle_log() {
    let store = app_store().await;
    let t = tenant();
    let mut tx = store.begin(&t).await.unwrap();
    for e in [
        Event::OrganizationCreated {
            actor: Actor::Member(member("m1")),
        },
        Event::MemberCreated {
            member: member("m1"),
            actor: Actor::Member(member("m1")),
        },
        Event::MemberRemoved {
            member: member("m2"),
            actor: Actor::Directory,
        },
        Event::ApprovalRequested {
            approval: Uuid::new_v4(),
            agent: AgentId::parse("a1").unwrap(),
            tool: None,
        },
    ] {
        publish(&mut tx, e).await.unwrap();
    }
    tx.commit().await.unwrap();

    let mut tx = store.begin(&t).await.unwrap();
    let rows: Vec<(String, Option<String>, String, Option<String>)> = sqlx::query_as(
        "select l.type, l.member, l.actor_kind, l.actor_member from lifecycle_log l \
         join outbox o on o.tenant_id = l.tenant_id and o.id = l.event_id order by o.seq",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    let s = |x: &str| Some(x.to_owned());
    assert_eq!(
        rows,
        vec![
            (
                "organization.created.v1".into(),
                None,
                "member".into(),
                s("m1")
            ),
            (
                "member.created.v1".into(),
                s("m1"),
                "member".into(),
                s("m1")
            ),
            (
                "member.removed.v1".into(),
                s("m2"),
                "directory".into(),
                None
            ),
        ]
    );
    assert_eq!(count(&store, &t, "select count(*) from outbox").await, 4);
}

#[tokio::test]
#[ignore]
async fn app_role_cannot_edit_lifecycle_log() {
    let store = app_store().await;
    let t = tenant();
    publish_one(
        &store,
        &t,
        Event::MemberCreated {
            member: member("m1"),
            actor: Actor::System,
        },
    )
    .await;
    for sql in [
        "update lifecycle_log set member = 'm9'",
        "delete from lifecycle_log",
        // The outbox is not editable either, beyond marking a row sent.
        "update outbox set data = '{}'::jsonb",
        "delete from outbox",
    ] {
        let mut tx = store.begin(&t).await.unwrap();
        let err = sqlx::query(sql).execute(&mut *tx).await.unwrap_err();
        let code = err.as_database_error().and_then(|e| e.code());
        assert_eq!(code.as_deref(), Some("42501"), "{sql}: {err}");
    }
}

#[tokio::test]
#[ignore]
async fn publisher_sends_in_order_per_tenant() {
    let _one = PUBLISHER.lock().await;
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let (a, b) = (tenant(), tenant());
    // Interleaved across tenants and transactions.
    for (t, n) in [(&a, 1), (&b, 101), (&a, 2), (&b, 102), (&a, 3)] {
        publish_one(&store, t, started(n)).await;
    }
    let sink = Recording::default();
    drain(&store, &signer, &sink).await;

    let keys = keys_for(&signer);
    let sent = sink.0.lock().unwrap().clone();
    for (t, want) in [(&a, vec![1u128, 2, 3]), (&b, vec![101, 102])] {
        let got: Vec<u128> = sent
            .iter()
            .filter(|s| &s.envelope.tenant == t)
            .map(|s| {
                // What went out verifies, and is exactly the stored event.
                let raw = serde_json::to_vec(s).unwrap();
                let env = keys.verify(&raw, OffsetDateTime::now_utc()).unwrap();
                match Event::from_envelope(&env).unwrap() {
                    Event::ConversationStarted { conversation, .. } => conversation.as_u128(),
                    other => panic!("{other:?}"),
                }
            })
            .collect();
        assert_eq!(got, want);
        assert_eq!(
            count(
                &store,
                t,
                "select count(*) from outbox where sent_at is null"
            )
            .await,
            0
        );
    }
    // Nothing left: a second round sends nothing again.
    let again = Recording::default();
    drain(&store, &signer, &again).await;
    assert!(
        again
            .0
            .lock()
            .unwrap()
            .iter()
            .all(|s| s.envelope.tenant != a && s.envelope.tenant != b)
    );
}

#[tokio::test]
#[ignore]
async fn each_conversation_of_a_tenant_is_its_own_group() {
    let _one = PUBLISHER.lock().await;
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let t = tenant();
    let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
    let removed = Event::MemberRemoved {
        member: member("m1"),
        actor: Actor::Directory,
    };
    for e in [
        started(a.as_u128()),
        started(b.as_u128()),
        Event::ConversationFinished { conversation: a },
        removed,
    ] {
        publish_one(&store, &t, e).await;
    }
    let sink = Recording::default();
    drain(&store, &signer, &sink).await;

    let groups: Vec<(String, String)> = sink
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.envelope.tenant == t)
        .map(|s| (s.envelope.r#type.to_string(), group_id(&s.envelope)))
        .collect();
    let ga = format!("{t}:conversation:{a}");
    let gb = format!("{t}:conversation:{b}");
    assert_eq!(
        groups,
        vec![
            ("conversation.started.v1".into(), ga.clone()),
            ("conversation.started.v1".into(), gb),
            ("conversation.finished.v1".into(), ga),
            ("member.removed.v1".into(), t.to_string()),
        ]
    );
}

#[tokio::test]
#[ignore]
async fn failed_send_keeps_rows_unsent() {
    let _one = PUBLISHER.lock().await;
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let t = tenant();
    publish_one(&store, &t, started(7)).await;
    assert!(publish_pending(&store, &signer, &Failing).await.is_err());
    assert_eq!(
        count(
            &store,
            &t,
            "select count(*) from outbox where sent_at is null"
        )
        .await,
        1
    );
    let sink = Recording::default();
    drain(&store, &signer, &sink).await;
    assert_eq!(
        sink.0
            .lock()
            .unwrap()
            .iter()
            .filter(|s| s.envelope.tenant == t)
            .count(),
        1
    );
}

/// Refuses, for good, the events in `refuse`; delivers everything else.
struct Refusing(Vec<Uuid>, Recording);

#[async_trait]
impl Sink for Refusing {
    async fn send(&self, batch: &[SignedEnvelope]) -> Result<Vec<Delivery>, SinkError> {
        let mut out = Vec::new();
        for s in batch {
            if self.0.contains(&s.envelope.id) {
                out.push(Delivery::Refused("ValidationException".into()));
            } else {
                self.1.0.lock().unwrap().push(s.clone());
                out.push(Delivery::Sent);
            }
        }
        Ok(out)
    }
}

/// Delivers the first of tenant `.0`'s events in each batch and asks to retry the rest of them,
/// like a bus that took the first chunk and then throttled.
struct Partial(TenantId, Recording);

#[async_trait]
impl Sink for Partial {
    async fn send(&self, batch: &[SignedEnvelope]) -> Result<Vec<Delivery>, SinkError> {
        let mut first = true;
        let mut out = Vec::new();
        for s in batch {
            if s.envelope.tenant == self.0 && !std::mem::take(&mut first) {
                out.push(Delivery::Retry);
            } else {
                self.1.0.lock().unwrap().push(s.clone());
                out.push(Delivery::Sent);
            }
        }
        Ok(out)
    }
}

async fn outbox_ids(store: &Store, t: &TenantId) -> Vec<Uuid> {
    let mut tx = store.begin(t).await.unwrap();
    sqlx::query_scalar("select id from outbox order by seq")
        .fetch_all(&mut *tx)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore]
async fn a_refused_row_no_longer_blocks_the_rest() {
    let _one = PUBLISHER.lock().await;
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let t = tenant();
    for n in [11, 12, 13] {
        publish_one(&store, &t, started(n)).await;
    }
    let ids = outbox_ids(&store, &t).await;
    let sink = Refusing(vec![ids[1]], Recording::default());
    drain(&store, &signer, &sink).await;

    let sent: Vec<Uuid> = sink
        .1
        .0
        .lock()
        .unwrap()
        .iter()
        .map(|s| s.envelope.id)
        .collect();
    assert!(sent.contains(&ids[0]) && sent.contains(&ids[2]));
    let mut tx = store.begin(&t).await.unwrap();
    let rows: Vec<(Uuid, bool, bool, Option<String>)> = sqlx::query_as(
        "select id, sent_at is not null, failed_at is not null, failure from outbox order by seq",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    assert_eq!(
        rows,
        vec![
            (ids[0], true, false, None),
            (ids[1], false, true, Some("ValidationException".into())),
            (ids[2], true, false, None),
        ]
    );
    drop(tx);
    // A failed row is not picked again.
    let again = Recording::default();
    drain(&store, &signer, &again).await;
    assert!(
        again
            .0
            .lock()
            .unwrap()
            .iter()
            .all(|s| s.envelope.id != ids[1])
    );
}

#[tokio::test]
#[ignore]
async fn a_bad_row_is_set_aside() {
    let _one = PUBLISHER.lock().await;
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let t = tenant();
    publish_one(&store, &t, started(21)).await;
    // A type this core cannot parse, written behind the publisher's back.
    let bad = Uuid::new_v4();
    sqlx::query(
        "insert into outbox (tenant_id, id, type, data) values ($1, $2, 'not a type', '{}')",
    )
    .bind(t.as_str())
    .bind(bad)
    .execute(&common::admin_pool().await)
    .await
    .unwrap();
    publish_one(&store, &t, started(22)).await;
    let sink = Recording::default();
    drain(&store, &signer, &sink).await;

    let sent = sink
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.envelope.tenant == t)
        .count();
    assert_eq!(sent, 2);
    let mut tx = store.begin(&t).await.unwrap();
    let failure: Option<String> = sqlx::query_scalar("select failure from outbox where id = $1")
        .bind(bad)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(failure.as_deref(), Some("invalid_type"));
}

#[tokio::test]
#[ignore]
async fn delivered_rows_are_marked_sent_when_others_must_retry() {
    let _one = PUBLISHER.lock().await;
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let t = tenant();
    for n in [31, 32, 33] {
        publish_one(&store, &t, started(n)).await;
    }
    let ids = outbox_ids(&store, &t).await;
    let sink = Partial(t.clone(), Recording::default());
    assert!(publish_pending(&store, &signer, &sink).await.unwrap() > 0);
    assert_eq!(
        count(
            &store,
            &t,
            "select count(*) from outbox where sent_at is null"
        )
        .await,
        2
    );
    // The next round sends only what was left, in order, and never the delivered one again.
    let rest = Recording::default();
    drain(&store, &signer, &rest).await;
    let resent: Vec<Uuid> = rest
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.envelope.tenant == t)
        .map(|s| s.envelope.id)
        .collect();
    assert_eq!(resent, ids[1..].to_vec());
}

#[tokio::test]
#[ignore]
async fn in_process_delivery_reaches_the_handler() {
    let _one = PUBLISHER.lock().await;
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let t = tenant();
    let h = Counting::default();
    let sink = InProcessSink::new(
        store.clone(),
        keys_for(&signer),
        vec![Arc::new(consumer(unique("inproc"), h.clone()))],
    );
    publish_one(&store, &t, started(5)).await;
    drain(&store, &signer, &sink).await;
    let seen = h.seen.lock().unwrap().clone();
    let mine: Vec<_> = seen.iter().filter(|e| e.tenant == t).collect();
    assert_eq!(mine.len(), 1);
    assert_eq!(Event::from_envelope(mine[0]).unwrap(), started(5));
}

/// One trace from the request that publishes to the handler that reacts (ORY-117).
#[tokio::test]
#[ignore]
async fn the_trace_runs_from_the_publishing_span_to_the_handler() {
    use opentelemetry::trace::{TraceContextExt, TracerProvider as _};
    use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider};
    use tracing::Instrument;
    use tracing_opentelemetry::OpenTelemetrySpanExt;
    use tracing_subscriber::layer::SubscriberExt;

    let _one = PUBLISHER.lock().await;
    let exporter = InMemorySpanExporter::default();
    let provider = SdkTracerProvider::builder()
        .with_simple_exporter(exporter.clone())
        .build();
    // Global, not scoped: tracing caches a callsite's interest process-wide from the first thread
    // to reach it, so a parallel test without a subscriber could disable `event.consume` for all.
    tracing::subscriber::set_global_default(
        tracing_subscriber::Registry::default()
            .with(tracing_opentelemetry::layer().with_tracer(provider.tracer("test"))),
    )
    .unwrap();
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let t = tenant();
    let request = tracing::info_span!("request");
    publish_one(&store, &t, started(10))
        .instrument(request.clone())
        .await;
    let parent = request.context().span().span_context().clone();
    publish_one(&store, &t, started(11)).await;

    // Sent outside any span: the traceparent comes from the outbox row, not the publisher.
    let sent = Recording::default();
    drain(&store, &signer, &sent).await;
    let mine: Vec<SignedEnvelope> = sent
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.envelope.tenant == t)
        .cloned()
        .collect();
    let [traced, untraced] = mine.as_slice() else {
        panic!("{mine:?}")
    };
    assert_eq!(
        traced.envelope.traceparent.as_ref().map(|t| t.as_str()),
        Some(format!("00-{}-{}-01", parent.trace_id(), parent.span_id()).as_str())
    );
    assert_eq!(untraced.envelope.traceparent, None);

    let name = unique("traced");
    let c = consumer(name, Counting::default());
    for s in &mine {
        let raw = serde_json::to_vec(s).unwrap();
        let out = c
            .process(&store, &keys_for(&signer), &raw, OffsetDateTime::now_utc())
            .await;
        assert_eq!(out, Outcome::Handled);
    }
    provider.force_flush().unwrap();
    let handled: Vec<_> = exporter
        .get_finished_spans()
        .unwrap()
        .into_iter()
        .filter(|x| x.name == format!("{name} conversation.started.v1"))
        .collect();
    let [child, root] = handled.as_slice() else {
        panic!("{handled:?}")
    };
    assert_eq!(child.span_context.trace_id(), parent.trace_id());
    assert_eq!(child.parent_span_id, parent.span_id());
    assert_ne!(root.span_context.trace_id(), parent.trace_id());
    assert_eq!(root.parent_span_id, opentelemetry::trace::SpanId::INVALID);
}

#[tokio::test]
#[ignore]
async fn replayed_event_is_skipped() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let t = tenant();
    let h = Counting::default();
    let c = consumer(unique("replay"), h.clone());
    let raw = signed(&signer, &t, &started(1));
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Skipped);
    // The same event wrapped as an EventBridge delivery is still the same event.
    let wrapped = serde_json::to_vec(&serde_json::json!({
        "detail-type": "conversation.started.v1",
        "detail": serde_json::from_slice::<serde_json::Value>(&raw).unwrap(),
    }))
    .unwrap();
    assert_eq!(
        c.process(&store, &keys, &wrapped, now).await,
        Outcome::Skipped
    );
    // Concurrent duplicate deliveries: exactly one handles it.
    let raw2 = signed(&signer, &t, &started(2));
    let (x, y) = tokio::join!(
        c.process(&store, &keys, &raw2, now),
        c.process(&store, &keys, &raw2, now)
    );
    let mut got = [x, y];
    got.sort_by_key(|o| *o == Outcome::Skipped);
    assert_eq!(got, [Outcome::Handled, Outcome::Skipped]);
    assert_eq!(h.calls.load(Ordering::SeqCst), 2);
    // Another consumer keeps its own inbox.
    let other = consumer(unique("replay-other"), h.clone());
    assert_eq!(
        other.process(&store, &keys, &raw, now).await,
        Outcome::Handled
    );
}

async fn quarantined(name: &str) -> Vec<String> {
    // The app role may only insert there; read as the superuser.
    sqlx::query_scalar("select reason from events_quarantine where consumer = $1 order by id")
        .bind(name)
        .fetch_all(&common::admin_pool().await)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore]
async fn bad_signature_is_quarantined() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let t = tenant();
    let h = Counting::default();
    let name = unique("forged");
    let c = consumer(name, h.clone());
    let now = OffsetDateTime::now_utc();

    let good: serde_json::Value =
        serde_json::from_slice(&signed(&signer, &t, &started(1))).unwrap();
    let mut tampered = good.clone();
    tampered["tenant"] = tenant().as_str().into();
    let mut unsigned = good.clone();
    unsigned.as_object_mut().unwrap().remove("signature");
    let stranger = Signer::new(Source::core(), key());
    let foreign: serde_json::Value =
        serde_json::from_slice(&signed(&stranger, &t, &started(1))).unwrap();
    for bad in [tampered, unsigned, foreign] {
        let raw = serde_json::to_vec(&bad).unwrap();
        assert_eq!(
            c.process(&store, &keys, &raw, now).await,
            Outcome::Quarantined
        );
    }
    assert_eq!(h.calls.load(Ordering::SeqCst), 0);
    assert_eq!(
        quarantined(name).await,
        vec!["bad signature", "unsigned", "unknown key"]
    );
    // A forged copy marked nothing: the genuine event is still handled.
    let raw = serde_json::to_vec(&good).unwrap();
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
}

#[tokio::test]
#[ignore]
async fn undecodable_message_is_quarantined() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let h = Counting::default();
    let name = unique("garbage");
    let c = consumer(name, h.clone());
    let now = OffsetDateTime::now_utc();
    for raw in [&b"not json"[..], b"{\"detail\": 5}", b"[]"] {
        assert_eq!(
            c.process(&store, &keys, raw, now).await,
            Outcome::Quarantined
        );
    }
    assert_eq!(h.calls.load(Ordering::SeqCst), 0);
    assert_eq!(quarantined(name).await.len(), 3);
}

#[derive(Clone, Default)]
struct Lines(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Lines {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
#[ignore]
async fn a_quarantine_logs_the_line_the_alarms_match() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let name = unique("alarmed");
    let c = consumer(name, Counting::default());
    let stranger = Signer::new(Source::core(), key());
    let foreign = signed(&stranger, &tenant(), &started(1));
    // The production JSON format; a current-thread runtime keeps the whole call on this thread.
    let lines = Lines::default();
    let writer = lines.clone();
    let traces = opentelemetry_sdk::trace::SdkTracerProvider::builder().build();
    let subscriber = mandate::telemetry::subscriber(&traces, None, None, move || writer.clone());
    let _guard = tracing::subscriber::set_default(subscriber);
    assert_eq!(
        c.process(&store, &keys, &foreign, OffsetDateTime::now_utc())
            .await,
        Outcome::Quarantined
    );
    let out = String::from_utf8(lines.0.lock().unwrap().clone()).unwrap();
    let line: serde_json::Value = out
        .lines()
        .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap())
        .find(|l| l["fields"]["message"] == "event quarantined")
        .expect("a quarantine line");
    // infra/envs/dev/alarms.tf matches $.fields.message and $.fields.reason.
    assert_eq!(line["fields"]["reason"], "unknown_key");
    assert_eq!(line["fields"]["consumer"], name);
    assert_eq!(line["level"], "WARN");
}

#[tokio::test]
#[ignore]
async fn outbox_lag_reports_the_oldest_unsent_event() {
    let _one = PUBLISHER.lock().await;
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    drain(&store, &signer, &Recording::default()).await;
    let t = tenant();
    publish_one(&store, &t, started(1)).await;
    // As if the publisher had stalled for an hour.
    sqlx::query("update outbox set created_at = now() - interval '1 hour' where tenant_id = $1")
        .bind(t.as_str())
        .execute(&common::admin_pool().await)
        .await
        .unwrap();
    let (unsent, oldest) = outbox_lag(&store).await.unwrap();
    assert!(unsent >= 1, "{unsent}");
    assert!((3600..3700).contains(&oldest), "{oldest}");
    drain(&store, &signer, &Recording::default()).await;
    let (unsent, oldest) = outbox_lag(&store).await.unwrap();
    // Only events other test binaries published since the drain can remain.
    assert!(oldest < 3600, "{unsent} {oldest}");
}

#[tokio::test]
#[ignore]
async fn handler_failure_retries() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let t = tenant();
    let h = Counting::default();
    h.fail.store(1, Ordering::SeqCst);
    let c = consumer(unique("retry"), h.clone());
    let raw = signed(&signer, &t, &started(1));
    let now = OffsetDateTime::now_utc();
    // The failed attempt rolled back its inbox row, so the redelivery is handled.
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Failed);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Skipped);
    assert_eq!(h.calls.load(Ordering::SeqCst), 1);
}

// ---- posthog ----

/// A local PostHog `/batch/` endpoint: keeps every body it is sent and answers `status`.
struct FakePosthog {
    url: url::Url,
    got: Arc<Mutex<Vec<serde_json::Value>>>,
    status: Arc<AtomicU16>,
    /// At each call, how many of its events' inbox rows were committed, claimed and held by no
    /// transaction (other tests run in parallel, so only this call's own rows are looked at).
    open: Arc<Mutex<Vec<i64>>>,
}

async fn fake_posthog() -> FakePosthog {
    let got = Arc::new(Mutex::new(Vec::new()));
    let status = Arc::new(AtomicU16::new(200));
    let open = Arc::new(Mutex::new(Vec::new()));
    let admin = common::admin_pool().await;
    let (seen, answer, during) = (got.clone(), status.clone(), open.clone());
    let app = axum::Router::new().route(
        "/batch/",
        axum::routing::post(move |axum::Json(v): axum::Json<serde_json::Value>| {
            let (seen, answer, during, admin) =
                (seen.clone(), answer.clone(), during.clone(), admin.clone());
            async move {
                let ids: Vec<Uuid> = v["batch"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|c| Uuid::parse_str(c["uuid"].as_str().unwrap()).unwrap())
                    .collect();
                // `nowait` fails if any transaction still holds a row; uncommitted rows are unseen.
                let mut tx = admin.begin().await.unwrap();
                let free: Result<Vec<Uuid>, _> = sqlx::query_scalar(
                    "select event_id from events_inbox where consumer = 'posthog' \
                     and event_id = any($1) and claimed_until is not null for update nowait",
                )
                .bind(&ids)
                .fetch_all(&mut *tx)
                .await;
                drop(tx);
                let n = free.map_or(-1, |r| i64::try_from(r.len()).unwrap());
                during
                    .lock()
                    .unwrap()
                    .push(n - i64::try_from(ids.len()).unwrap());
                seen.lock().unwrap().push(v);
                axum::http::StatusCode::from_u16(answer.load(Ordering::SeqCst)).unwrap()
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    FakePosthog {
        url: format!("http://{addr}/batch/").parse().unwrap(),
        got,
        status,
        open,
    }
}

impl FakePosthog {
    fn consumer(&self) -> Consumer {
        batch_consumer(
            "posthog",
            Posthog::at(self.url.clone(), "phc_test".into()).unwrap(),
        )
    }

    /// The PostHog event uuids of each call, in order.
    fn calls(&self) -> Vec<Vec<String>> {
        self.got
            .lock()
            .unwrap()
            .iter()
            .map(|b| {
                b["batch"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|e| e["uuid"].as_str().unwrap().to_owned())
                    .collect()
            })
            .collect()
    }

    /// Every PostHog event uuid received, in order.
    fn uuids(&self) -> Vec<String> {
        self.calls().concat()
    }
}

/// The id of a signed delivery.
fn id_of(raw: &[u8]) -> String {
    let v: serde_json::Value = serde_json::from_slice(raw).unwrap();
    v["id"].as_str().unwrap().to_owned()
}

#[tokio::test]
#[ignore]
async fn posthog_sends_a_redelivered_event_once() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let ph = fake_posthog().await;
    let c = ph.consumer();
    let raw = signed(&signer, &tenant(), &started(1));
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Skipped);
    assert_eq!(ph.uuids(), vec![id_of(&raw)]);
}

#[tokio::test]
#[ignore]
async fn posthog_never_sends_a_forged_or_stale_event() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let ph = fake_posthog().await;
    let c = ph.consumer();
    let raw = signed(&signer, &tenant(), &started(1));
    common::untrusted_copies_are_quarantined(&c, &store, &keys, &raw).await;
    assert!(ph.uuids().is_empty());
    // No copy marked the event handled: the genuine delivery is still sent.
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
    assert_eq!(ph.uuids(), vec![id_of(&raw)]);
}

#[tokio::test]
#[ignore]
async fn posthog_leaves_a_failed_send_for_redelivery() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let ph = fake_posthog().await;
    let c = ph.consumer();
    let raw = signed(&signer, &tenant(), &started(1));
    let now = OffsetDateTime::now_utc();
    ph.status.store(503, Ordering::SeqCst);
    // Not acked: every delivery fails while PostHog does, so the queue retries, then dead-letters.
    for _ in 0..2 {
        assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Failed);
    }
    ph.status.store(200, Ordering::SeqCst);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Skipped);
    // Three attempts, one event: PostHog drops a repeated uuid, so it counts once.
    assert_eq!(ph.uuids(), vec![id_of(&raw); 3]);
}

#[tokio::test]
#[ignore]
async fn posthog_holds_no_transaction_during_the_call() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let ph = fake_posthog().await;
    let c = ph.consumer();
    let raw = signed(&signer, &tenant(), &started(1));
    let now = OffsetDateTime::now_utc();
    ph.status.store(503, Ordering::SeqCst);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Failed);
    ph.status.store(200, Ordering::SeqCst);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
    // The claim committed before each call, and nothing else stayed open across it.
    assert_eq!(*ph.open.lock().unwrap(), vec![0, 0]);
}

#[tokio::test]
#[ignore]
async fn posthog_sends_a_received_batch_in_one_call() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let ph = fake_posthog().await;
    let c = ph.consumer();
    let t = tenant();
    let fresh: Vec<Vec<u8>> = (1..=4).map(|n| signed(&signer, &t, &started(n))).collect();
    let done = signed(&signer, &t, &started(5));
    // Handled before the claims existed: its inbox row has no claim, so it is done.
    sqlx::query("insert into events_inbox (consumer, event_id) values ('posthog', $1)")
        .bind(Uuid::parse_str(&id_of(&done)).unwrap())
        .execute(&common::admin_pool().await)
        .await
        .unwrap();
    let mut forged: serde_json::Value = serde_json::from_slice(&fresh[0]).unwrap();
    forged["tenant"] = "t-other".into();
    let forged = serde_json::to_vec(&forged).unwrap();
    let mut raws: Vec<&[u8]> = fresh.iter().map(Vec::as_slice).collect();
    raws.extend([done.as_slice(), forged.as_slice(), fresh[1].as_slice()]);
    let now = OffsetDateTime::now_utc();
    use Outcome::*;
    assert_eq!(
        c.process_batch(&store, &keys, &raws, now).await,
        [
            Handled,
            Handled,
            Handled,
            Handled,
            Skipped,
            Quarantined,
            Skipped
        ]
    );
    // One call with each fresh event once; nothing for the done, forged or repeated copy.
    assert_eq!(
        ph.calls(),
        vec![fresh.iter().map(|r| id_of(r)).collect::<Vec<_>>()]
    );
    assert_eq!(
        c.process_batch(&store, &keys, &raws[..4], now).await,
        [Skipped; 4]
    );
    assert_eq!(ph.calls().len(), 1);
}

#[tokio::test]
#[ignore]
async fn posthog_retries_a_failed_batch_and_then_sends_it_once() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let ph = fake_posthog().await;
    let c = ph.consumer();
    let t = tenant();
    let fresh: Vec<Vec<u8>> = (1..=3).map(|n| signed(&signer, &t, &started(n))).collect();
    let raws: Vec<&[u8]> = fresh.iter().map(Vec::as_slice).collect();
    let ids: Vec<String> = fresh.iter().map(|r| id_of(r)).collect();
    let now = OffsetDateTime::now_utc();
    ph.status.store(503, Ordering::SeqCst);
    // The claims committed before the call; the failure releases them, so the retry isn't skipped.
    assert_eq!(
        c.process_batch(&store, &keys, &raws, now).await,
        [Outcome::Failed; 3]
    );
    ph.status.store(200, Ordering::SeqCst);
    assert_eq!(
        c.process_batch(&store, &keys, &raws, now).await,
        [Outcome::Handled; 3]
    );
    assert_eq!(
        c.process_batch(&store, &keys, &raws, now).await,
        [Outcome::Skipped; 3]
    );
    assert_eq!(ph.calls(), vec![ids.clone(), ids]);
}

#[tokio::test]
#[ignore]
async fn posthog_waits_out_a_live_claim_and_takes_a_lapsed_one() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let ph = fake_posthog().await;
    let c = ph.consumer();
    let raw = signed(&signer, &tenant(), &started(1));
    let id = Uuid::parse_str(&id_of(&raw)).unwrap();
    let admin = common::admin_pool().await;
    // Another attempt holds it (or crashed holding it): neither skipped nor sent twice at once.
    sqlx::query("select claim_events('posthog', $1, 300)")
        .bind(vec![id])
        .execute(&admin)
        .await
        .unwrap();
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Failed);
    assert!(ph.uuids().is_empty());
    sqlx::query(
        "update events_inbox set claimed_until = now() - interval '1 second' \
         where consumer = 'posthog' and event_id = $1",
    )
    .bind(id)
    .execute(&admin)
    .await
    .unwrap();
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Skipped);
    assert_eq!(ph.uuids(), vec![id.to_string()]);
}

#[tokio::test]
#[ignore]
async fn the_app_role_cannot_undo_a_handled_event() {
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let keys = keys_for(&signer);
    let ph = fake_posthog().await;
    let c = ph.consumer();
    let raw = signed(&signer, &tenant(), &started(1));
    let id = Uuid::parse_str(&id_of(&raw)).unwrap();
    let now = OffsetDateTime::now_utc();
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Handled);
    let mut tx = store.begin_untenanted().await.unwrap();
    // Neither a release nor the table itself turns a done row back into a claim.
    sqlx::query("select release_events('posthog', $1)")
        .bind(vec![id])
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let mut tx = store.begin_untenanted().await.unwrap();
    let update = sqlx::query("update events_inbox set claimed_until = now() where event_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await;
    assert!(update.is_err());
    drop(tx);
    assert_eq!(c.process(&store, &keys, &raw, now).await, Outcome::Skipped);
    assert_eq!(ph.uuids(), vec![id.to_string()]);
}

/// The dev bus and its test queue; `None` (skipped) without them or without AWS credentials.
async fn live_bus() -> Option<(aws_config::SdkConfig, String, String)> {
    let (Ok(bus), Ok(queue)) = (
        std::env::var("MANDATE_EVENT_BUS"),
        std::env::var("MANDATE_QUEUE_TEST"),
    ) else {
        println!("skipped: MANDATE_EVENT_BUS or MANDATE_QUEUE_TEST not set");
        return None;
    };
    let cfg = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    if cfg.credentials_provider().is_none() {
        println!("skipped: no AWS credentials");
        return None;
    }
    Some((cfg, bus, queue))
}

#[tokio::test]
#[ignore]
async fn bus_round_trip() {
    let Some((cfg, bus, queue)) = live_bus().await else {
        return;
    };
    let store = app_store().await;
    let signer = Signer::new(Source::core(), key());
    let t = tenant();
    let env = Envelope {
        id: Uuid::new_v4(),
        source: Source::core(),
        r#type: EventType::parse("conversation.started.v1").unwrap(),
        tenant: t.clone(),
        occurred_at: OffsetDateTime::now_utc(),
        data: started(9).data(),
        traceparent: None,
    };
    mandate::events::publisher::BusSink::new(&cfg, bus)
        .send(&[signer.sign(env.clone()).unwrap()])
        .await
        .unwrap();

    let sqs = aws_sdk_sqs::Client::new(&cfg);
    let h = Counting::default();
    let c = consumer("test", h.clone());
    let keys = keys_for(&signer);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(90);
    while !h.seen.lock().unwrap().iter().any(|e| e.id == env.id) {
        assert!(std::time::Instant::now() < deadline, "event did not arrive");
        let r = sqs
            .receive_message()
            .queue_url(&queue)
            .wait_time_seconds(10)
            .send()
            .await
            .unwrap();
        for m in r.messages.unwrap_or_default() {
            // Messages signed by an earlier run's key are quarantined, which is right.
            c.process(
                &store,
                &keys,
                m.body().unwrap_or_default().as_bytes(),
                OffsetDateTime::now_utc(),
            )
            .await;
            sqs.delete_message()
                .queue_url(&queue)
                .receipt_handle(m.receipt_handle().unwrap_or_default())
                .send()
                .await
                .unwrap();
        }
    }
    let seen = h.seen.lock().unwrap().clone();
    assert_eq!(seen.iter().find(|e| e.id == env.id), Some(&env));
}
