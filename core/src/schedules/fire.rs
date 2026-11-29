//! The fire reader: checks a firing and records its run (docs/tools.md, section 4.2). The fire
//! queue is an outside input and its message only a hint: a run starts only when the row, the
//! settings and the creator all still allow it, and the unique key makes a repeat a no-op.
use super::{RUN_TTL, SLACK, STALE, load};
use crate::api::conversations::{Conversations, Internal};
use crate::events::{self, Actor, Event};
use crate::ids::TenantId;
use crate::settings::{self, Switch};
use crate::store::{self, Store, StoreError};
use serde::Deserialize;
use std::time::Duration;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    v: u8,
    tenant: String,
    schedule: Uuid,
    generation: i32,
    scheduled_for: String,
}

/// A parsed fire message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Firing {
    pub tenant: TenantId,
    pub schedule: Uuid,
    pub generation: i32,
    pub scheduled_for: OffsetDateTime,
}

#[derive(Debug, thiserror::Error)]
pub enum FireError {
    #[error("fire message is not a v1 firing")]
    Undecodable,
}

/// What a firing came to; each is a `schedule.fire` span outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fired {
    Started(Uuid),
    SkippedOverlap,
    SkippedInactive,
    Stale,
    Duplicate,
    /// Not one of this tenant's schedules at this generation and time: nothing recorded.
    Invalid,
}

impl Fired {
    pub fn as_str(self) -> &'static str {
        match self {
            Fired::Started(_) => "started",
            Fired::SkippedOverlap => "skipped_overlap",
            Fired::SkippedInactive => "skipped_inactive",
            Fired::Stale => "stale",
            Fired::Duplicate => "duplicate",
            Fired::Invalid => "invalid",
        }
    }
}

pub fn parse(raw: &[u8]) -> Result<Firing, FireError> {
    let m: Message = serde_json::from_slice(raw).map_err(|_| FireError::Undecodable)?;
    if m.v != 1 {
        return Err(FireError::Undecodable);
    }
    Ok(Firing {
        tenant: TenantId::parse(&m.tenant).map_err(|_| FireError::Undecodable)?,
        schedule: m.schedule,
        generation: m.generation,
        scheduled_for: OffsetDateTime::parse(&m.scheduled_for, &Rfc3339)
            .map_err(|_| FireError::Undecodable)?,
    })
}

/// Checks one firing and records it in one tenant transaction: a started run publishes
/// `schedule.fired.v1`; a skipped one is bookkeeping and publishes nothing. Either way a one-time
/// schedule is removed (actor `system`), since AWS deletes it after this firing.
pub async fn apply(store: &Store, f: &Firing, now: OffsetDateTime) -> Result<Fired, StoreError> {
    if now - f.scheduled_for > STALE {
        return Ok(Fired::Stale);
    }
    // A firing from the future would take the real one's unique key.
    if f.scheduled_for - now > SLACK {
        return Ok(Fired::Invalid);
    }
    let mut tx = store.begin(&f.tenant).await?;
    // Locked, so two firings of one schedule decide overlap one after the other.
    let Some(s) = load(&mut tx, f.schedule, true).await? else {
        return Ok(Fired::Invalid);
    };
    if s.generation != f.generation || !s.when.produces(f.scheduled_for) {
        return Ok(Fired::Invalid);
    }
    let on = settings::switch(
        &mut tx,
        settings::Name::ToolsSchedules,
        &settings::At::default(),
    )
    .await?
        == Switch::On;
    // `may_use_agent` also refuses a disabled agent.
    let active =
        s.state == "active" && on && store::may_use_agent(&mut tx, &s.created_by, &s.agent).await?;
    let open: bool = sqlx::query_scalar(
        "select exists (select 1 from schedule_runs where tenant_id = current_setting('mandate.tenant', true) \
         and schedule = $1 and outcome = 'started' and finished_at is null and started_at > $2)",
    )
    .bind(s.id)
    .bind(now - RUN_TTL)
    .fetch_one(&mut *tx)
    .await?;
    let outcome = match (active, open) {
        (false, _) => "skipped_inactive",
        (true, true) => "skipped_overlap",
        (true, false) => "started",
    };
    let run: Option<Uuid> = sqlx::query_scalar(
        "insert into schedule_runs (tenant_id, id, schedule, scheduled_for, outcome) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4) \
         on conflict (tenant_id, schedule, scheduled_for) do nothing returning id",
    )
    .bind(Uuid::new_v4())
    .bind(s.id)
    .bind(f.scheduled_for)
    .bind(outcome)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(run) = run else {
        return Ok(Fired::Duplicate);
    };
    let fired = match outcome {
        "started" => {
            events::publish(
                &mut tx,
                Event::ScheduleFired {
                    schedule: s.id,
                    run,
                },
            )
            .await?;
            // A web run's conversation commits with its run; `schedule-run` starts eve on it.
            if s.space.is_none() {
                let mode = super::effective_mode(&mut tx, &s.agent, s.run_mode).await?;
                let note = super::run::message(&s.title, mode, &s.prompt);
                let internal = Internal {
                    member: &s.created_by,
                    agent: &s.agent,
                    title: &s.title,
                    note: &note,
                    origin_request: None,
                    run: Some(run),
                };
                let opened = Conversations::open_internal(&mut tx, &internal).await?;
                sqlx::query(
                    "update schedule_runs set conversation = $2 \
                     where tenant_id = current_setting('mandate.tenant', true) and id = $1",
                )
                .bind(run)
                .bind(opened.id)
                .execute(&mut *tx)
                .await?;
            }
            Fired::Started(run)
        }
        "skipped_overlap" => Fired::SkippedOverlap,
        _ => Fired::SkippedInactive,
    };
    // Same transaction, same `now()`: a started run's own calls still pass the gate.
    if matches!(s.when, super::When::At(_)) {
        super::remove(&mut tx, s.id, Actor::System).await?;
    }
    tx.commit().await?;
    Ok(fired)
}

