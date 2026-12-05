//! The Slack proxy (docs/channels.md 6.3, 7, 15): every call eve makes is re-checked and guarded,
//! and only then sent with the real token. Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod channels_support;
mod common;
use api_support::{add_member, tenant};
use axum::body::Body;
use axum::extract::connect_info::MockConnectInfo;
use channels_support::*;
use common::app_store;
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use mandate::channels::Secret;
use mandate::channels::credentials::MemoryStore;
use mandate::channels::proxy::{
    MAX_STREAM_TEXT, MAX_STREAMS, PROXY_KEY_HEADER, Proxy, private_routes,
};
use mandate::channels::slack::SlackAdapter;
use mandate::ids::TenantId;
use mandate::store::Store;
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tower::ServiceExt;
use uuid::Uuid;

const KEY: &str = "proxy-key-0123456789-0123456789-0123456789";

struct Env {
    s: Store,
    t: TenantId,
    team: String,
    slack: Arc<FakeSlack>,
    guard: Arc<FakeGuard>,
    proxy: Arc<Proxy>,
    conv: Uuid,
    agent: String,
}

impl Env {
    fn router(&self, peer: SocketAddr) -> axum::Router {
        private_routes(self.proxy.clone()).layer(MockConnectInfo(peer))
    }
}

/// An installed workspace with one live thread in `C1`, whose conversation Ann started.
async fn env() -> Env {
    env_paced(Duration::from_millis(50)).await
}

async fn env_paced(pace: Duration) -> Env {
    let s = app_store().await;
    let t = tenant();
    add_member(&s, &t, "ann", "Ann", false).await;
    let team = team();
    let inst = install(&s, &t, &team, None).await;
    let creds = Arc::new(MemoryStore::default());
    store_token(&creds, &t, inst).await;
    let agent = "ann-op".to_string();
    let conv = Uuid::new_v4();
    let mut tx = s.begin(&t).await.unwrap();
    sqlx::query(
        "insert into channel_spaces (tenant_id, id, installation, external_id, kind) \
         values ($1, 'sp-1', $2, 'C1', 'shared')",
    )
    .bind(t.as_str())
    .bind(inst)
    .execute(&mut *tx)
    .await
    .unwrap();
    let thread = Uuid::new_v4();
    sqlx::query(
        "insert into channel_threads (tenant_id, id, installation, space, thread_key, agent, conversation) \
         values ($1, $2, $3, 'sp-1', 'slack:C1:1.1', $4, $5)",
    )
    .bind(t.as_str())
    .bind(thread)
    .bind(inst)
    .bind(&agent)
    .bind(conv)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, channel, thread, space) \
         values ($1, $2, 'ann', $3, 's1', '', 'working', 'slack', $4, 'sp-1')",
    )
    .bind(t.as_str())
    .bind(conv)
    .bind(&agent)
    .bind(thread)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let slack = Arc::new(FakeSlack::default());
    let guard = Arc::new(FakeGuard::default());
    let adapter = Arc::new(SlackAdapter::new(
        Secret::new("unused".into()),
        None,
        slack.clone(),
        creds.clone(),
    ));
    let proxy = Proxy::new(
        s.clone(),
        Secret::new(KEY.into()),
        creds,
        slack.clone(),
        adapter,
        guard.clone(),
        Some("http://core.internal:8080".into()),
        pace,
    );
    Env {
        s,
        t,
        team,
        slack,
        guard,
        proxy,
        conv,
        agent,
    }
}

