//! Live tests for event bookkeeping retention (ORY-278): need DATABASE_URL (a superuser), run with
//! `--ignored`.
mod common;
use common::{admin_pool, app_store};
use mandate::events::prune::prune;
use mandate::ids::TenantId;
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// Each test prunes every tenant's old outbox rows; run them one at a time.
static PRUNE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}

/// An outbox row for `t`, created `age` ago and sent then if `sent`, written as the superuser.
async fn outbox_row(admin: &PgPool, t: &TenantId, age: Duration, sent: bool) -> Uuid {
    let id = Uuid::new_v4();
    let at = OffsetDateTime::now_utc() - age;
    sqlx::query(
        "insert into outbox (tenant_id, id, type, data, created_at, sent_at) \
         values ($1, $2, 'conversation.started.v1', '{}', $3, $4)",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(at)
    .bind(sent.then_some(at))
    .execute(admin)
    .await
    .unwrap();
    id
}

async fn outbox_ids(admin: &PgPool, t: &TenantId) -> Vec<Uuid> {
    sqlx::query_scalar("select id from outbox where tenant_id = $1 order by seq")
        .bind(t.as_str())
        .fetch_all(admin)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore]
async fn prune_keeps_recent_and_unsent_rows() {
    let _one = PRUNE.lock().await;
    let store = app_store().await;
    let admin = admin_pool().await;
    let t = tenant();
    let old_sent = outbox_row(&admin, &t, Duration::days(8), true).await;
    let recent = outbox_row(&admin, &t, Duration::days(1), true).await;
    let old_unsent = outbox_row(&admin, &t, Duration::days(8), false).await;

    let consumer = format!("prune-{}", Uuid::new_v4().simple());
    let now = OffsetDateTime::now_utc();
    // More than one batch of old inbox rows, so the sweep must loop.
    sqlx::query(
        "insert into events_inbox (consumer, event_id, at) \
         select $1, gen_random_uuid(), $2 from generate_series(1, 5001)",
    )
    .bind(&consumer)
    .bind(now - Duration::days(8))
    .execute(&admin)
    .await
    .unwrap();
    let kept_inbox = Uuid::new_v4();
    sqlx::query("insert into events_inbox (consumer, event_id, at) values ($1, $2, $3)")
        .bind(&consumer)
        .bind(kept_inbox)
        .bind(now - Duration::days(1))
        .execute(&admin)
        .await
        .unwrap();
    for days in [31, 8] {
        sqlx::query(
            "insert into events_quarantine (consumer, digest, reason, at) \
             values ($1, '\\x00', 'unsigned', $2)",
        )
        .bind(&consumer)
        .bind(now - Duration::days(days))
        .execute(&admin)
        .await
        .unwrap();
    }

    // As the app role, so the grants and the outbox's RLS apply.
    let deleted = prune(&store).await.unwrap();
    // 5,001 inbox rows, one outbox row, one quarantine row, and whatever else had aged out.
    assert!(deleted >= 5003, "{deleted}");

    assert_eq!(outbox_ids(&admin, &t).await, vec![recent, old_unsent]);
    assert!(!outbox_ids(&admin, &t).await.contains(&old_sent));
    let inbox: Vec<Uuid> =
        sqlx::query_scalar("select event_id from events_inbox where consumer = $1")
            .bind(&consumer)
            .fetch_all(&admin)
            .await
            .unwrap();
    assert_eq!(inbox, vec![kept_inbox]);
    let quarantine: i64 =
        sqlx::query_scalar("select count(*) from events_quarantine where consumer = $1")
            .bind(&consumer)
            .fetch_one(&admin)
            .await
            .unwrap();
    assert_eq!(quarantine, 1);

    // Leave no unsent row for other tests' publisher rounds.
    sqlx::query("delete from outbox where tenant_id = $1")
        .bind(t.as_str())
        .execute(&admin)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore]
async fn the_app_role_deletes_outbox_rows_only_through_the_prune_function() {
    let _one = PRUNE.lock().await;
    let store = app_store().await;
    let admin = admin_pool().await;
    let t = tenant();
    let unsent = outbox_row(&admin, &t, Duration::days(8), false).await;
    let sent = outbox_row(&admin, &t, Duration::days(8), true).await;

    // Not even under the publisher's opt-in: the role holds no DELETE on the outbox.
    let mut tx = store.begin_untenanted().await.unwrap();
    sqlx::query("select set_config('mandate.outbox_publisher', 'on', true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let err = sqlx::query("delete from outbox where tenant_id = $1")
        .bind(t.as_str())
        .execute(&mut *tx)
        .await
        .unwrap_err();
    let code = err.as_database_error().and_then(|e| e.code());
    assert_eq!(code.as_deref(), Some("42501"), "{err}");
    drop(tx);

    // Nor on the consumer inbox or the quarantine log: a bug can't erase a dedupe or forensic row.
    for sql in ["delete from events_inbox", "delete from events_quarantine"] {
        let mut tx = store.begin_untenanted().await.unwrap();
        let err = sqlx::query(sql).execute(&mut *tx).await.unwrap_err();
        let code = err.as_database_error().and_then(|e| e.code());
        assert_eq!(code.as_deref(), Some("42501"), "{sql}: {err}");
    }

    // The function deletes the old sent row and leaves the opt-in as it found it.
    let mut tx = store.begin_untenanted().await.unwrap();
    let n: i64 = sqlx::query_scalar("select prune_outbox(5000)")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(n >= 1, "{n}");
    let opt_in: String =
        sqlx::query_scalar("select current_setting('mandate.outbox_publisher', true)")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(opt_in, "");
    tx.commit().await.unwrap();
    assert_eq!(outbox_ids(&admin, &t).await, vec![unsent]);
    assert!(!outbox_ids(&admin, &t).await.contains(&sent));

    sqlx::query("delete from outbox where tenant_id = $1")
        .bind(t.as_str())
        .execute(&admin)
        .await
        .unwrap();
}
