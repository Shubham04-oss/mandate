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
    assert_eq!(post(&e, &a, t2).await.0, StatusCode::OK);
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