/// Long-polls the fire queue until aborted. A message that cannot be parsed or recorded stays
/// and, past the queue's receive limit, lands in its dead-letter queue (alarmed).
pub async fn run(store: Store, sqs: aws_sdk_sqs::Client, queue: String) {
    loop {
        let received = sqs
            .receive_message()
            .queue_url(&queue)
            .max_number_of_messages(10)
            .wait_time_seconds(20)
            .send()
            .await;
        let messages = match received {
            Ok(r) => r.messages.unwrap_or_default(),
            Err(e) => {
                tracing::error!(error = %e, "schedule fire receive failed");
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            }
        };
        for m in messages {
            let (Some(body), Some(handle)) = (m.body(), m.receipt_handle()) else {
                continue;
            };
            let span = tracing::info_span!("schedule.fire", outcome = tracing::field::Empty);
            let done = match parse(body.as_bytes()) {
                Ok(f) => apply(&store, &f, OffsetDateTime::now_utc())
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e.to_string()),
            };
            match done {
                Ok(fired) => {
                    span.record("outcome", fired.as_str());
                }
                Err(e) => {
                    span.record("outcome", "error");
                    tracing::warn!(parent: &span, error = %e, "schedule firing not recorded");
                    continue;
                }
            }
            if let Err(e) = sqs
                .delete_message()
                .queue_url(&queue)
                .receipt_handle(handle)
                .send()
                .await
            {
                tracing::error!(error = %e, "schedule fire delete failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_v1_firing_parses() {
        let ok = br#"{"v":1,"tenant":"acme","schedule":"00000000-0000-0000-0000-000000000001",
            "generation":2,"scheduled_for":"2026-11-28T09:00:00Z"}"#;
        let f = parse(ok).unwrap();
        assert_eq!((f.tenant.as_str(), f.generation), ("acme", 2));
        for bad in [
            r#"{"v":2,"tenant":"acme","schedule":"00000000-0000-0000-0000-000000000001","generation":2,"scheduled_for":"2026-11-28T09:00:00Z"}"#,
            r#"{"v":1,"tenant":"BAD ID","schedule":"00000000-0000-0000-0000-000000000001","generation":2,"scheduled_for":"2026-11-28T09:00:00Z"}"#,
            r#"{"v":1,"tenant":"acme","schedule":"nope","generation":2,"scheduled_for":"2026-11-28T09:00:00Z"}"#,
            r#"{"v":1,"tenant":"acme","schedule":"00000000-0000-0000-0000-000000000001","generation":2,"scheduled_for":"<aws.scheduler.scheduled-time>"}"#,
            r#"{"v":1,"tenant":"acme","schedule":"00000000-0000-0000-0000-000000000001","generation":2,"scheduled_for":"2026-11-28T09:00:00Z","run":"x"}"#,
            "not json",
        ] {
            assert!(parse(bad.as_bytes()).is_err(), "{bad}");
        }
    }
}