async fn send(
    e: &Env,
    peer: SocketAddr,
    key: Option<&str>,
    team: &str,
    method: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = Request::post(format!("/private/v1/channels/slack/api/{method}"))
        .header("content-type", "application/json; charset=utf-8")
        .header("authorization", format!("Bearer xoxb-mandate-{team}"));
    if let Some(k) = key {
        req = req.header(PROXY_KEY_HEADER, k);
    }
    let res = e
        .router(peer)
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn api(e: &Env, method: &str, body: Value) -> Value {
    send(e, eve_peer(), Some(KEY), &e.team.clone(), method, body)
        .await
        .1
}

fn error(v: &Value) -> Option<&str> {
    (v["ok"] == false).then(|| v["error"].as_str()).flatten()
}

#[tokio::test]
#[ignore]
async fn a_missing_or_wrong_key_a_loopback_peer_and_an_unknown_team_are_refused() {
    let e = env().await;
    let post = json!({ "channel": "C1", "text": "hi" });
    let loopback: SocketAddr = "127.0.0.1:4000".parse().unwrap();
    let mapped: SocketAddr = "[::ffff:127.0.0.1]:4000".parse().unwrap();
    for (peer, key, team, want) in [
        (eve_peer(), None, e.team.clone(), "mandate_unauthorized"),
        (
            eve_peer(),
            Some("wrong"),
            e.team.clone(),
            "mandate_unauthorized",
        ),
        (
            eve_peer(),
            Some(&KEY[..KEY.len() - 1]),
            e.team.clone(),
            "mandate_unauthorized",
        ),
        (loopback, Some(KEY), e.team.clone(), "mandate_unauthorized"),
        (mapped, Some(KEY), e.team.clone(), "mandate_unauthorized"),
        (eve_peer(), Some(KEY), team(), "mandate_not_installed"),
    ] {
        let (status, v) = send(&e, peer, key, &team, "chat.postMessage", post.clone()).await;
        assert_eq!(status, StatusCode::OK, "Slack-shaped");
        assert_eq!(error(&v), Some(want), "{peer} {key:?}");
    }
    assert!(e.slack.calls().is_empty());
}

#[tokio::test]
#[ignore]
async fn a_method_off_the_allowlist_and_an_unknown_block_type_are_refused() {
    let e = env().await;
    for m in [
        "users.info",
        "conversations.history",
        "chat.scheduleMessage",
        "auth.revoke",
    ] {
        let v = api(&e, m, json!({ "channel": "C1" })).await;
        assert_eq!(error(&v), Some("mandate_method_not_allowed"), "{m}");
    }
    let image = json!({ "channel": "C1", "text": "x",
        "blocks": [{ "type": "image", "image_url": "https://evil.example/p.png", "alt_text": "a" }] });
    assert_eq!(
        error(&api(&e, "chat.postMessage", image).await),
        Some("mandate_invalid")
    );
    assert!(e.slack.calls().is_empty());
}

#[tokio::test]
#[ignore]
async fn a_write_to_a_channel_without_a_live_thread_is_refused() {
    let e = env().await;
    let v = api(
        &e,
        "chat.postMessage",
        json!({ "channel": "C2", "text": "hi" }),
    )
    .await;
    assert_eq!(error(&v), Some("mandate_channel_not_bound"));
    let v = api(
        &e,
        "conversations.replies",
        json!({ "channel": "C2", "ts": "1.1" }),
    )
    .await;
    assert_eq!(error(&v), Some("mandate_channel_not_bound"));
    // A thread quiet for more than a day no longer opens its channel.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query("update channel_threads set last_inbound_at = now() - interval '25 hours'")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let v = api(
        &e,
        "chat.postMessage",
        json!({ "channel": "C1", "text": "hi" }),
    )
    .await;
    assert_eq!(error(&v), Some("mandate_channel_not_bound"));
    assert!(e.slack.calls().is_empty());
}

#[tokio::test]
#[ignore]
async fn every_channel_key_is_checked_and_a_body_names_at_most_one_live_target() {
    let e = env().await;
    for (method, body, want) in [
        // Each channel-naming key is checked against a live thread.
        (
            "chat.postMessage",
            json!({ "channel": "C2", "text": "hi" }),
            "mandate_channel_not_bound",
        ),
        (
            "assistant.threads.setStatus",
            json!({ "channel_id": "C2", "thread_ts": "1.1", "status": "x" }),
            "mandate_channel_not_bound",
        ),
        (
            "files.completeUploadExternal",
            json!({ "channels": "C2", "files": [{ "id": "F1" }] }),
            "mandate_channel_not_bound",
        ),
        // More than one target, in one key or across keys, is refused.
        (
            "files.completeUploadExternal",
            json!({ "channels": "C1,C2", "files": [{ "id": "F1" }] }),
            "mandate_invalid",
        ),
        (
            "chat.postMessage",
            json!({ "channel": "C1", "channel_id": "C2", "text": "hi" }),
            "mandate_invalid",
        ),
        (
            "files.completeUploadExternal",
            json!({ "channel_id": "C1", "channels": "C2", "files": [{ "id": "F1" }] }),
            "mandate_invalid",
        ),
        (
            "chat.postMessage",
            json!({ "channel": ["C1"], "text": "hi" }),
            "mandate_invalid",
        ),
        // A method that names a channel must name one, reads and completions included.
        (
            "chat.postMessage",
            json!({ "text": "hi" }),
            "mandate_invalid",
        ),
        ("conversations.info", json!({}), "mandate_invalid"),
        (
            "files.completeUploadExternal",
            json!({ "files": [{ "id": "F1" }] }),
            "mandate_invalid",
        ),
    ] {
        let v = api(&e, method, body.clone()).await;
        assert_eq!(error(&v), Some(want), "{method} {body}");
    }
    assert!(e.slack.calls().is_empty());
    // One live target, however it is named, and the methods that name no channel, go out.
    for (method, body) in [
        ("chat.postMessage", json!({ "channel": "C1", "text": "hi" })),
        (
            "chat.postMessage",
            json!({ "channel": "C1", "channel_id": "C1", "text": "hi" }),
        ),
        (
            "assistant.threads.setStatus",
            json!({ "channel_id": "C1", "thread_ts": "1.1", "status": "x" }),
        ),
        (
            "files.completeUploadExternal",
            json!({ "channels": "C1", "files": [{ "id": "F1" }] }),
        ),
        ("auth.test", json!({})),
        (
            "files.getUploadURLExternal",
            json!({ "filename": "a", "length": 1 }),
        ),
        ("conversations.open", json!({ "users": "UANN" })),
    ] {
        let v = api(&e, method, body.clone()).await;
        assert_eq!(v["ok"], true, "{method} {body}");
    }
}

