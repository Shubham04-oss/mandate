//! `channel-cleanup` (docs/channels.md 10.3): a removed Slack installation's token is revoked,
//! unless a reinstall of the workspace holds the same token. Live: need DATABASE_URL (a
//! superuser), `--ignored`.
mod api_support;
mod channels_support;
mod common;
use api_support::{add_member, tenant};
use channels_support::*;
use common::app_store;
use mandate::channels::credentials::{Cleanup, MemoryStore};
use mandate::channels::identity;
use mandate::channels::slack::SlackRevoke;
use mandate::channels::{CredentialKey, CredentialStore, Secret};
use mandate::events::{Actor, Envelope, EventType, Handler, Source};
use std::sync::Arc;
use time::OffsetDateTime;
use uuid::Uuid;

/// Installs a workspace, removes it, reinstalls it with `reinstall_token` before cleanup runs,
/// then runs `channel-cleanup` on the removal. Returns the tokens revoked and whether the old
/// and new secrets are still stored.
async fn reinstall_then_clean(reinstall_token: Secret) -> (Vec<String>, bool, bool) {
    let s = app_store().await;
    let t = tenant();
    add_member(&s, &t, "ann", "Ann", false).await;
    let team = team();
    let creds = Arc::new(MemoryStore::default());
    let slack = Arc::new(FakeSlack::default());
    let key = |installation| CredentialKey {
        tenant: t.clone(),
        installation,
    };
    let old = install(&s, &t, &team, None).await;
    store_token(&creds, &t, old).await;
    let mut tx = s.begin(&t).await.unwrap();
    assert!(
        identity::remove_installation(&mut tx, old, Actor::System)
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    let new = install(&s, &t, &team, None).await;
    creds.put(&key(new), &reinstall_token).await.unwrap();
    let data = outbox(&s, &t)
        .await
        .into_iter()
        .find(|(k, _)| k == "channel.removed.v1")
        .unwrap()
        .1;
    let env = Envelope {
        id: Uuid::new_v4(),
        source: Source::core(),
        r#type: EventType::parse("channel.removed.v1").unwrap(),
        tenant: t.clone(),
        occurred_at: OffsetDateTime::now_utc(),
        data,
        traceparent: None,
    };
    let cleanup = Cleanup {
        creds: creds.clone(),
        revokers: vec![Arc::new(SlackRevoke(slack.clone()))],
    };
    let mut tx = s.begin(&t).await.unwrap();
    cleanup.handle(&mut tx, &env).await.unwrap();
    tx.commit().await.unwrap();
    let revoked = slack
        .calls()
        .into_iter()
        .filter(|c| c.method == "auth.revoke")
        .map(|c| c.token)
        .collect();
    (
        revoked,
        creds.contains(&key(old)),
        creds.contains(&key(new)),
    )
}

#[tokio::test]
#[ignore]
async fn cleanup_never_revokes_the_token_a_reinstall_of_the_workspace_holds() {
    // Slack hands a reinstalled app the same bot token.
    let (revoked, old, new) = reinstall_then_clean(Secret::new(REAL_TOKEN.into())).await;
    assert!(revoked.is_empty(), "the reinstall's token stays live");
    assert!(!old, "the old secret is deleted all the same");
    assert!(new);
}

#[tokio::test]
#[ignore]
async fn cleanup_revokes_the_removed_token_when_the_reinstall_holds_another() {
    let fresh = Secret::new(format!("reinstall-{}", Uuid::new_v4().simple()));
    let (revoked, old, new) = reinstall_then_clean(fresh).await;
    assert_eq!(revoked, vec![REAL_TOKEN.to_owned()]);
    assert!(!old);
    assert!(new);
}
