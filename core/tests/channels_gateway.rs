//! The Slack gateway (docs/channels.md 6.1, 15): only verified, linked, bound messages reach eve.
//! Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod channels_support;
mod common;
use api_support::{add_member, tenant};
use async_trait::async_trait;
use axum::body::Body;
use channels_support::*;
use common::app_store;
use hmac::{Hmac, KeyInit, Mac};
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use mandate::assertion::{BodyHash, Purpose, verify_with_grace};
use mandate::channels::credentials::MemoryStore;
use mandate::channels::gateway::{Gateway, public_routes};
use mandate::channels::slack::SlackAdapter;
use mandate::channels::{ActionReply, ChannelKind, CoreActions, Secret};
use mandate::ids::{MemberId, TenantId};
use mandate::store::Store;
use serde_json::{Value, json};
use sha2::Sha256;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use time::OffsetDateTime;
use tower::ServiceExt;
use tower_http::timeout::TimeoutLayer;
use url::Url;
use uuid::Uuid;

const SIGNING_SECRET: &str = "slack-signing-secret";

#[derive(Default)]
struct FakeActions(Mutex<Vec<(String, String, String)>>);

#[async_trait]
impl CoreActions for FakeActions {
    async fn handle(
        &self,
        t: &TenantId,
        by: &MemberId,
        token: &str,
        _: ChannelKind,
    ) -> ActionReply {
        self.0
            .lock()
            .unwrap()
            .push((t.to_string(), by.to_string(), token.to_owned()));
        ActionReply::AlreadyDecided
    }
}

struct Env {
    s: Store,
    t: TenantId,
    team: String,
    inst: Uuid,
    slack: Arc<FakeSlack>,
    eve: Arc<Mutex<Vec<Received>>>,
    actions: Arc<FakeActions>,
    router: axum::Router,
}

/// Ann and Bob in one org; Ann is linked, Bob is not; the workspace is installed.
async fn env() -> Env {
    let s = app_store().await;
    let t = tenant();
    add_member(&s, &t, "ann", "Ann", false).await;
    add_member(&s, &t, "bob", "Bob", false).await;
    let team = team();
    let inst = install(&s, &t, &team, None).await;
    link(&s, &t, "ann", &format!("{team}:UANN")).await;
    let creds = Arc::new(MemoryStore::default());
    store_token(&creds, &t, inst).await;
    let slack = Arc::new(FakeSlack::default());
    let adapter = Arc::new(SlackAdapter::new(
        Secret::new(SIGNING_SECRET.into()),
        Some("http://core.internal:8080/private/v1/channels/slack/files/".into()),
        slack.clone(),
        creds,
    ));
    let (eve_url, eve) = fake_eve(200).await;
    let actions = Arc::new(FakeActions::default());
    let gw = Gateway::new(
        s.clone(),
        signing(),
        eve_url,
        actions.clone(),
        vec![adapter],
        "https://api.example".into(),
        "https://app.example",
    )
    .unwrap();
    Env {
        router: public_routes(gw),
        s,
        t,
        team,
        inst,
        slack,
        eve,
        actions,
    }
}

fn sign(ts: i64, body: &[u8], secret: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("v0:{ts}:").as_bytes());
    mac.update(body);
    let hex: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("v0={hex}")
}

async fn post_signed(
    e: &Env,
    path: &str,
    content_type: &str,
    body: Vec<u8>,
    age: i64,
    secret: &str,
) -> (StatusCode, Vec<u8>) {
    let ts = OffsetDateTime::now_utc().unix_timestamp() - age;
    let req = Request::post(path)
        .header("content-type", content_type)
        .header("x-slack-request-timestamp", ts.to_string())
        .header("x-slack-signature", sign(ts, &body, secret))
        .header("x-slack-retry-num", "1")
        .body(Body::from(body))
        .unwrap();
    let res = e.router.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, bytes)
}

async fn event(e: &Env, ev: Value, id: &str) -> StatusCode {
    let body = json!({
        "type": "event_callback", "team_id": e.team, "event_id": id,
        "authorizations": [{ "team_id": e.team, "user_id": "UBOT", "is_bot": true }],
        "event": ev,
    });
    let bytes = serde_json::to_vec(&body).unwrap();
    post_signed(
        e,
        "/v1/channels/slack/events",
        "application/json",
        bytes,
        0,
        SIGNING_SECRET,
    )
    .await
    .0
}

fn mention(user: &str, ts: &str) -> Value {
    json!({ "type": "app_mention", "user": user, "channel": "C1", "ts": ts, "text": "<@UBOT> hi" })
}