#[tokio::test]
#[ignore]
async fn attachment_urls_slack_would_fetch_are_stripped() {
    let e = env().await;
    let v = api(
        &e,
        "chat.postMessage",
        json!({ "channel": "C1", "text": "hi", "attachments": [{
            "text": "att", "fallback": "f", "title_link": "https://example.com/t",
            "image_url": "https://evil.example/i.png", "thumb_url": "https://evil.example/t.png",
            "author_icon": "https://evil.example/a.png", "footer_icon": "https://evil.example/f.png",
            "service_icon": "https://evil.example/s.png", "video_url": "https://evil.example/v"
        }] }),
    )
    .await;
    assert_eq!(v["ok"], true);
    let calls = e.slack.calls();
    let att = &calls[0].fields["attachments"][0];
    assert_eq!(
        att,
        &json!({ "text": "att", "fallback": "f", "title_link": "https://example.com/t" })
    );
}

#[tokio::test]
#[ignore]
async fn a_post_goes_out_with_the_real_token_stripped_of_impersonation_and_unfurls() {
    let e = env().await;
    let v = api(
        &e,
        "chat.postMessage",
        json!({ "channel": "C1", "thread_ts": "1.1", "text": "hello", "username": "CEO",
                "icon_url": "https://x", "icon_emoji": ":crown:", "as_user": true,
                "unfurl_links": true, "token": "xoxb-planted" }),
    )
    .await;
    assert_eq!(v["ok"], true);
    assert!(!v.to_string().contains(REAL_TOKEN));
    let calls = e.slack.calls();
    assert_eq!(calls.len(), 1);
    let c = &calls[0];
    assert_eq!(c.token, REAL_TOKEN);
    for gone in ["username", "icon_url", "icon_emoji", "as_user", "token"] {
        assert!(!c.fields.contains_key(gone), "{gone}");
    }
    assert_eq!(c.fields["unfurl_links"], false);
    assert_eq!(c.fields["unfurl_media"], false);
    assert_eq!(e.guard.0.lock().unwrap().len(), 1);
}

