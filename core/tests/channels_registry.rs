//! The conversation registry (docs/channels.md 6.3, 15): a report must match the thread or
//! conversation its token names. Live: need DATABASE_URL (a superuser), `--ignored`.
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
use mandate::assertion::{
    Assertion, BodyHash, PrincipalKind, Purpose, RENEW_GRACE, TTL_SECS, sign, verify,
};
use mandate::channels::registry::{Registry, private_routes};
use mandate::ids::{AgentId, MemberId, SpaceId, TenantId};
use mandate::store::Store;
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use tower::ServiceExt;
use uuid::Uuid;

const AGENT: &str = "ann-op";

struct Env {
    s: Store,
    t: TenantId,
    x: Uuid,
    y: Uuid,
    kicks: Arc<Mutex<Vec<Uuid>>>,
    router: axum::Router,
}

/// Two bound threads in `C1` (X at 1.1, Y at 2.2) of one installed workspace, Ann's agent on both.
async fn env_in(t: TenantId) -> Env {
    let s = app_store().await;
    add_member(&s, &t, "ann", "Ann", false).await;
    add_member(&s, &t, "bob", "Bob", false).await;
    let inst = install(&s, &t, &team(), None).await;
    let (x, y) = (Uuid::new_v4(), Uuid::new_v4());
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
    for (id, key) in [(x, "slack:C1:1.1"), (y, "slack:C1:2.2")] {
        sqlx::query(
            "insert into channel_threads (tenant_id, id, installation, space, thread_key, agent) \
             values ($1, $2, $3, 'sp-1', $4, $5)",
        )
        .bind(t.as_str())
        .bind(id)
        .bind(inst)
        .bind(key)
        .bind(AGENT)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
    let kicks = Arc::new(Mutex::new(Vec::new()));
    let log = kicks.clone();
    let reg = Registry::new(
        s.clone(),
        signing(),
        Arc::new(move |_: &TenantId, id: Uuid| log.lock().unwrap().push(id)),
    );
    Env {
        router: private_routes(reg).layer(MockConnectInfo(eve_peer())),
        s,
        t,
        x,
        y,
        kicks,
    }
}

async fn env() -> Env {
    env_in(tenant()).await
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

fn forward(t: &TenantId, member: &str, thread: Uuid) -> Assertion {
    Assertion {
        tenant: t.clone(),
        principal: Some(PrincipalKind::Member),
        run: None,
        member: Some(MemberId::parse(member).unwrap()),
        agent: AgentId::parse(AGENT).unwrap(),
        space: Some(SpaceId::parse("sp-1").unwrap()),
        conversation: None,
        thread: Some(thread),
        body: Some(BodyHash::of(b"{}")),
        purpose: Some(Purpose::Forward),
        source: None,
        turn: None,
        expires_at: now() + TTL_SECS,
    }
}

fn report(event: &str, session: &str, token: &str) -> Value {
    json!({ "event": event, "session_id": session, "channel": "channel:slack",
            "continuation_token": token })
}

async fn post_from(e: &Env, peer: SocketAddr, token: &str, body: Value) -> (StatusCode, Value) {
    let req = Request::post("/private/v1/sessions/report")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let router = private_routes(Registry::new(
        e.s.clone(),
        signing(),
        Arc::new(|_: &TenantId, _| {}),
    ))
    .layer(MockConnectInfo(peer));
    let res = router.oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn post(e: &Env, a: &Assertion, body: Value) -> (StatusCode, Value) {
    let req = Request::post("/private/v1/sessions/report")
        .header("authorization", format!("Bearer {}", sign(a, &signing())))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = e.router.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn count(e: &Env, sql: &'static str) -> i64 {
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let n: i64 = sqlx::query_scalar(sql).fetch_one(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    n
}

#[tokio::test]
#[ignore]
async fn a_forward_token_registers_only_its_own_thread_agent_space_tenant_and_kind() {
    let e = env().await;
    let a = forward(&e.t, "ann", e.x);
    // Thread Y's continuation token under X's token.
    let (status, _) = post(&e, &a, report("session.started", "s1", "slack:C1:2.2")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let other_agent = Assertion {
        agent: AgentId::parse("bob-op").unwrap(),
        ..a.clone()
    };
    let other_space = Assertion {
        space: Some(SpaceId::parse("sp-2").unwrap()),
        ..a.clone()
    };
    for bad in [other_agent, other_space] {
        let (status, _) = post(&e, &bad, report("session.started", "s1", "slack:C1:1.1")).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }
    let mut web = report("session.started", "s1", "slack:C1:1.1");
    web["channel"] = json!("http");
    assert_eq!(post(&e, &a, web).await.0, StatusCode::FORBIDDEN);
    // Another tenant's token naming this tenant's thread sees no thread at all.
    let other = env().await;
    let theirs = forward(&other.t, "ann", e.x);
    let (status, _) = post(&e, &theirs, report("session.started", "s1", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(count(&e, "select count(*) from conversations").await, 0);
}

#[tokio::test]
#[ignore]
async fn the_first_report_starts_the_conversation_and_answers_the_speakers_turn_token() {
    let e = env().await;
    let a = forward(&e.t, "ann", e.x);
    let (status, v) = post(&e, &a, report("session.started", "s1", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let conv: Uuid = v["conversation"].as_str().unwrap().parse().unwrap();
    let turn = verify(
        v["assertion"].as_str().unwrap(),
        &signing().verifying_key(),
        now(),
    )
    .unwrap();
    assert_eq!(turn.purpose(), Purpose::Turn);
    assert_eq!(turn.conversation, Some(conv));
    assert_eq!(turn.speaker().unwrap().as_str(), "ann");
    assert_eq!(turn.space, a.space);
    assert_eq!(v["expires_at"], json!(turn.expires_at));
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let (channel, member, session, thread): (String, String, String, Uuid) = sqlx::query_as(
        "select channel, member, eve_session, thread from conversations where id = $1",
    )
    .bind(conv)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    let bound: Option<Uuid> =
        sqlx::query_scalar("select conversation from channel_threads where id = $1")
            .bind(e.x)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(
        (channel.as_str(), member.as_str(), session.as_str(), thread),
        ("slack", "ann", "s1", e.x)
    );
    assert_eq!(bound, Some(conv));
    let started: Vec<Value> = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "conversation.started.v1")
        .map(|(_, d)| d)
        .collect();
    assert_eq!(
        started,
        vec![json!({ "conversation": conv, "channel": "slack" })]
    );
    assert_eq!(e.kicks.lock().unwrap().as_slice(), &[conv]);

    // Turns: each member's first one is a join; the held turn token settles them.
    let mut t1 = report("turn.started", "s1", "slack:C1:1.1");
    t1["turn_id"] = json!("turn_1");
    assert_eq!(post(&e, &a, t1).await.0, StatusCode::OK);
    let mut t2 = report("turn.started", "s1", "slack:C1:1.1");
    t2["turn_id"] = json!("turn_2");
    assert_eq!(post(&e, &another(&a), t2).await.0, StatusCode::OK);
    let bob = forward(&e.t, "bob", e.x);
    let mut t3 = report("turn.started", "s1", "slack:C1:1.1");
    t3["turn_id"] = json!("turn_3");
    let (status, v) = post(&e, &bob, t3).await;
    assert_eq!(status, StatusCode::OK);
    let bobs = verify(
        v["assertion"].as_str().unwrap(),
        &signing().verifying_key(),
        now(),
    )
    .unwrap();
    assert_eq!(bobs.speaker().unwrap().as_str(), "bob");
    let joined: Vec<String> = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "conversation.joined.v1")
        .map(|(_, d)| d["member"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(joined, vec!["ann", "bob"]);
    let mut settled = json!({ "event": "turn.settled", "session_id": "s1", "channel": "channel:slack",
                              "continuation_token": "slack:C1:1.1", "turn_id": "turn_1" });
    let (status, v) = post(&e, &turn, settled.take()).await;
    assert_eq!((status, v), (StatusCode::OK, json!({})));
    assert_eq!(
        count(
            &e,
            "select count(*) from conversation_turns where settled_at is not null"
        )
        .await,
        1
    );
}

#[tokio::test]
#[ignore]
async fn a_session_bound_to_one_conversation_cannot_bind_another() {
    let e = env().await;
    let x = forward(&e.t, "ann", e.x);
    assert_eq!(
        post(&e, &x, report("session.started", "s1", "slack:C1:1.1"))
            .await
            .0,
        StatusCode::OK
    );
    let y = forward(&e.t, "ann", e.y);
    let (status, _) = post(&e, &y, report("session.started", "s1", "slack:C1:2.2")).await;
    assert_eq!(status, StatusCode::CONFLICT);
    // Nor does a live thread take a second session that does not replace its first.
    let (status, _) = post(&e, &x, report("session.started", "s2", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(count(&e, "select count(*) from conversations").await, 1);
}

#[tokio::test]
#[ignore]
async fn a_replacement_session_keeps_the_conversation_from_its_cursor_zero() {
    let e = env().await;
    let x = forward(&e.t, "ann", e.x);
    let (_, v) = post(&e, &x, report("session.started", "s1", "slack:C1:1.1")).await;
    let conv: Uuid = v["conversation"].as_str().unwrap().parse().unwrap();
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query("update conversations set eve_cursor = 9 where id = $1")
        .bind(conv)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let mut r = report("session.started", "s2", "slack:C1:1.1");
    r["predecessor"] = json!("s1");
    let (status, v) = post(&e, &x, r).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v["conversation"], json!(conv));
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let (session, cursor): (String, i64) =
        sqlx::query_as("select eve_session, eve_cursor from conversations where id = $1")
            .bind(conv)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    assert_eq!((session.as_str(), cursor), ("s2", 0));
    let replaced = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "conversation.session_replaced.v1")
        .count();
    assert_eq!(replaced, 1);
}

#[tokio::test]
#[ignore]
async fn a_finished_threads_new_session_is_a_new_conversation_continuing_the_old() {
    let e = env().await;
    let x = forward(&e.t, "ann", e.x);
    let (_, v) = post(&e, &x, report("session.started", "s1", "slack:C1:1.1")).await;
    let old: Uuid = v["conversation"].as_str().unwrap().parse().unwrap();
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query("update conversations set finished_at = now() where id = $1")
        .bind(old)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let (status, v) = post(&e, &x, report("session.started", "s2", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::OK);
    let new: Uuid = v["conversation"].as_str().unwrap().parse().unwrap();
    assert_ne!(new, old);
    let started = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, d)| k == "conversation.started.v1" && d["handoff_from"] == json!(old))
        .count();
    assert_eq!(started, 1);
}

#[tokio::test]
#[ignore]
async fn a_wrong_purpose_a_token_past_its_grace_a_loopback_peer_and_bad_input_are_refused() {
    let e = env().await;
    let body = report("session.started", "s1", "slack:C1:1.1");
    let answer = Assertion {
        thread: None,
        body: None,
        purpose: Some(Purpose::Answer),
        ..forward(&e.t, "ann", e.x)
    };
    assert_eq!(
        post(&e, &answer, body.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    // The relay's read token (ORY-290) registers nothing, live or not, for any event.
    let relay = Assertion {
        purpose: Some(Purpose::Relay),
        ..answer.clone()
    };
    for event in [body.clone(), report("session.ended", "s1", "slack:C1:1.1")] {
        assert_eq!(
            post(&e, &relay, event.clone()).await.0,
            StatusCode::UNAUTHORIZED,
            "{event}"
        );
    }
    let stale = Assertion {
        expires_at: now() - RENEW_GRACE - 1,
        ..forward(&e.t, "ann", e.x)
    };
    assert_eq!(
        post(&e, &stale, body.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    let token = sign(&forward(&e.t, "ann", e.x), &signing());
    let loopback: SocketAddr = "127.0.0.1:9".parse().unwrap();
    assert_eq!(
        post_from(&e, loopback, &token, body.clone()).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        post_from(&e, eve_peer(), "garbage", body.clone()).await.0,
        StatusCode::UNAUTHORIZED
    );
    for bad in [
        json!({ "event": "session.started", "session_id": "bad id!", "channel": "channel:slack" }),
        json!({ "event": "turn.started", "session_id": "s1", "channel": "channel:slack" }),
        json!({ "event": "session.started", "session_id": "s1", "extra": 1 }),
        json!({ "event": "session.paused", "session_id": "s1" }),
    ] {
        assert_eq!(
            post_from(&e, eve_peer(), &token, bad.clone()).await.0,
            StatusCode::UNPROCESSABLE_ENTITY,
            "{bad}"
        );
    }
    // A token up to two hours past expiry still registers (a queued turn).
    let late = Assertion {
        expires_at: now() - 3600,
        ..forward(&e.t, "ann", e.x)
    };
    assert_eq!(post(&e, &late, body).await.0, StatusCode::OK);
}

/// The same message's forward token, re-signed over another body: a distinct token.
fn another(a: &Assertion) -> Assertion {
    Assertion {
        body: Some(BodyHash::of(Uuid::new_v4().as_bytes())),
        ..a.clone()
    }
}

#[tokio::test]
#[ignore]
async fn a_queued_forward_token_starts_one_turn_within_its_grace_and_none_past_it() {
    let e = env().await;
    started(&e).await;
    let stale = Assertion {
        expires_at: now() - RENEW_GRACE - 1,
        ..forward(&e.t, "bob", e.x)
    };
    for body in [
        turn_report("turn.started", "s1", "turn_1"),
        report("session.started", "s1", "slack:C1:1.1"),
    ] {
        assert_eq!(
            post(&e, &stale, body.clone()).await.0,
            StatusCode::UNAUTHORIZED,
            "{body}"
        );
    }
    assert_eq!(
        count(&e, "select count(*) from conversation_turns").await,
        0
    );
    // An hour past expiry, inside the grace: a session start spends nothing, the turn starts once.
    let queued = Assertion {
        expires_at: now() - 3600,
        ..forward(&e.t, "bob", e.x)
    };
    let (status, _) = post(&e, &queued, report("session.started", "s1", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        count(&e, "select count(*) from forward_token_uses").await,
        0
    );
    let (status, v) = post(&e, &queued, turn_report("turn.started", "s1", "turn_1")).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let (status, _) = post(&e, &queued, turn_report("turn.started", "s1", "turn_2")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Another spend's cleanup keeps the row while its token is still inside the grace.
    let (status, _) = post(
        &e,
        &another(&queued),
        turn_report("turn.started", "s1", "turn_3"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        count(&e, "select count(*) from forward_token_uses").await,
        2
    );
    let (status, _) = post(&e, &queued, turn_report("turn.started", "s1", "turn_4")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        count(
            &e,
            "select count(*) from conversation_turns where member = 'bob'"
        )
        .await,
        2
    );
}

/// A compromised eve replaying Ana's older forward token as a new turn would make her the
/// thread's newest speaker after Bob (ORY-104): each forward token starts one turn.
#[tokio::test]
#[ignore]
async fn a_forward_token_starts_one_turn_only() {
    let e = env().await;
    // session.started with Ann's forward token F, then her turn with the same F.
    let (_, from_session) = started(&e).await;
    let ann = forward(&e.t, "ann", e.x);
    // A fresh token starts its turn, and eve retrying that same turn is answered again.
    let mut held = Vec::new();
    for _ in 0..2 {
        let (status, v) = post(&e, &ann, turn_report("turn.started", "s1", "turn_1")).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        held.push(
            verify(
                v["assertion"].as_str().unwrap(),
                &signing().verifying_key(),
                now(),
            )
            .unwrap(),
        );
    }
    let bob = forward(&e.t, "bob", e.x);
    let (status, _) = post(&e, &bob, turn_report("turn.started", "s1", "turn_2")).await;
    assert_eq!(status, StatusCode::OK);
    // After Bob, neither F again nor any turn token Ann was answered starts another turn of hers.
    let (status, v) = post(&e, &ann, turn_report("turn.started", "s1", "turn_3")).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    held.push(from_session);
    for turn in &held {
        let (status, v) = post(&e, turn, turn_report("turn.started", "s1", "turn_3")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
        let (status, v) = post(&e, turn, report("session.started", "s1", "slack:C1:1.1")).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
    }
    assert_eq!(
        count(
            &e,
            "select count(*) from conversation_turns where member = 'ann'"
        )
        .await,
        1
    );
    // Rows past their token's grace are cleared as the registry goes.
    sqlx::query(
        "update forward_token_uses set expires_at = now() - interval '3 hours' where tenant_id = $1",
    )
    .bind(e.t.as_str())
    .execute(&common::admin_pool().await)
    .await
    .unwrap();
    let (status, _) = post(
        &e,
        &another(&ann),
        turn_report("turn.started", "s1", "turn_4"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        count(&e, "select count(*) from forward_token_uses").await,
        1
    );
}

#[tokio::test]
#[ignore]
async fn a_turn_token_reports_only_its_own_conversations_session() {
    let e = env().await;
    let conv = Uuid::new_v4();
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state) \
         values ($1, $2, 'ann', $3, 'w1', 'hi', 'working')",
    )
    .bind(e.t.as_str())
    .bind(conv)
    .bind(AGENT)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let turn = Assertion {
        principal: None,
        run: None,
        space: None,
        thread: None,
        body: None,
        purpose: Some(Purpose::Turn),
        conversation: Some(conv),
        ..forward(&e.t, "ann", e.x)
    };
    let web = |session: &str| json!({ "event": "session.started", "session_id": session, "channel": "http" });
    assert_eq!(post(&e, &turn, web("w2")).await.0, StatusCode::CONFLICT);
    let (status, v) = post(&e, &turn, web("w1")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v["conversation"], json!(conv));
    let other = Assertion {
        agent: AgentId::parse("bob-op").unwrap(),
        ..turn.clone()
    };
    assert_eq!(post(&e, &other, web("w1")).await.0, StatusCode::FORBIDDEN);
    // A web token from before conversations were named is found by its session.
    let unnamed = Assertion {
        conversation: None,
        ..turn.clone()
    };
    let (status, v) = post(&e, &unnamed, web("w1")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(v["conversation"], json!(conv));
    assert_eq!(post(&e, &unnamed, web("w9")).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
#[ignore]
async fn a_conversation_and_its_event_commit_together_or_not_at_all() {
    install_poison().await;
    let e = env_in(poisoned_tenant()).await;
    let a = forward(&e.t, "ann", e.x);
    let (status, _) = post(&e, &a, report("session.started", "s1", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(count(&e, "select count(*) from conversations").await, 0);
    assert_eq!(
        count(
            &e,
            "select count(*) from channel_threads where conversation is not null"
        )
        .await,
        0
    );
    assert!(e.kicks.lock().unwrap().is_empty());
}

/// Starts a conversation on thread X (session `s1`) and answers a turn token for it.
async fn started(e: &Env) -> (Uuid, Assertion) {
    let a = forward(&e.t, "ann", e.x);
    let (status, v) = post(e, &a, report("session.started", "s1", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let conv: Uuid = v["conversation"].as_str().unwrap().parse().unwrap();
    let turn = verify(
        v["assertion"].as_str().unwrap(),
        &signing().verifying_key(),
        now(),
    )
    .unwrap();
    (conv, turn)
}

fn turn_report(event: &str, session: &str, turn_id: &str) -> Value {
    json!({ "event": event, "session_id": session, "channel": "channel:slack",
            "continuation_token": "slack:C1:1.1", "turn_id": turn_id })
}

#[tokio::test]
#[ignore]
async fn an_expired_turn_token_cannot_start_a_turn_or_mint_another_token() {
    let e = env().await;
    let (_, turn) = started(&e).await;
    let expired = Assertion {
        expires_at: now() - 60,
        ..turn.clone()
    };
    for body in [
        turn_report("turn.started", "s1", "turn_9"),
        report("session.started", "s1", "slack:C1:1.1"),
    ] {
        assert_eq!(
            post(&e, &expired, body.clone()).await.0,
            StatusCode::UNAUTHORIZED,
            "{body}"
        );
    }
    assert_eq!(
        count(&e, "select count(*) from conversation_turns").await,
        0
    );
    // Within its grace it still settles a turn (started, on a thread, by a forward token).
    let ann = forward(&e.t, "ann", e.x);
    let (status, v) = post(&e, &ann, turn_report("turn.started", "s1", "turn_1")).await;
    assert_eq!(status, StatusCode::OK);
    assert!(v["assertion"].is_string());
    assert_eq!(
        post(&e, &expired, turn_report("turn.settled", "s1", "turn_1"))
            .await
            .0,
        StatusCode::OK
    );
}

#[tokio::test]
#[ignore]
async fn a_turn_token_gets_the_conversations_own_space_never_its_own() {
    let e = env().await;
    let (_, turn) = started(&e).await;
    let elsewhere = Assertion {
        space: Some(SpaceId::parse("sp-2").unwrap()),
        ..turn.clone()
    };
    // On a thread a turn token starts nothing at all (ORY-104), whatever space it names.
    let (status, _) = post(&e, &elsewhere, turn_report("turn.started", "s1", "turn_1")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // A web conversation has no space, whatever the token says.
    let conv = Uuid::new_v4();
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state) \
         values ($1, $2, 'ann', $3, 'w1', 'hi', 'working')",
    )
    .bind(e.t.as_str())
    .bind(conv)
    .bind(AGENT)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let web = Assertion {
        conversation: Some(conv),
        ..elsewhere
    };
    let (status, v) = post(
        &e,
        &web,
        json!({ "event": "session.started", "session_id": "w1", "channel": "http" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let minted = verify(
        v["assertion"].as_str().unwrap(),
        &signing().verifying_key(),
        now(),
    )
    .unwrap();
    assert_eq!(minted.space, None);
}

/// A failed session tells the person the agent stopped, instead of leaving the chat quiet.
#[tokio::test]
#[ignore]
async fn a_failed_session_says_the_agent_could_not_finish() {
    let e = env().await;
    let (conv, turn) = started(&e).await;
    let ended = json!({ "event": "session.ended", "session_id": "s1", "channel": "channel:slack",
                        "continuation_token": "slack:C1:1.1", "outcome": "failed",
                        "error_code": "MODEL_CALL_FAILED" });
    assert_eq!(post(&e, &turn, ended).await.0, StatusCode::OK);
    let kinds: Vec<String> = {
        let mut tx = e.s.begin(&e.t).await.unwrap();
        let rows = sqlx::query_scalar(
            "select kind from conversation_events where conversation = $1 order by seq",
        )
        .bind(conv)
        .fetch_all(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        rows
    };
    assert_eq!(kinds[kinds.len() - 2..], ["error", "done"]);
}

/// Live test 5 Dec: eve can end the session before the relay read the turn's answer. A chat still
/// in a turn keeps its state, so the relay reading it goes on to the end; a failed one has said so.
#[tokio::test]
#[ignore]
async fn an_end_mid_turn_leaves_the_turn_to_the_relay() {
    for (outcome, before, state) in [
        ("completed", "working", "working"),
        ("failed", "working", "idle"),
        // The relay never loops on a chat waiting for an approval: it idles as before.
        ("completed", "waiting", "idle"),
    ] {
        let e = env().await;
        let (conv, turn) = started(&e).await;
        e.kicks.lock().unwrap().clear();
        let mut tx = e.s.begin(&e.t).await.unwrap();
        sqlx::query("update conversations set state = $2 where id = $1")
            .bind(conv)
            .bind(before)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let ended = json!({ "event": "session.ended", "session_id": "s1", "channel": "channel:slack",
                            "continuation_token": "slack:C1:1.1", "outcome": outcome });
        assert_eq!(post(&e, &turn, ended).await.0, StatusCode::OK);
        let mut tx = e.s.begin(&e.t).await.unwrap();
        let row: (bool, String) = sqlx::query_as(
            "select finished_at is not null, state from conversations where id = $1",
        )
        .bind(conv)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert_eq!((row.0, row.1.as_str()), (true, state), "{outcome} {before}");
        // Only the chat left mid-turn is read on (with a stream-only `relay` token, ORY-290).
        assert_eq!(
            e.kicks.lock().unwrap().len(),
            usize::from(state == "working"),
            "{outcome}"
        );
    }
}

#[tokio::test]
#[ignore]
async fn a_long_expired_token_still_ends_its_own_session_and_nothing_else() {
    let e = env().await;
    let (conv, turn) = started(&e).await;
    // eve's idle end comes long after the last turn idled the chat.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query("update conversations set state = 'idle' where id = $1")
        .bind(conv)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    e.kicks.lock().unwrap().clear();
    // eve's idle end, a month after the session's last turn token.
    let month_old = Assertion {
        expires_at: now() - 30 * 24 * 3600,
        ..turn.clone()
    };
    let ended = |session: &str| {
        json!({ "event": "session.ended", "session_id": session, "channel": "channel:slack",
                "continuation_token": "slack:C1:1.1" })
    };
    assert_eq!(
        post(&e, &month_old, ended("s9")).await.0,
        StatusCode::CONFLICT,
        "another session"
    );
    let mut replace = ended("s9");
    replace["predecessor"] = json!("s1");
    assert_eq!(
        post(&e, &month_old, replace).await.0,
        StatusCode::CONFLICT,
        "an end never rebinds the conversation"
    );
    let (status, v) = post(&e, &month_old, ended("s1")).await;
    assert_eq!((status, v), (StatusCode::OK, json!({})));
    // The end finishes the conversation in the report's transaction and never kicks the relay,
    // so an old token cannot have the core send eve a fresh one (ORY-290). A repeat changes nothing.
    assert_eq!(post(&e, &month_old, ended("s1")).await.0, StatusCode::OK);
    assert!(e.kicks.lock().unwrap().is_empty());
    let (finished, state): (bool, String) = {
        let mut tx = e.s.begin(&e.t).await.unwrap();
        let row = sqlx::query_as(
            "select finished_at is not null, state from conversations where id = $1",
        )
        .bind(conv)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        row
    };
    assert_eq!((finished, state.as_str()), (true, "idle"));
    let finished_events: Vec<_> = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(kind, _)| kind == "conversation.finished.v1")
        .collect();
    assert_eq!(
        finished_events,
        vec![(
            "conversation.finished.v1".to_owned(),
            json!({ "conversation": conv })
        )]
    );
    for body in [
        turn_report("turn.started", "s1", "turn_1"),
        turn_report("turn.settled", "s1", "turn_1"),
        report("session.started", "s1", "slack:C1:1.1"),
    ] {
        assert_eq!(
            post(&e, &month_old, body.clone()).await.0,
            StatusCode::UNAUTHORIZED,
            "{body}"
        );
    }
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let session: String = sqlx::query_scalar("select eve_session from conversations where id = $1")
        .bind(conv)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(session, "s1");
}

#[tokio::test]
#[ignore]
async fn a_thread_whose_old_session_went_idle_past_eves_end_starts_a_new_conversation() {
    let e = env().await;
    let (old, _) = started(&e).await;
    let x = forward(&e.t, "ann", e.x);
    // Still recent: a second session is another conversation's, not a restart.
    let (status, _) = post(&e, &x, report("session.started", "s2", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::CONFLICT);
    // eve's session.ended never arrived; the conversation has been quiet past eve's idle end.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query("update conversations set updated_at = now() - interval '31 days' where id = $1")
        .bind(old)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let (status, v) = post(&e, &x, report("session.started", "s2", "slack:C1:1.1")).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    let new: Uuid = v["conversation"].as_str().unwrap().parse().unwrap();
    assert_ne!(new, old);
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let finished: bool =
        sqlx::query_scalar("select finished_at is not null from conversations where id = $1")
            .bind(old)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    let bound: Option<Uuid> =
        sqlx::query_scalar("select conversation from channel_threads where id = $1")
            .bind(e.x)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    tx.commit().await.unwrap();
    assert!(finished);
    assert_eq!(bound, Some(new));
    let events = outbox(&e.s, &e.t).await;
    assert!(events.contains(&(
        "conversation.finished.v1".into(),
        json!({ "conversation": old })
    )));
    assert!(events.contains(&(
        "conversation.started.v1".into(),
        json!({ "conversation": new, "channel": "slack", "handoff_from": old })
    )));
}

#[tokio::test]
#[ignore]
async fn a_paused_or_removed_bot_starts_no_turn_but_its_turn_still_settles() {
    let e = env().await;
    let (_, turn) = started(&e).await;
    let ann = forward(&e.t, "ann", e.x);
    let (status, v) = post(&e, &ann, turn_report("turn.started", "s1", "turn_1")).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    // The thread's agent is a team bot, paused (ORY-193) while forward tokens were queued.
    let pool = common::admin_pool().await;
    for sql in [
        "insert into teams (tenant_id, id) values ($1, 'eng')",
        "insert into agents (tenant_id, id, kind, owner_team, disabled, disabled_reason) \
         values ($1, 'ann-op', 'team', 'eng', true, 'paused')",
    ] {
        sqlx::query(sql)
            .bind(e.t.as_str())
            .execute(&pool)
            .await
            .unwrap();
    }
    for body in [
        turn_report("turn.started", "s1", "turn_2"),
        report("session.started", "s2", "slack:C1:1.1"),
    ] {
        let (status, v) = post(&e, &another(&ann), body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body} {v}");
    }
    // The turn under way still settles.
    let (status, v) = post(&e, &turn, turn_report("turn.settled", "s1", "turn_1")).await;
    assert_eq!(status, StatusCode::OK, "{v}");
    assert_eq!(
        count(&e, "select count(*) from conversation_turns").await,
        1
    );
}