fn forwarded(e: &Env) -> Vec<Received> {
    e.eve.lock().unwrap().clone()
}

#[tokio::test]
#[ignore]
async fn a_bad_missing_or_stale_signature_is_401_and_nothing_is_forwarded() {
    let e = env().await;
    let body = serde_json::to_vec(&json!({ "type": "event_callback" })).unwrap();
    let path = "/v1/channels/slack/events";
    let ct = "application/json";
    for (age, secret) in [(0, "wrong"), (301, SIGNING_SECRET), (-301, SIGNING_SECRET)] {
        let (status, _) = post_signed(&e, path, ct, body.clone(), age, secret).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{age} {secret}");
    }
    let unsigned = Request::post(path).body(Body::from(body)).unwrap();
    let res = e.router.clone().oneshot(unsigned).await.unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    assert!(forwarded(&e).is_empty());
}

#[tokio::test]
#[ignore]
async fn the_url_challenge_is_answered() {
    let e = env().await;
    let body =
        serde_json::to_vec(&json!({ "type": "url_verification", "challenge": "abc" })).unwrap();
    let (status, out) = post_signed(
        &e,
        "/v1/channels/slack/events",
        "application/json",
        body,
        0,
        SIGNING_SECRET,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&out).unwrap()["challenge"],
        "abc"
    );
}

#[tokio::test]
#[ignore]
async fn a_mention_from_a_linked_member_is_forwarded_with_a_forward_assertion_over_its_bytes() {
    let e = env().await;
    let ev = json!({
        "type": "app_mention", "user": "UANN", "channel": "C1", "ts": "100.1", "text": "<@UBOT> read",
        "files": [{ "id": "F1", "url_private": "https://files.slack.com/files-pri/X-F1/a.txt",
                    "permalink": "https://acme.slack.com/files/UANN/F1/a.txt" }],
    });
    assert_eq!(event(&e, ev, "Ev1").await, StatusCode::OK);
    let got = forwarded(&e);
    assert_eq!(got.len(), 1);
    let r = &got[0];
    assert_eq!(r.path, "/eve/v1/slack");
    assert!(
        r.headers.keys().all(|k| !k.as_str().starts_with("x-slack")),
        "{:?}",
        r.headers.keys()
    );
    let token = r.headers["authorization"]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap();
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let a = verify_with_grace(token, &signing().verifying_key(), now, 0).unwrap();
    assert_eq!(a.purpose(), Purpose::Forward);
    assert_eq!(a.tenant, e.t);
    assert_eq!(a.speaker().unwrap().as_str(), "ann");
    assert!(a.agent.as_str().starts_with("op-"), "{}", a.agent);
    assert_eq!(a.body, Some(BodyHash::of(&r.body)));
    assert!(a.space.as_ref().unwrap().as_str().starts_with("sp-"));
    // File URLs point at the proxy; the permalink is gone; no Slack id reached the assertion.
    let body: Value = serde_json::from_slice(&r.body).unwrap();
    let file = &body["event"]["files"][0];
    assert_eq!(
        file["url_private"],
        "http://core.internal:8080/private/v1/channels/slack/files/files-pri/X-F1/a.txt"
    );
    assert!(file.get("permalink").is_none());
    assert!(!token.contains(&e.team));
    // The thread is bound to the space and agent the assertion names, under eve's own key.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let (id, key, agent, space): (Uuid, String, String, String) = sqlx::query_as(
        "select id, thread_key, agent, space from channel_threads where installation = $1",
    )
    .bind(e.inst)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(Some(id), a.thread);
    assert_eq!(key, "slack:C1:100.1");
    assert_eq!(agent, a.agent.as_str());
    assert_eq!(space, a.space.unwrap().as_str());
}

#[tokio::test]
#[ignore]
async fn a_replayed_event_id_reaches_eve_once() {
    let e = env().await;
    assert_eq!(
        event(&e, mention("UANN", "1.1"), "EvSame").await,
        StatusCode::OK
    );
    assert_eq!(
        event(&e, mention("UANN", "1.1"), "EvSame").await,
        StatusCode::OK
    );
    assert_eq!(forwarded(&e).len(), 1);
}

/// The same gateway as `e`'s, forwarding to `eve` instead.
async fn router_to(e: &Env, eve: Url) -> axum::Router {
    let creds = Arc::new(MemoryStore::default());
    let adapter = Arc::new(SlackAdapter::new(
        Secret::new(SIGNING_SECRET.into()),
        None,
        e.slack.clone(),
        creds,
    ));
    let gw = Gateway::new(
        app_store().await,
        signing(),
        eve,
        e.actions.clone(),
        vec![adapter],
        "https://api.example".into(),
        "https://app.example",
    )
    .unwrap();
    public_routes(gw)
}