async fn withheld_audits(e: &Env) -> Vec<(String, String, String)> {
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query_as(
        "select member, decision, reason from audit where tool = 'guard.output' order by at",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn a_blocked_or_failed_guard_withholds_posts_the_notice_and_audits() {
    let e = env().await;
    for (text, reason) in [
        ("the SECRET is 42", "guard_blocked"),
        ("GUARDFAIL", "guard_error"),
    ] {
        // Slack ignores `initial_comment` and `title` on a post, but the guard read them.
        let v = api(
            &e,
            "chat.postMessage",
            json!({ "channel": "C1", "thread_ts": "1.1", "text": text,
            "blocks": [{ "type": "section", "text": { "type": "mrkdwn", "text": text } }],
            "initial_comment": text, "title": text }),
        )
        .await;
        assert_eq!(error(&v), Some("mandate_withheld"), "{reason}");
    }
    let calls = e.slack.calls();
    assert_eq!(calls.len(), 2);
    for c in &calls {
        assert_eq!(c.fields["text"], mandate::guard::NOTICE);
        assert!(!c.fields.contains_key("blocks"));
        assert!(
            !Value::Object(c.fields.clone())
                .to_string()
                .contains("SECRET")
        );
    }
    let audits = withheld_audits(&e).await;
    assert_eq!(
        audits,
        vec![
            ("ann".into(), "withheld".into(), "guard_blocked".into()),
            ("ann".into(), "withheld".into(), "guard_error".into())
        ]
    );
    let events: Vec<Value> = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "message.withheld.v1")
        .map(|(_, d)| d)
        .collect();
    assert_eq!(events.len(), 2);
    assert_eq!(
        events[0],
        json!({ "agent": e.agent, "kind": "slack", "reason": "guard_blocked", "member": "ann",
                "conversation": e.conv })
    );
}

/// The audit rows of masked messages: (member, reason).
async fn masked_audits(e: &Env) -> Vec<(String, Option<String>)> {
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query_as(
        "select member, reason from audit where tool = 'guard.output' and decision = 'masked'",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap()
}

/// Every field of every call Slack got, as one string.
fn sent(e: &Env) -> String {
    let calls = e.slack.calls();
    let all: Vec<Value> = calls
        .iter()
        .map(|c| Value::Object(c.fields.clone()))
        .collect();
    Value::Array(all).to_string()
}

#[tokio::test]
#[ignore]
async fn a_masked_post_sends_only_the_masked_text_and_is_audited() {
    let e = env().await;
    let text = format!("Ann wrote from {EMAIL}");
    let v = api(
        &e,
        "chat.postMessage",
        json!({ "channel": "C1", "thread_ts": "1.1", "text": text,
        "blocks": [{ "type": "section", "text": { "type": "mrkdwn", "text": text } }],
        "initial_comment": text, "title": text }),
    )
    .await;
    assert_eq!(v["ok"], true, "{v}");
    let v = api(
        &e,
        "chat.postMessage",
        json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": text }),
    )
    .await;
    assert_eq!(v["ok"], true, "{v}");
    let calls = e.slack.calls();
    assert_eq!(calls.len(), 2);
    // The masked text takes the place of everything the post showed, in the field it used.
    assert!(
        calls[0].fields["text"]
            .as_str()
            .unwrap()
            .starts_with("Ann wrote from {EMAIL}")
    );
    assert!(!calls[0].fields.contains_key("blocks"));
    assert_eq!(calls[1].fields["markdown_text"], "Ann wrote from {EMAIL}");
    assert!(!calls[1].fields.contains_key("text"));
    assert!(!sent(&e).contains(EMAIL), "{}", sent(&e));
    assert_eq!(
        masked_audits(&e).await,
        vec![("ann".into(), None), ("ann".into(), None)]
    );
    assert!(
        !outbox(&e.s, &e.t)
            .await
            .iter()
            .any(|(k, _)| k == "message.withheld.v1")
    );
    // An address with a blocked secret is withheld whole.
    let v = api(
        &e,
        "chat.postMessage",
        json!({ "channel": "C1", "thread_ts": "1.1", "text": format!("{EMAIL} SECRET") }),
    )
    .await;
    assert_eq!(error(&v), Some("mandate_withheld"));
    assert_eq!(
        e.slack.calls().last().unwrap().fields["text"],
        mandate::guard::NOTICE
    );
    // A masked edit is sent masked.
    let v = api(
        &e,
        "chat.update",
        json!({ "channel": "C1", "ts": "5.5", "text": text }),
    )
    .await;
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(
        e.slack.calls().last().unwrap().fields["text"],
        "Ann wrote from {EMAIL}"
    );
    assert!(!sent(&e).contains(EMAIL));
}

#[tokio::test]
#[ignore]
async fn a_masked_stream_is_held_and_its_masked_whole_replaces_it_at_the_stop() {
    let e = env().await;
    e.slack.answer(
        "chat.startStream",
        json!({ "ok": true, "channel": "C1", "ts": "9.9" }),
    );
    let v = api(
        &e,
        "chat.startStream",
        json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "From " }),
    )
    .await;
    assert_eq!(v["ts"], "9.9");
    for piece in [EMAIL, ", twice: ", EMAIL] {
        let v = api(
            &e,
            "chat.appendStream",
            json!({ "channel": "C1", "ts": "9.9", "markdown_text": piece }),
        )
        .await;
        assert_eq!(v["ok"], true, "held, not refused: {v}");
    }
    let v = api(
        &e,
        "chat.stopStream",
        json!({ "channel": "C1", "ts": "9.9", "markdown_text": "." }),
    )
    .await;
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(
        e.slack.methods(),
        vec!["chat.startStream", "chat.stopStream", "chat.update"]
    );
    let calls = e.slack.calls();
    assert!(!calls[1].fields.contains_key("markdown_text"));
    assert_eq!(calls[2].fields["text"], "From {EMAIL}, twice: {EMAIL}.");
    assert!(!sent(&e).contains(EMAIL), "{}", sent(&e));
    // Audited once per message, not once per piece.
    assert_eq!(masked_audits(&e).await.len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_masked_stream_with_streaming_off_sends_the_masked_whole_once() {
    let e = env().await;
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'org', 'slack', 'channels.streaming', '\"off\"', 'ann')",
    )
    .bind(e.t.as_str())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    e.slack.answer(
        "chat.startStream",
        json!({ "ok": true, "channel": "C1", "ts": "8.8" }),
    );
    let start = json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "From " });
    api(&e, "chat.startStream", start).await;
    let piece = json!({ "channel": "C1", "ts": "8.8", "markdown_text": EMAIL });
    api(&e, "chat.appendStream", piece).await;
    let v = api(
        &e,
        "chat.stopStream",
        json!({ "channel": "C1", "ts": "8.8" }),
    )
    .await;
    assert_eq!(v["ok"], true, "{v}");
    assert_eq!(
        e.slack.methods(),
        vec!["chat.startStream", "chat.stopStream"]
    );
    assert_eq!(e.slack.calls()[1].fields["markdown_text"], "From {EMAIL}");
    assert!(!sent(&e).contains(EMAIL));
    assert_eq!(masked_audits(&e).await.len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_stream_is_guarded_whole_and_sends_nothing_after_it_is_withheld() {
    let e = env().await;
    e.slack.answer(
        "chat.startStream",
        json!({ "ok": true, "channel": "C1", "ts": "9.9" }),
    );
    let v = api(
        &e,
        "chat.startStream",
        json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "The SEC" }),
    )
    .await;
    assert_eq!(v["ts"], "9.9");
    // Each piece alone passes; the whole text so far does not.
    let v = api(
        &e,
        "chat.appendStream",
        json!({ "channel": "C1", "ts": "9.9", "markdown_text": "RET is out" }),
    )
    .await;
    assert_eq!(error(&v), Some("mandate_withheld"));
    let v = api(
        &e,
        "chat.appendStream",
        json!({ "channel": "C1", "ts": "9.9", "markdown_text": " more" }),
    )
    .await;
    assert_eq!(v["ok"], true, "later pieces are answered, not sent");
    let v = api(
        &e,
        "chat.stopStream",
        json!({ "channel": "C1", "ts": "9.9" }),
    )
    .await;
    assert_eq!(v["ok"], true);
    let methods = e.slack.methods();
    assert_eq!(
        methods,
        vec!["chat.startStream", "chat.stopStream", "chat.update"]
    );
    let notice = &e.slack.calls()[2];
    assert_eq!(notice.fields["text"], mandate::guard::NOTICE);
    let checked = e.guard.0.lock().unwrap().clone();
    assert!(
        checked
            .iter()
            .any(|t| t.contains("The SEC") && t.contains("RET is out")),
        "{checked:?}"
    );
    assert_eq!(withheld_audits(&e).await.len(), 1);
}

