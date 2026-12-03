//! The pending sweep (docs/tools.md 5.5): once a minute, member requests past their expiry become
//! `expired`, each with `member_request.expired.v1` in that transaction, and so do helpers and agent threads. A
//! browser handoff's task ends with its browser session instead (the session sweep, `tools::session`).
//! The same pass forgets memory records a learning pass hid 30 days ago (ORY-230,
//! `tools::memory::purge_retired`).
use crate::events::{self, Event, TaskOutcome};
use crate::ids::TenantId;
use crate::store::{Store, StoreError, Tx};
use time::OffsetDateTime;
use uuid::Uuid;

/// Expires this tenant's open member requests past `now`; returns them.
pub async fn expire(tx: &mut Tx, now: OffsetDateTime) -> Result<Vec<Uuid>, StoreError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "update pending_items set state = 'expired', settled_at = $1 \
         where tenant_id = current_setting('mandate.tenant', true) and id in ( \
           select id from pending_items where tenant_id = current_setting('mandate.tenant', true) \
           and kind = 'member_request' and state in ('waiting', 'working') and expires_at <= $1 \
           for update skip locked) \
         and state in ('waiting', 'working') returning id",
    )
    .bind(now)
    .fetch_all(&mut **tx)
    .await?;
    for &request in &ids {
        events::publish(tx, Event::MemberRequestExpired { request }).await?;
    }
    Ok(ids)
}

/// Ends this tenant's helpers past their expiry (ORY-229): each with `tool_task.completed.v1`,
/// which stops its session and tells the parent it ran out of time.
pub async fn expire_helpers(tx: &mut Tx, now: OffsetDateTime) -> Result<Vec<Uuid>, StoreError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "select p.id from pending_items p join helpers h on h.tenant_id = p.tenant_id and h.id = p.id \
         where p.tenant_id = current_setting('mandate.tenant', true) \
         and p.state in ('waiting', 'working') and p.expires_at <= $1 \
         for update of p skip locked",
    )
    .bind(now)
    .fetch_all(&mut **tx)
    .await?;
    let mut ended = Vec::new();
    for id in ids {
        if super::end_helper(tx, id, TaskOutcome::Expired, None).await? {
            ended.push(id);
        }
    }
    Ok(ended)
}

/// One pass over every tenant, each in its own transaction, so one tenant's failure leaves the
/// others swept.
pub async fn sweep(store: &Store, now: OffsetDateTime) -> Result<usize, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let tenants: Vec<String> = sqlx::query_scalar("select id from tenants order by id")
        .fetch_all(&mut *tx)
        .await?;
    drop(tx);
    let mut n = 0;
    // ponytail: one small indexed query per tenant per minute, like the approval sweep.
    for t in tenants {
        let swept = async {
            let tenant = TenantId::parse(&t)?;
            let mut tx = store.begin(&tenant).await?;
            let ids = expire(&mut tx, now).await?;
            let helpers = expire_helpers(&mut tx, now).await?;
            let threads = super::threads::expire(&mut tx, now).await?;
            let purged = crate::tools::memory::purge_retired(&mut tx, now).await?;
            tx.commit().await?;
            Ok::<_, StoreError>(ids.len() + helpers.len() + threads.len() + purged.len())
        }
        .await;
        match swept {
            Ok(k) => n += k,
            Err(e) => tracing::error!(error = %e, "pending sweep failed for a tenant"),
        }
    }
    Ok(n)
}

/// Starts the pending sweep: once a minute, until aborted.
pub fn spawn_sweep(store: Store) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            match sweep(&store, OffsetDateTime::now_utc()).await {
                Ok(0) => {}
                Ok(swept) => {
                    tracing::info!(swept, "member requests expired, hidden memory forgotten")
                }
                Err(e) => tracing::error!(error = %e, "pending sweep failed"),
            }
        }
    })
}