/// An eve that counts each request on arrival and answers 200 after `delay`.
async fn slow_eve(delay: Duration) -> (Url, Arc<AtomicUsize>) {
    let seen = Arc::new(AtomicUsize::new(0));
    let count = seen.clone();
    let app = axum::Router::new().fallback(move || {
        let count = count.clone();
        async move {
            count.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(delay).await;
            axum::Json(json!({ "ok": true }))
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    (Url::parse(&format!("http://{addr}")).unwrap(), seen)
}

/// ORY-114: the event id is claimed before the forward, so a concurrent copy is a duplicate.
#[tokio::test]
#[ignore]
async fn two_concurrent_deliveries_of_one_event_forward_once() {
    let mut e = env().await;
    let (eve, seen) = slow_eve(Duration::from_millis(300)).await;
    e.router = router_to(&e, eve).await;
    let (a, b) = tokio::join!(
        event(&e, mention("UANN", "11.1"), "EvTwin"),
        event(&e, mention("UANN", "11.1"), "EvTwin"),
    );
    assert_eq!((a, b), (StatusCode::OK, StatusCode::OK));
    assert_eq!(seen.load(Ordering::SeqCst), 1);
}

/// ORY-114: a forward eve takes but answers too slowly keeps its claim, so Slack's retry (during
/// or after it) is not forwarded again.
#[tokio::test]
#[ignore]
async fn a_slow_forward_and_its_retry_forward_once() {
    let mut e = env().await;
    let (eve, seen) = slow_eve(Duration::from_secs(4)).await;
    e.router = router_to(&e, eve).await;
    let first = event(&e, mention("UANN", "12.1"), "EvSlow");
    let retry = async {
        tokio::time::sleep(Duration::from_millis(500)).await;
        event(&e, mention("UANN", "12.1"), "EvSlow").await
    };
    let (_, during) = tokio::join!(first, retry);
    assert_eq!(during, StatusCode::OK, "a duplicate is acknowledged");
    let after = event(&e, mention("UANN", "12.1"), "EvSlow").await;
    assert_eq!(after, StatusCode::OK);
    assert_eq!(seen.load(Ordering::SeqCst), 1);
}

/// An eve whose first request fails with 500 after `delay`; later ones answer 200 at once.
async fn failing_once_eve(delay: Duration) -> (Url, Arc<AtomicUsize>) {
    let seen = Arc::new(AtomicUsize::new(0));
    let count = seen.clone();
    let app = axum::Router::new().fallback(move || {
        let count = count.clone();
        async move {
            if count.fetch_add(1, Ordering::SeqCst) == 0 {
                tokio::time::sleep(delay).await;
                return StatusCode::INTERNAL_SERVER_ERROR;
            }
            StatusCode::OK
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    (Url::parse(&format!("http://{addr}")).unwrap(), seen)
}

/// ORY-114: a request dropped mid-forward (Slack gave up, or the timeout layer fired) still
/// settles its claim; a forward eve refused is released, so the provider's retry is delivered.
#[tokio::test]
#[ignore]
async fn a_cancelled_request_still_releases_a_forward_eve_refused() {
    let mut e = env().await;
    let (eve, seen) = failing_once_eve(Duration::from_millis(1500)).await;
    let plain = router_to(&e, eve).await;
    e.router = plain.clone().layer(TimeoutLayer::with_status_code(
        StatusCode::SERVICE_UNAVAILABLE,
        // Long enough for a slow runner to reach the forward, short of eve's 1.5 s answer; and
        // that stays under the 2.5 s forward timeout, past which a claim is rightly kept.
        Duration::from_millis(750),
    ));
    assert_eq!(
        event(&e, mention("UANN", "15.1"), "EvCancel").await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    // The cancelled request's forward is refused once the request is long gone; wait for its
    // claim to be released rather than a fixed sleep, so a slow runner can't race it.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let mut tx = e.s.begin(&e.t).await.unwrap();
        let claimed: bool = sqlx::query_scalar(
            "select exists (select 1 from channel_inbound where event_id = 'EvCancel')",
        )
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        if !claimed && seen.load(Ordering::SeqCst) == 1 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the refused forward's claim was never released (claimed: {claimed}, eve saw {})",
            seen.load(Ordering::SeqCst)
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // The retry goes without the short timeout: only the release is under test.
    e.router = plain;
    assert_eq!(
        event(&e, mention("UANN", "15.1"), "EvCancel").await,
        StatusCode::OK
    );
    assert_eq!(seen.load(Ordering::SeqCst), 2, "the retry reached eve");
}

#[tokio::test]
#[ignore]
async fn a_failed_forward_is_503_and_its_retry_is_forwarded() {
    let mut e = env().await;
    let (down, seen) = fake_eve(500).await;
    let down = router_to(&e, down).await;
    let healthy = std::mem::replace(&mut e.router, down);
    assert_eq!(
        event(&e, mention("UANN", "2.1"), "EvRetry").await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(seen.lock().unwrap().len(), 1);
    e.router = healthy;
    assert_eq!(
        event(&e, mention("UANN", "2.1"), "EvRetry").await,
        StatusCode::OK
    );
    assert_eq!(forwarded(&e).len(), 1);
}

#[tokio::test]
#[ignore]
async fn an_unlinked_sender_is_never_forwarded_and_is_prompted_once() {
    let e = env().await;
    assert_eq!(
        event(&e, mention("UBOB", "3.1"), "Ev3a").await,
        StatusCode::OK
    );
    assert_eq!(
        event(&e, mention("UBOB", "3.2"), "Ev3b").await,
        StatusCode::OK
    );
    assert!(forwarded(&e).is_empty());
    let prompts: Vec<_> = e
        .slack
        .calls()
        .into_iter()
        .filter(|c| c.method == "chat.postMessage")
        .collect();
    assert_eq!(prompts.len(), 1, "one prompt per sender per hour");
    assert_eq!(prompts[0].fields["channel"], "UBOB");
    assert_eq!(prompts[0].token, REAL_TOKEN);
    assert!(
        prompts[0].fields["text"]
            .as_str()
            .unwrap()
            .contains("https://app.example/settings/channels")
    );
}

#[tokio::test]
#[ignore]
async fn an_unlinked_sender_is_prompted_only_for_a_message_that_would_be_forwarded() {
    let e = env().await;
    let plain = |ts: &str, thread: &str| {
        json!({ "type": "message", "user": "UBOB", "channel": "C1", "channel_type": "channel",
                "ts": ts, "thread_ts": thread, "text": "chatter" })
    };
    let prompts = |e: &Env| {
        e.slack
            .calls()
            .into_iter()
            .filter(|c| c.method == "chat.postMessage")
            .count()
    };
    // Ordinary channel chatter: recorded, never prompted.
    assert_eq!(event(&e, plain("7.1", "7.1"), "Ev7a").await, StatusCode::OK);
    assert_eq!(prompts(&e), 0);
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let recorded: bool =
        sqlx::query_scalar("select exists (select 1 from channel_inbound where event_id = 'Ev7a')")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    assert!(recorded);
    // In a thread the agent is bound to, the same message would be forwarded: prompted.
    assert_eq!(
        event(&e, mention("UANN", "7.2"), "Ev7b").await,
        StatusCode::OK
    );
    assert_eq!(event(&e, plain("7.3", "7.2"), "Ev7c").await, StatusCode::OK);
    assert_eq!(prompts(&e), 1);
    assert_eq!(forwarded(&e).len(), 1, "only Ann's mention");
}

#[tokio::test]
#[ignore]
async fn bots_and_removed_members_are_never_forwarded() {
    let e = env().await;
    let bot = json!({ "type": "message", "bot_id": "B1", "channel": "C1", "channel_type": "channel",
                      "ts": "4.1", "text": "beep" });
    assert_eq!(event(&e, bot, "Ev4a").await, StatusCode::OK);
    // Ann leaves the org: her link no longer maps to anyone.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    mandate::store::remove_member(&mut tx, &MemberId::parse("ann").unwrap())
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        event(&e, mention("UANN", "4.2"), "Ev4b").await,
        StatusCode::OK
    );
    assert!(forwarded(&e).is_empty());
}

#[tokio::test]
#[ignore]
async fn only_mentions_dms_and_bound_threads_are_forwarded() {
    let e = env().await;
    let plain = |ts: &str, thread: &str| {
        json!({ "type": "message", "user": "UANN", "channel": "C1", "channel_type": "channel",
                "ts": ts, "thread_ts": thread, "text": "chatter" })
    };
    assert_eq!(event(&e, plain("5.1", "5.1"), "Ev5a").await, StatusCode::OK);
    assert!(forwarded(&e).is_empty(), "channel chatter is not forwarded");
    assert_eq!(
        event(&e, mention("UANN", "5.2"), "Ev5b").await,
        StatusCode::OK
    );
    assert_eq!(event(&e, plain("5.3", "5.2"), "Ev5c").await, StatusCode::OK);
    assert_eq!(
        forwarded(&e).len(),
        2,
        "the mention and its thread's follow-up"
    );
    let dm = json!({ "type": "message", "user": "UANN", "channel": "D9", "channel_type": "im",
                     "ts": "5.4", "text": "hello" });
    assert_eq!(event(&e, dm, "Ev5d").await, StatusCode::OK);
    assert_eq!(forwarded(&e).len(), 3);
    // A plain copy of a mention is dropped: eve gets the app_mention.
    let copy = json!({ "type": "message", "user": "UANN", "channel": "C1", "channel_type": "channel",
                       "ts": "5.5", "thread_ts": "5.2", "text": "<@UBOT> again" });
    assert_eq!(event(&e, copy, "Ev5e").await, StatusCode::OK);
    assert_eq!(forwarded(&e).len(), 3);
}

#[tokio::test]
#[ignore]
async fn starter_only_forwards_no_other_members_message() {
    let e = env().await;
    add_member(&e.s, &e.t, "cy", "Cy", false).await;
    link(&e.s, &e.t, "cy", &format!("{}:UCY", e.team)).await;
    assert_eq!(
        event(&e, mention("UANN", "6.1"), "Ev6a").await,
        StatusCode::OK
    );
    // eve reported the thread's session: Ann started it.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let (thread, agent, space): (Uuid, String, String) =
        sqlx::query_as("select id, agent, space from channel_threads where installation = $1")
            .bind(e.inst)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    let conv = Uuid::new_v4();
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, channel, thread, space) \
         values ($1, $2, 'ann', $3, 's1', '', 'working', 'slack', $4, $5)",
    )
    .bind(e.t.as_str())
    .bind(conv)
    .bind(&agent)
    .bind(thread)
    .bind(&space)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("update channel_threads set conversation = $1 where id = $2")
        .bind(conv)
        .bind(thread)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'space', $2, 'threads.multiplayer', '\"starter_only\"', 'ann')",
    )
    .bind(e.t.as_str())
    .bind(&space)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let reply = |user: &str, ts: &str| {
        json!({ "type": "message", "user": user, "channel": "C1", "channel_type": "channel",
                "ts": ts, "thread_ts": "6.1", "text": "me too" })
    };
    assert_eq!(event(&e, reply("UCY", "6.2"), "Ev6b").await, StatusCode::OK);
    assert_eq!(forwarded(&e).len(), 1, "Cy is not the starter");
    assert_eq!(
        event(&e, reply("UANN", "6.3"), "Ev6c").await,
        StatusCode::OK
    );
    assert_eq!(forwarded(&e).len(), 2);
}

/// ORY-100: before eve reports the thread's session, its opener (recorded when the gateway binds
/// the thread) is the starter; a thread whose opener is unknown forwards no one.
#[tokio::test]
#[ignore]
async fn starter_only_holds_before_eve_reports_and_fails_closed_without_an_opener() {
    let e = env().await;
    add_member(&e.s, &e.t, "cy", "Cy", false).await;
    link(&e.s, &e.t, "cy", &format!("{}:UCY", e.team)).await;
    assert_eq!(
        event(&e, mention("UANN", "8.1"), "Ev8a").await,
        StatusCode::OK
    );
    let pool = common::admin_pool().await;
    let (thread, space): (Uuid, String) =
        sqlx::query_as("select id, space from channel_threads where installation = $1")
            .bind(e.inst)
            .fetch_one(&pool)
            .await
            .unwrap();
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'space', $2, 'threads.multiplayer', '\"starter_only\"', 'ann')",
    )
    .bind(e.t.as_str())
    .bind(&space)
    .execute(&pool)
    .await
    .unwrap();
    let reply = |user: &str, ts: &str| {
        json!({ "type": "message", "user": user, "channel": "C1", "channel_type": "channel",
                "ts": ts, "thread_ts": "8.1", "text": "me too" })
    };
    // No conversation is bound yet: Cy is still not the starter.
    assert_eq!(event(&e, reply("UCY", "8.2"), "Ev8b").await, StatusCode::OK);
    assert_eq!(forwarded(&e).len(), 1, "Cy is not the opener");
    assert_eq!(
        event(&e, reply("UANN", "8.3"), "Ev8c").await,
        StatusCode::OK
    );
    assert_eq!(forwarded(&e).len(), 2);
    // A thread whose opener is unknown (bound before openers were recorded) forwards no one.
    sqlx::query("update channel_threads set opener = null where id = $1")
        .bind(thread)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        event(&e, reply("UANN", "8.4"), "Ev8d").await,
        StatusCode::OK
    );
    assert_eq!(event(&e, reply("UCY", "8.5"), "Ev8e").await, StatusCode::OK);
    assert_eq!(forwarded(&e).len(), 2, "no opener: nobody is forwarded");
}