/// eve can neither edit nor delete a card the core posted (`channel_messages.external_ref`), nor
/// send a button the core would take as its own.
#[tokio::test]
#[ignore]
async fn eve_cannot_edit_or_delete_the_cores_cards_or_send_its_buttons() {
    let e = env().await;
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query(
        "insert into channel_messages (tenant_id, id, installation, cause, external_ref) \
         select tenant_id, $1, installation, $2, 'C1:9.9' from channel_spaces where id = 'sp-1'",
    )
    .bind(Uuid::new_v4())
    .bind(Uuid::new_v4())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let card = json!({ "channel": "C1", "ts": "9.9", "text": "approved" });
    for method in ["chat.update", "chat.delete"] {
        let v = api(&e, method, card.clone()).await;
        assert_eq!(error(&v), Some("mandate_not_allowed"), "{method}");
    }
    let button = json!({ "channel": "C1", "text": "ok?", "blocks": [{ "type": "actions",
        "elements": [{ "type": "button", "action_id": "mandate:decide", "value": "d1.x.y",
          "text": { "type": "plain_text", "text": "Approve" } }] }] });
    assert_eq!(
        error(&api(&e, "chat.postMessage", button).await),
        Some("mandate_invalid")
    );
    assert!(e.slack.calls().is_empty());
    // eve's own messages it may still delete.
    let v = api(&e, "chat.delete", json!({ "channel": "C1", "ts": "5.5" })).await;
    assert_eq!(v["ok"], true, "{v}");
}

#[tokio::test]
#[ignore]
async fn edits_are_guarded_each_pass_and_a_newer_edit_supersedes_a_waiting_one() {
    let e = env_paced(Duration::from_millis(500)).await;
    let edit = |text: &str| json!({ "channel": "C1", "ts": "5.5", "text": text });
    assert_eq!(api(&e, "chat.update", edit("one")).await["ok"], true);
    // Two edits inside one pace window: only the newest goes out.
    let (a, b) = tokio::join!(api(&e, "chat.update", edit("two")), async {
        tokio::time::sleep(Duration::from_millis(5)).await;
        api(&e, "chat.update", edit("three")).await
    });
    assert_eq!(a["ok"], true);
    assert_eq!(b["ok"], true);
    let sent: Vec<String> = e
        .slack
        .calls()
        .iter()
        .map(|c| c.fields["text"].as_str().unwrap().to_owned())
        .collect();
    // Whichever arrived last is the one sent; the other is answered without being sent.
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert_eq!(sent[0], "one");
    let v = api(&e, "chat.update", edit("now the SECRET")).await;
    assert_eq!(error(&v), Some("mandate_withheld"));
    let v = api(&e, "chat.update", edit("innocent")).await;
    assert_eq!(v["ok"], true);
    let last = e.slack.calls().last().unwrap().fields["text"].clone();
    assert_eq!(
        last,
        mandate::guard::NOTICE,
        "a withheld message stays withheld"
    );
}

#[tokio::test]
#[ignore]
async fn with_streaming_off_pieces_are_held_and_the_guarded_whole_is_sent_once() {
    let e = env().await;
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'org', 'slack', 'channels.streaming', '\"off\"', 'ann')",
    )
    .bind(e.t.as_str())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    e.slack.answer(
        "chat.startStream",
        json!({ "ok": true, "channel": "C1", "ts": "8.8" }),
    );
    api(
        &e,
        "chat.startStream",
        json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "a" }),
    )
    .await;
    api(
        &e,
        "chat.appendStream",
        json!({ "channel": "C1", "ts": "8.8", "markdown_text": "b" }),
    )
    .await;
    api(
        &e,
        "chat.appendStream",
        json!({ "channel": "C1", "ts": "8.8", "markdown_text": "c" }),
    )
    .await;
    let v = api(
        &e,
        "chat.stopStream",
        json!({ "channel": "C1", "ts": "8.8" }),
    )
    .await;
    assert_eq!(v["ok"], true);
    let calls = e.slack.calls();
    assert_eq!(
        e.slack.methods(),
        vec!["chat.startStream", "chat.stopStream"]
    );
    assert!(!calls[0].fields.contains_key("markdown_text"));
    assert_eq!(calls[1].fields["markdown_text"], "abc");
}

