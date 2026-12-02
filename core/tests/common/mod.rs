//! Shared by the live tests: need DATABASE_URL (a superuser).
use mandate::store::Store;
use sqlx::{Connection, PgConnection, PgPool};

const APP_PASSWORD: &str = "mandate_app_test";

/// A superuser pool, for seeding what the app role may not write (agents, grants).
pub async fn admin_pool() -> PgPool {
    PgPool::connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
        .await
        .unwrap()
}

/// Migrates as the superuser, applies the production grants of `core/sql/app_role.sql` to a
/// non-superuser `mandate_app`, and returns a store connected as it, so RLS and the exact
/// production privileges apply.
pub async fn app_store() -> Store {
    let url = std::env::var("DATABASE_URL").expect("DATABASE_URL");
    // Once per test binary: a second migrator waiting on sqlx's lock holds a snapshot that a
    // concurrent index build (a `-- no-transaction` migration) waits for, and they deadlock.
    static MIGRATED: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
    MIGRATED
        .get_or_init(|| async {
            Store::connect_for_migration(&url)
                .await
                .unwrap()
                .migrate()
                .await
                .unwrap();
        })
        .await;
    // The file is written for psql: drop its meta-commands and fill in the role name.
    let grants: String = include_str!("../../sql/app_role.sql")
        .lines()
        .filter(|l| !l.trim_start().starts_with('\\'))
        .collect::<Vec<_>>()
        .join("\n")
        .replace(":\"role\"", "mandate_app");
    let mut c = PgConnection::connect(&url).await.unwrap();
    // One transaction under the lock every test's DDL takes, so role changes, grants and test
    // triggers never interleave across parallel test binaries (ORY-121).
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "begin; select pg_advisory_xact_lock(4242); \
         do $$ begin if not exists (select from pg_roles where rolname = 'mandate_app') then \
         create role mandate_app login password '{APP_PASSWORD}'; end if; end $$; \
         {grants}\ncommit;"
    )))
    .execute(&mut c)
    .await
    .unwrap();
    let host = url.split_once('@').unwrap().1;
    Store::connect(&format!("postgres://mandate_app:{APP_PASSWORD}@{host}"))
        .await
        .unwrap()
}

/// `by` approves through `decide_approval`; false when it refuses (not theirs, decided, expired
/// or unknown), so a test can assert either way.
#[allow(dead_code)]
pub async fn approve(
    tx: &mut mandate::store::Tx,
    approval: uuid::Uuid,
    by: &mandate::ids::MemberId,
) -> Result<bool, mandate::store::StoreError> {
    use mandate::api::approvals::{DecideError, Decision, decide_approval};
    let now = time::OffsetDateTime::now_utc();
    let via = mandate::channels::ChannelKind::Web;
    match decide_approval(tx, approval, by, Decision::Approved, now, via).await {
        Ok(_) => Ok(true),
        Err(DecideError::Store(e)) => Err(e),
        Err(_) => Ok(false),
    }
}

/// Delivers untrusted copies of `raw`, a genuine signed envelope, to `c`, and asserts each is
/// quarantined: re-pointed at another tenant after signing, unsigned, signed by a key nobody
/// trusts, and `raw` itself arriving past the 24-hour window. The caller then checks nothing
/// happened, and that `raw` is still handled (so no copy marked it done).
#[allow(dead_code)]
pub async fn untrusted_copies_are_quarantined(
    c: &mandate::events::consume::Consumer,
    store: &Store,
    keys: &mandate::events::sign::Keyring,
    raw: &[u8],
) {
    use mandate::events::consume::Outcome;
    use mandate::events::sign::{MAX_AGE, SignedEnvelope, Signer};
    let genuine: SignedEnvelope = serde_json::from_slice(raw).unwrap();
    let mut tampered = serde_json::to_value(&genuine).unwrap();
    tampered["tenant"] = format!("t-{}", uuid::Uuid::new_v4().simple()).into();
    let mut unsigned = serde_json::to_value(&genuine).unwrap();
    unsigned.as_object_mut().unwrap().remove("signature");
    // A fresh key per call, never a fixed one: no keyring can know it.
    let mut b = [0u8; 32];
    b[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    b[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    let stranger = Signer::new(
        genuine.envelope.source.clone(),
        ed25519_dalek::SigningKey::from_bytes(&b),
    );
    let foreign = serde_json::to_value(stranger.sign(genuine.envelope.clone()).unwrap()).unwrap();
    let now = time::OffsetDateTime::now_utc();
    for (what, bad) in [
        ("tampered", tampered),
        ("unsigned", unsigned),
        ("unknown key", foreign),
    ] {
        let bad = serde_json::to_vec(&bad).unwrap();
        let got = c.process(store, keys, &bad, now).await;
        assert_eq!(got, Outcome::Quarantined, "{what}");
    }
    let late = now + MAX_AGE + time::Duration::minutes(1);
    let got = c.process(store, keys, raw, late).await;
    assert_eq!(got, Outcome::Quarantined, "stale");
}