/// The speaker of the forward assertion on one request eve received.
fn speaker(r: &Received) -> String {
    let token = r.headers["authorization"]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap();
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let a = verify_with_grace(token, &signing().verifying_key(), now, 0).unwrap();
    a.speaker().unwrap().to_string()
}

/// ORY-115: Ann and Cy mention the bot in one unbound thread at once, under an org-wide
/// `starter_only`. Both read the thread as unbound; only the opener's message reaches eve.
#[tokio::test]
#[ignore]
async fn concurrent_first_mentions_under_starter_only_forward_only_the_openers() {
    let e = env().await;
    add_member(&e.s, &e.t, "cy", "Cy", false).await;
    link(&e.s, &e.t, "cy", &format!("{}:UCY", e.team)).await;
    let pool = common::admin_pool().await;
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'org', '', 'threads.multiplayer', '\"starter_only\"', 'ann')",
    )
    .bind(e.t.as_str())
    .execute(&pool)
    .await
    .unwrap();
    // Holding the space's row uncommitted parks both requests after they read the thread as
    // unbound, so they race to bind it.
    let mut hold = pool.begin().await.unwrap();
    let holder: i32 = sqlx::query_scalar("select pg_backend_pid()")
        .fetch_one(&mut *hold)
        .await
        .unwrap();
    sqlx::query(
        "insert into channel_spaces (tenant_id, id, installation, external_id, kind) \
         values ($1, 'sp-held', $2, 'C1', 'shared')",
    )
    .bind(e.t.as_str())
    .bind(e.inst)
    .execute(&mut *hold)
    .await
    .unwrap();
    let cy = json!({ "type": "app_mention", "user": "UCY", "channel": "C1", "ts": "13.2",
                     "thread_ts": "13.1", "text": "<@UBOT> me" });
    let race = async {
        tokio::join!(
            event(&e, mention("UANN", "13.1"), "Ev13a"),
            event(&e, cy, "Ev13b"),
        )
    };
    let release = async {
        for _ in 0..100 {
            let parked: i64 = sqlx::query_scalar(
                "select count(*) from pg_stat_activity where $1 = any(pg_blocking_pids(pid))",
            )
            .bind(holder)
            .fetch_one(&pool)
            .await
            .unwrap();
            if parked == 2 {
                hold.rollback().await.unwrap();
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("both mentions never reached the space insert");
    };
    let ((a, c), ()) = tokio::join!(race, release);
    assert_eq!((a, c), (StatusCode::OK, StatusCode::OK));
    let opener: String = sqlx::query_scalar(
        "select opener from channel_threads where installation = $1 and thread_key = 'slack:C1:13.1'",
    )
    .bind(e.inst)
    .fetch_one(&pool)
    .await
    .unwrap();
    let got = forwarded(&e);
    assert_eq!(got.len(), 1, "only the opener's mention");
    assert_eq!(speaker(&got[0]), opener);
}

/// ORY-115: after eve's idle end, a replacement conversation binds to the thread; its starter,
/// not the first conversation's, is the thread's opener.
#[tokio::test]
#[ignore]
async fn after_a_replacement_conversation_its_starter_is_the_opener() {
    let e = env().await;
    add_member(&e.s, &e.t, "cy", "Cy", false).await;
    link(&e.s, &e.t, "cy", &format!("{}:UCY", e.team)).await;
    assert_eq!(
        event(&e, mention("UANN", "14.1"), "Ev14a").await,
        StatusCode::OK
    );
    // As the registry does: Ann's conversation ends, Cy's replaces it on the same thread.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let (thread, agent, space): (Uuid, String, String) =
        sqlx::query_as("select id, agent, space from channel_threads where installation = $1")
            .bind(e.inst)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    let (first, second) = (Uuid::new_v4(), Uuid::new_v4());
    for (id, member, session, from) in [
        (first, "ann", "s1", None),
        (second, "cy", "s2", Some(first)),
    ] {
        sqlx::query(
            "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, \
               channel, thread, space, handoff_from) \
             values ($1, $2, $3, $4, $5, '', 'working', 'slack', $6, $7, $8)",
        )
        .bind(e.t.as_str())
        .bind(id)
        .bind(member)
        .bind(&agent)
        .bind(session)
        .bind(thread)
        .bind(&space)
        .bind(from)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query("update channel_threads set conversation = $1 where id = $2")
            .bind(id)
            .bind(thread)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'space', $2, 'threads.multiplayer', '\"starter_only\"', 'ann')",
    )
    .bind(e.t.as_str())
    .bind(&space)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let reply = |user: &str, ts: &str| {
        json!({ "type": "message", "user": user, "channel": "C1", "channel_type": "channel",
                "ts": ts, "thread_ts": "14.1", "text": "again" })
    };
    assert_eq!(
        event(&e, reply("UCY", "14.2"), "Ev14b").await,
        StatusCode::OK
    );
    assert_eq!(
        forwarded(&e).len(),
        2,
        "Cy started the current conversation"
    );
    assert_eq!(
        event(&e, reply("UANN", "14.3"), "Ev14c").await,
        StatusCode::OK
    );
    assert_eq!(forwarded(&e).len(), 2, "Ann's conversation is over");
}