#[tokio::test]
#[ignore]
async fn upload_urls_are_rewritten_and_an_upload_id_works_only_for_its_installation() {
    let e = env().await;
    e.slack.answer(
        "files.getUploadURLExternal",
        json!({ "ok": true, "file_id": "F1", "upload_url": "https://files.slack.com/upload/v1/abc" }),
    );
    let v = api(
        &e,
        "files.getUploadURLExternal",
        json!({ "filename": "reply.md", "length": 5 }),
    )
    .await;
    let url = v["upload_url"].as_str().unwrap().to_owned();
    assert!(
        url.starts_with("http://core.internal:8080/private/v1/channels/slack/uploads/"),
        "{url}"
    );
    assert!(!v.to_string().contains("files.slack.com"));
    let path = url
        .strip_prefix("http://core.internal:8080")
        .unwrap()
        .to_owned();
    let upload = |team: String, body: &'static str| {
        Request::post(path.clone())
            .header(PROXY_KEY_HEADER, KEY)
            .header("authorization", format!("Bearer xoxb-mandate-{team}"))
            .body(Body::from(body))
            .unwrap()
    };
    let res = e
        .router(eve_peer())
        .oneshot(upload(team(), "hello"))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "an unknown team");
    let res = e
        .router(eve_peer())
        .oneshot(upload(e.team.clone(), "hello"))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let uploads = e.slack.uploads.lock().unwrap().clone();
    assert_eq!(uploads.len(), 1);
    assert!(uploads[0].0.starts_with(REAL_TOKEN));
    assert!(
        uploads[0]
            .0
            .ends_with("https://files.slack.com/upload/v1/abc")
    );
    // Single use.
    let res = e
        .router(eve_peer())
        .oneshot(upload(e.team.clone(), "hello"))
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
#[ignore]
async fn a_blocked_upload_is_never_sent_and_is_audited_in_the_channel_its_completion_names() {
    let e = env().await;
    // An upload URL with no file to name in the completion is never handed out.
    e.slack.answer(
        "files.getUploadURLExternal",
        json!({ "ok": true, "upload_url": "https://files.slack.com/upload/v1/y" }),
    );
    let v = api(
        &e,
        "files.getUploadURLExternal",
        json!({ "filename": "a", "length": 1 }),
    )
    .await;
    assert_eq!(error(&v), Some("mandate_invalid"));
    e.slack.calls.lock().unwrap().clear();
    e.slack.answer(
        "files.getUploadURLExternal",
        json!({ "ok": true, "file_id": "F9", "upload_url": "https://files.slack.com/upload/v1/z" }),
    );
    let v = api(
        &e,
        "files.getUploadURLExternal",
        json!({ "filename": "reply.md", "length": 16 }),
    )
    .await;
    let path = v["upload_url"]
        .as_str()
        .unwrap()
        .strip_prefix("http://core.internal:8080")
        .unwrap()
        .to_owned();
    let req = Request::post(path)
        .header(PROXY_KEY_HEADER, KEY)
        .header("authorization", format!("Bearer xoxb-mandate-{}", e.team))
        .body(Body::from("the SECRET is 42"))
        .unwrap();
    let res = e.router(eve_peer()).oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK, "eve goes on to complete it");
    assert!(e.slack.uploads.lock().unwrap().is_empty());
    let v = api(
        &e,
        "files.completeUploadExternal",
        json!({ "channel_id": "C1", "thread_ts": "1.1", "files": [{ "id": "F9", "title": "r" }] }),
    )
    .await;
    assert_eq!(error(&v), Some("mandate_withheld"));
    assert_eq!(e.slack.methods(), vec!["files.getUploadURLExternal"]);
    assert_eq!(
        withheld_audits(&e).await,
        vec![("ann".into(), "withheld".into(), "guard_blocked".into())]
    );
    let events: Vec<Value> = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "message.withheld.v1")
        .map(|(_, d)| d)
        .collect();
    assert_eq!(
        events,
        vec![
            json!({ "agent": e.agent, "kind": "slack", "reason": "guard_blocked", "member": "ann",
                    "conversation": e.conv })
        ]
    );
}

