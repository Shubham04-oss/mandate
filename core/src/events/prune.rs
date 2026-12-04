//! Retention for event bookkeeping (ORY-278): sent outbox rows and consumer inbox rows go after 7
//! days, quarantine records after 30. Every statement deletes a bounded batch, so a backlog never
//! holds one long lock.
use crate::store::{Store, StoreError};
use time::{Duration, OffsetDateTime};

/// Well past the 24 h replay window (`sign::MAX_AGE`): an older event is quarantined anyway, so
/// neither its outbox row nor an inbox row that would skip it is needed.
pub const KEEP_SENT: Duration = Duration::days(7);
/// Long enough to look into a burst of forged or stale messages after the fact.
pub const KEEP_QUARANTINE: Duration = Duration::days(30);
/// Rows per delete statement.
const BATCH: i64 = 5_000;

const INBOX: &str = "delete from events_inbox where (consumer, event_id) in ( \
     select consumer, event_id from events_inbox where at < $1 limit $2)";
const QUARANTINE: &str = "delete from events_quarantine where id in ( \
     select id from events_quarantine where at < $1 limit $2)";

/// Deletes up to `BATCH` sent outbox rows past `KEEP_SENT`, through the one function that may
/// (migration 0094: it holds the 7 days itself, so no caller can prune a replayable event).
async fn outbox_batch(store: &Store) -> Result<u64, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let n: i64 = sqlx::query_scalar("select prune_outbox($1)")
        .bind(BATCH as i32)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(u64::try_from(n).unwrap_or(0))
}

/// Deletes up to `BATCH` rows older than `before` with `sql`.
async fn batch(
    store: &Store,
    sql: &'static str,
    before: OffsetDateTime,
) -> Result<u64, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let n = sqlx::query(sql)
        .bind(before)
        .bind(BATCH)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    tx.commit().await?;
    Ok(n)
}

/// One pass, each table batch by batch until one comes back short; returns how many rows went.
pub async fn prune(store: &Store, now: OffsetDateTime) -> Result<u64, StoreError> {
    let mut n = 0;
    loop {
        let k = outbox_batch(store).await?;
        n += k;
        if k < BATCH as u64 {
            break;
        }
    }
    for (sql, keep) in [(INBOX, KEEP_SENT), (QUARANTINE, KEEP_QUARANTINE)] {
        loop {
            let k = batch(store, sql, now - keep).await?;
            n += k;
            if k < BATCH as u64 {
                break;
            }
        }
    }
    Ok(n)
}

/// Starts the prune sweep: hourly, until aborted.
pub fn spawn_sweep(store: Store) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(3600));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            match prune(&store, OffsetDateTime::now_utc()).await {
                Ok(0) => {}
                Ok(deleted) => tracing::info!(deleted, "event bookkeeping past retention deleted"),
                Err(e) => tracing::error!(error = %e, "event prune failed"),
            }
        }
    })
}