/// A click on the message at `C1:3.3`, the core's card in the tests that post one.
fn interaction(team: &str, action: &str, value: &str) -> Vec<u8> {
    interaction_on(
        team,
        json!({ "type": "message", "channel_id": "C1", "message_ts": "3.3" }),
        action,
        value,
    )
}

fn interaction_on(team: &str, container: Value, action: &str, value: &str) -> Vec<u8> {
    let payload = json!({
        "type": "block_actions", "team": { "id": team }, "user": { "id": "UANN" },
        "container": container,
        "actions": [{ "action_id": action, "value": value }],
    });
    serde_urlencoded::to_string([("payload", payload.to_string())])
        .unwrap()
        .into_bytes()
}

/// Records `external_ref` as a card the core posted through this installation.
async fn core_card(e: &Env, external_ref: &str) {
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query(
        "insert into channel_messages (tenant_id, id, installation, cause, external_ref) \
         values ($1, $2, $3, $4, $5)",
    )
    .bind(e.t.as_str())
    .bind(Uuid::new_v4())
    .bind(e.inst)
    .bind(Uuid::new_v4())
    .bind(external_ref)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
#[ignore]
async fn decide_clicks_go_to_core_actions_and_eve_input_is_dropped() {
    let e = env().await;
    core_card(&e, "C1:3.3").await;
    let form = "application/x-www-form-urlencoded";
    let path = "/v1/channels/slack/interactions";
    let decide = interaction(&e.team, "mandate:decide", "d1.token.mac");
    assert_eq!(
        post_signed(&e, path, form, decide, 0, SIGNING_SECRET)
            .await
            .0,
        StatusCode::OK
    );
    let eve_input = interaction(&e.team, "eve_input:abc", "approve");
    assert_eq!(
        post_signed(&e, path, form, eve_input, 0, SIGNING_SECRET)
            .await
            .0,
        StatusCode::OK
    );
    assert!(forwarded(&e).is_empty(), "no click ever reaches eve");
    let handled = e.actions.0.lock().unwrap().clone();
    assert_eq!(
        handled,
        vec![(
            e.t.to_string(),
            "ann".to_string(),
            "d1.token.mac".to_string()
        )]
    );
}

/// eve can't send the core's buttons, but a click is checked against the core's cards anyway: a
/// decide button on any other message (eve's copy of a real token) decides nothing.
#[tokio::test]
#[ignore]
async fn a_decide_click_counts_only_on_a_card_the_core_posted() {
    let e = env().await;
    core_card(&e, "C1:3.3").await;
    let form = "application/x-www-form-urlencoded";
    let path = "/v1/channels/slack/interactions";
    let on = |channel: &str, ts: &str| json!({ "type": "message", "channel_id": channel, "message_ts": ts });
    for container in [
        on("C1", "4.4"),
        on("C2", "3.3"),
        json!({ "type": "view", "view_id": "V1" }),
        json!({ "type": "message", "channel_id": "C1" }),
        Value::Null,
    ] {
        let click = interaction_on(&e.team, container.clone(), "mandate:decide", "d1.token.mac");
        let (status, _) = post_signed(&e, path, form, click, 0, SIGNING_SECRET).await;
        assert_eq!(status, StatusCode::OK, "{container}");
        assert!(
            e.actions.0.lock().unwrap().is_empty(),
            "decided from {container}"
        );
    }
    let click = interaction_on(&e.team, on("C1", "3.3"), "mandate:decide", "d1.token.mac");
    post_signed(&e, path, form, click, 0, SIGNING_SECRET).await;
    assert_eq!(e.actions.0.lock().unwrap().len(), 1);
}

#[tokio::test]
#[ignore]
async fn an_unknown_team_or_an_uninstalled_app_is_answered_200_and_forwards_nothing() {
    let e = env().await;
    // 200, not 404: Slack turns off the app's events for every workspace if too many fail.
    let unknown = team();
    let other = json!({
        "type": "event_callback", "team_id": unknown, "event_id": "Ev7a",
        "event": mention("UANN", "7.1"),
    });
    let (status, _) = post_signed(
        &e,
        "/v1/channels/slack/events",
        "application/json",
        serde_json::to_vec(&other).unwrap(),
        0,
        SIGNING_SECRET,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let click = interaction(&unknown, "mandate:decide", "d1.token.mac");
    let form = "application/x-www-form-urlencoded";
    let (status, _) = post_signed(
        &e,
        "/v1/channels/slack/interactions",
        form,
        click,
        0,
        SIGNING_SECRET,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(e.actions.0.lock().unwrap().is_empty());
    // Slack uninstalls the app: off in the same transaction as its event.
    let gone = json!({ "type": "app_uninstalled" });
    assert_eq!(event(&e, gone, "Ev7b").await, StatusCode::OK);
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let disabled: bool = sqlx::query_scalar(
        "select disabled_at is not null from channel_installations where id = $1",
    )
    .bind(e.inst)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert!(disabled);
    let events = outbox(&e.s, &e.t).await;
    let removed: Vec<_> = events
        .iter()
        .filter(|(k, _)| k == "channel.removed.v1")
        .collect();
    assert_eq!(removed.len(), 1);
    assert_eq!(removed[0].1["actor"]["kind"], "system");
    assert_eq!(
        event(&e, mention("UANN", "7.2"), "Ev7c").await,
        StatusCode::OK
    );
    assert!(forwarded(&e).is_empty());
}

#[tokio::test]
#[ignore]
async fn an_account_linked_in_another_tenant_is_unlinked_here() {
    let e = env().await;
    let other = tenant();
    let s = app_store().await;
    add_member(&s, &other, "zed", "Zed", false).await;
    link(&s, &other, "zed", &format!("{}:UZED", e.team)).await;
    assert_eq!(
        event(&e, mention("UZED", "8.1"), "Ev8").await,
        StatusCode::OK
    );
    assert!(forwarded(&e).is_empty());
}

#[tokio::test]
#[ignore]
async fn no_provider_id_text_or_token_reaches_an_event() {
    let e = env().await;
    assert_eq!(
        event(&e, mention("UANN", "9.1"), "Ev9a").await,
        StatusCode::OK
    );
    assert_eq!(
        event(&e, json!({ "type": "app_uninstalled" }), "Ev9b").await,
        StatusCode::OK
    );
    for (kind, data) in outbox(&e.s, &e.t).await {
        let d = data.to_string();
        for planted in [e.team.as_str(), "UANN", "C1", "hi", REAL_TOKEN] {
            assert!(!d.contains(planted), "{kind}: {d}");
        }
    }
}

#[tokio::test]
#[ignore]
async fn a_paused_team_bot_is_never_forwarded_even_in_its_bound_thread() {
    let e = env().await;
    // The workspace answers with team `eng`'s bot.
    let pool = common::admin_pool().await;
    for sql in [
        "insert into teams (tenant_id, id) values ($1, 'eng')",
        "insert into agents (tenant_id, id, kind, owner_team) values ($1, 'eng-bot', 'team', 'eng')",
        "update channel_installations set agent = 'eng-bot' where tenant_id = $1",
    ] {
        sqlx::query(sql)
            .bind(e.t.as_str())
            .execute(&pool)
            .await
            .unwrap();
    }
    assert_eq!(
        event(&e, mention("UANN", "9.1"), "Ev9a").await,
        StatusCode::OK
    );
    assert_eq!(forwarded(&e).len(), 1);
    // Paused (ORY-193): neither its bound thread nor a new mention reaches eve.
    sqlx::query(
        "update agents set disabled = true, disabled_reason = 'paused' where tenant_id = $1 and id = 'eng-bot'",
    )
    .bind(e.t.as_str())
    .execute(&pool)
    .await
    .unwrap();
    let follow = json!({ "type": "message", "user": "UANN", "channel": "C1", "channel_type": "channel",
                         "ts": "9.2", "thread_ts": "9.1", "text": "more" });
    assert_eq!(event(&e, follow, "Ev9b").await, StatusCode::OK);
    assert_eq!(
        event(&e, mention("UANN", "9.3"), "Ev9c").await,
        StatusCode::OK
    );
    assert_eq!(forwarded(&e).len(), 1);
}