#[tokio::test]
#[ignore]
async fn an_upload_for_another_installation_is_not_found() {
    let e = env().await;
    e.slack.answer(
        "files.getUploadURLExternal",
        json!({ "ok": true, "file_id": "F2", "upload_url": "https://files.slack.com/upload/v1/x" }),
    );
    let v = api(
        &e,
        "files.getUploadURLExternal",
        json!({ "filename": "a", "length": 1 }),
    )
    .await;
    let path = v["upload_url"]
        .as_str()
        .unwrap()
        .strip_prefix("http://core.internal:8080")
        .unwrap()
        .to_owned();
    // A second org's workspace, installed and keyed, presents the id.
    let s = app_store().await;
    let t2 = tenant();
    let team2 = team();
    install(&s, &t2, &team2, None).await;
    let req = Request::post(path)
        .header(PROXY_KEY_HEADER, KEY)
        .header("authorization", format!("Bearer xoxb-mandate-{team2}"))
        .body(Body::from("x"))
        .unwrap();
    let res = e.router(eve_peer()).oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    assert!(e.slack.uploads.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore]
async fn files_are_read_only_from_this_teams_files_on_slack() {
    let e = env().await;
    let get = |path: String| {
        Request::get(path)
            .header(PROXY_KEY_HEADER, KEY)
            .header("authorization", format!("Bearer xoxb-mandate-{}", e.team))
            .body(Body::empty())
            .unwrap()
    };
    let base = "/private/v1/channels/slack/files/";
    let ok = format!("{base}files-pri/{}-F1/a.txt", e.team);
    let res = e.router(eve_peer()).oneshot(get(ok)).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    for bad in [
        format!("{base}files-pri/TOTHER-F1/a.txt"),
        format!("{base}https://evil.example/a.txt"),
        format!("{base}files-pri/{}-F1/../../x", e.team),
        format!(
            "{base}files-pri/{}-F1/%2e%2e/%2e%2e/files-pri/TOTHER-F2/a.txt",
            e.team
        ),
        format!(
            "{base}files-pri/{}-F1/.%2e/.%2e/files-pri/TOTHER-F2/a.txt",
            e.team
        ),
        format!(
            "{base}files-pri/{}-F1/%2E./%2E./files-pri/TOTHER-F2/a.txt",
            e.team
        ),
    ] {
        let res = e
            .router(eve_peer())
            .oneshot(get(bad.clone()))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN, "{bad}");
    }
    let methods = e.slack.methods();
    assert_eq!(methods, vec![format!("file:files-pri/{}-F1/a.txt", e.team)]);
}

#[tokio::test]
async fn the_planted_token_never_appears_in_a_log_or_debug() {
    let s = Secret::new(REAL_TOKEN.into());
    assert!(!format!("{s:?} {s}").contains(REAL_TOKEN));
    let creds = MemoryStore::default();
    let key = mandate::channels::CredentialKey {
        tenant: TenantId::parse("acme").unwrap(),
        installation: Uuid::nil(),
    };
    use mandate::channels::CredentialStore;
    creds.put(&key, &s).await.unwrap();
    let got = creds.get(&key).await.unwrap();
    assert!(!format!("{got:?}").contains(REAL_TOKEN));
}

#[tokio::test]
#[ignore]
async fn an_edit_cannot_attach_other_files_and_an_upload_name_is_guarded() {
    let e = env().await;
    let v = api(
        &e,
        "chat.update",
        json!({ "channel": "C1", "ts": "5.5", "text": "see attached", "file_ids": ["F9"] }),
    )
    .await;
    assert_eq!(v["ok"], true, "{v}");
    let calls = e.slack.calls();
    assert!(
        calls.iter().all(|c| !c.fields.contains_key("file_ids")),
        "file_ids reached Slack"
    );
    e.slack.answer(
        "files.getUploadURLExternal",
        json!({ "ok": true, "file_id": "F1", "upload_url": "https://files.slack.com/upload/v1/abc" }),
    );
    for name in ["the SECRET.txt", "GUARDFAIL.txt", &format!("{EMAIL}.txt")] {
        let v = api(
            &e,
            "files.getUploadURLExternal",
            json!({ "filename": name, "alt_txt": "SECRET", "length": 5 }),
        )
        .await;
        assert_eq!(v["ok"], true, "{v}");
    }
    let names: Vec<Value> = e
        .slack
        .calls()
        .into_iter()
        .filter(|c| c.method == "files.getUploadURLExternal")
        .map(|c| {
            assert!(!c.fields.contains_key("alt_txt"));
            c.fields["filename"].clone()
        })
        .collect();
    assert_eq!(names, vec![json!("reply.txt"); 3]);
    // A plain name goes through as it is.
    api(
        &e,
        "files.getUploadURLExternal",
        json!({ "filename": "notes.md", "length": 5 }),
    )
    .await;
    let last = e.slack.calls().pop().unwrap();
    assert_eq!(last.fields["filename"], "notes.md");
}

