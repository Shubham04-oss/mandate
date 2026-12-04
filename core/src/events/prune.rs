//! Retention for event bookkeeping (ORY-278): sent outbox rows and consumer inbox rows go after 7
//! days, quarantine records after 30. Every statement deletes a bounded batch, so a backlog never
//! holds one long lock.
use crate::store::{Store, StoreError};

// The cutoffs live in the functions: 7 days for sent outbox and inbox rows, well past the 24 h
// replay window (`sign::MAX_AGE`), and 30 for quarantine records, to look into a burst later.
/// Rows per delete statement.
const BATCH: i64 = 5_000;

/// The functions that may delete (migration 0094); each holds its own cutoff, so no caller can
/// prune a replayable event or a recent record.
const PRUNE: [&str; 3] = [
    "select prune_outbox($1)",
    "select prune_events_inbox($1)",
    "select prune_events_quarantine($1)",
];

/// Deletes up to `BATCH` rows with one prune function.
async fn batch(store: &Store, sql: &'static str) -> Result<u64, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let n: i64 = sqlx::query_scalar(sql)
        .bind(BATCH as i32)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(u64::try_from(n).unwrap_or(0))
}

/// One pass, each table batch by batch until one comes back short; returns how many rows went.
pub async fn prune(store: &Store) -> Result<u64, StoreError> {
    let mut n = 0;
    for sql in PRUNE {
        loop {
            let k = batch(store, sql).await?;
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
            match prune(&store).await {
                Ok(0) => {}
                Ok(deleted) => tracing::info!(deleted, "event bookkeeping past retention deleted"),
                Err(e) => tracing::error!(error = %e, "event prune failed"),
            }
        }
    })
}