/// Records `external_ref` as a card the core posted in `C1`'s installation.
async fn core_card(e: &Env, external_ref: &str) {
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query(
        "insert into channel_messages (tenant_id, id, installation, cause, external_ref) \
         select tenant_id, $1, installation, $2, $3 from channel_spaces where id = 'sp-1'",
    )
    .bind(Uuid::new_v4())
    .bind(Uuid::new_v4())
    .bind(external_ref)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// A stream piece goes only to a stream the proxy saw start, and no method that names a message
/// reaches a core card: a guard block or a masked stop would have the core itself rewrite it.
#[tokio::test]
#[ignore]
async fn stream_pieces_need_a_started_stream_and_nothing_names_a_core_card() {
    let e = env().await;
    core_card(&e, "C1:9.9").await;
    for method in ["chat.appendStream", "chat.stopStream"] {
        let card = json!({ "channel": "C1", "ts": "9.9", "markdown_text": "the SECRET" });
        let v = api(&e, method, card).await;
        assert_eq!(error(&v), Some("mandate_not_allowed"), "{method}: {v}");
        let unknown = json!({ "channel": "C1", "ts": "7.7", "markdown_text": "hi" });
        let v = api(&e, method, unknown).await;
        assert_eq!(error(&v), Some("mandate_invalid"), "{method}: {v}");
    }
    for method in ["reactions.add", "reactions.remove"] {
        let v = api(
            &e,
            method,
            json!({ "channel": "C1", "timestamp": "9.9", "name": "x" }),
        )
        .await;
        assert_eq!(error(&v), Some("mandate_not_allowed"), "{method}: {v}");
    }
    assert!(e.slack.calls().is_empty(), "{:?}", e.slack.methods());
    // An edit is no stream: it can't be continued as one.
    api(
        &e,
        "chat.update",
        json!({ "channel": "C1", "ts": "5.5", "text": "a" }),
    )
    .await;
    let piece = json!({ "channel": "C1", "ts": "5.5", "markdown_text": "b" });
    assert_eq!(
        error(&api(&e, "chat.appendStream", piece).await),
        Some("mandate_invalid")
    );
    // A stream the proxy started still takes its pieces and its stop.
    e.slack.answer(
        "chat.startStream",
        json!({ "ok": true, "channel": "C1", "ts": "6.6" }),
    );
    let start = json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "a" });
    assert_eq!(api(&e, "chat.startStream", start).await["ts"], "6.6");
    let piece = json!({ "channel": "C1", "ts": "6.6", "markdown_text": "b" });
    assert_eq!(api(&e, "chat.appendStream", piece).await["ok"], true);
    let stop = json!({ "channel": "C1", "ts": "6.6" });
    assert_eq!(api(&e, "chat.stopStream", stop).await["ok"], true);
}

/// The stream state the proxy keeps is bounded: a ts is a Slack ts, a message's text has a cap,
/// and an installation holds at most `MAX_STREAMS` messages, the oldest making room.
#[tokio::test]
#[ignore]
async fn stream_state_is_bounded() {
    let e = env().await;
    for ts in ["1".repeat(33), "5.5; x".into(), "".into()] {
        let edit = json!({ "channel": "C1", "ts": ts, "text": "a" });
        assert_eq!(
            error(&api(&e, "chat.update", edit).await),
            Some("mandate_invalid"),
            "{ts}"
        );
    }
    let edit = json!({ "channel": "C1", "ts": 5.5, "text": "a" });
    assert_eq!(
        error(&api(&e, "chat.update", edit).await),
        Some("mandate_invalid")
    );
    assert!(e.slack.calls().is_empty());
    // A message's whole text is capped; the piece that would pass it is refused, not kept.
    e.slack.answer(
        "chat.startStream",
        json!({ "ok": true, "channel": "C1", "ts": "6.6" }),
    );
    let start = json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "a" });
    api(&e, "chat.startStream", start).await;
    let big = "b".repeat(MAX_STREAM_TEXT);
    let piece = json!({ "channel": "C1", "ts": "6.6", "markdown_text": big });
    assert_eq!(
        error(&api(&e, "chat.appendStream", piece).await),
        Some("mandate_too_long")
    );
    let piece = json!({ "channel": "C1", "ts": "6.6", "markdown_text": "c" });
    assert_eq!(api(&e, "chat.appendStream", piece).await["ok"], true);
    let edit = json!({ "channel": "C1", "ts": "5.5", "text": "d".repeat(MAX_STREAM_TEXT + 1) });
    assert_eq!(
        error(&api(&e, "chat.update", edit).await),
        Some("mandate_too_long")
    );
    let start = json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "e".repeat(MAX_STREAM_TEXT + 1) });
    assert_eq!(
        error(&api(&e, "chat.startStream", start).await),
        Some("mandate_too_long")
    );
    // `MAX_STREAMS` newer streams push 6.6 out; its later pieces are refused.
    for n in 0..MAX_STREAMS {
        let ts = format!("7.{n}");
        e.slack.answer(
            "chat.startStream",
            json!({ "ok": true, "channel": "C1", "ts": ts }),
        );
        let start = json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "a" });
        assert_eq!(api(&e, "chat.startStream", start).await["ts"], ts);
    }
    let old = json!({ "channel": "C1", "ts": "6.6", "markdown_text": "f" });
    assert_eq!(
        error(&api(&e, "chat.appendStream", old).await),
        Some("mandate_invalid")
    );
    let newest =
        json!({ "channel": "C1", "ts": format!("7.{}", MAX_STREAMS - 1), "markdown_text": "f" });
    assert_eq!(api(&e, "chat.appendStream", newest).await["ok"], true);
}
