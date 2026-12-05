//! Channel-neutral approvals (docs/channels.md, section 8): decision tokens and clicks, the
//! `approval-notify` and `card-update` subscribers over fake `Deliver`s, and the expiry sweep.
//! Live: need DATABASE_URL (a superuser), run with `--ignored`.
mod api_support;
mod common;
use api_support::*;
use async_trait::async_trait;
use common::app_store;
use mandate::api::approvals::{self, Decision};
use mandate::channels::decision::{DecisionKey, DecisionToken, Decisions};
use mandate::channels::notify::{ApprovalNotify, CardUpdate, Cards};
use mandate::channels::{
    ActionReply, Card, CardState, ChannelError, ChannelKind, CoreActions, Deliver, Destination,
    Installation, MessageRef,
};
use mandate::events::consume::Outcome;
use mandate::events::sign::{Keyring, Signer};
use mandate::events::{Envelope, EventType, Handler, Source, consumer};
use mandate::guard::{Guard, GuardError, Verdict};
use mandate::ids::{AgentId, TenantId, ToolId};
use mandate::store::{self, Store};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

const KEY: [u8; 32] = [5; 32];

fn key() -> DecisionKey {
    DecisionKey::from_bytes(KEY)
}

/// Records every card; answers `fail` with a provider outage that many times first.
struct FakeDeliver {
    kind: ChannelKind,
    posts: Mutex<Vec<(String, Card)>>,
    updates: Mutex<Vec<(String, Card)>>,
    fail: Mutex<u32>,
    /// Ann approves this approval while the provider takes the next card.
    approve_on_post: Mutex<Option<(Store, TenantId, Uuid)>>,
}

impl FakeDeliver {
    fn new(kind: ChannelKind) -> Arc<FakeDeliver> {
        Arc::new(FakeDeliver {
            kind,
            posts: Mutex::new(vec![]),
            updates: Mutex::new(vec![]),
            fail: Mutex::new(0),
            approve_on_post: Mutex::new(None),
        })
    }

    fn posts(&self) -> Vec<(String, Card)> {
        self.posts.lock().unwrap().clone()
    }

    fn updates(&self) -> Vec<(String, Card)> {
        self.updates.lock().unwrap().clone()
    }
}

#[async_trait]
impl Deliver for FakeDeliver {
    fn kind(&self) -> ChannelKind {
        self.kind
    }
    async fn post(
        &self,
        _: &Installation,
        to: &Destination,
        card: &Card,
    ) -> Result<MessageRef, ChannelError> {
        {
            let mut f = self.fail.lock().unwrap();
            if *f > 0 {
                *f -= 1;
                return Err(ChannelError::Provider(503));
            }
        }
        let approve = self.approve_on_post.lock().unwrap().take();
        if let Some((s, t, id)) = approve {
            let mut tx = s.begin(&t).await.unwrap();
            assert!(common::approve(&mut tx, id, &member("ann")).await.unwrap());
            tx.commit().await.unwrap();
        }
        let to = match to {
            Destination::Thread { thread, .. } => format!("thread:{}", thread.as_str()),
            Destination::Direct { to } => format!("direct:{}", to.id.as_str()),
        };
        let mut posts = self.posts.lock().unwrap();
        posts.push((to, card.clone()));
        Ok(MessageRef::parse(&format!("C1:{}", posts.len())).unwrap())
    }
    async fn update(
        &self,
        _: &Installation,
        msg: &MessageRef,
        card: &Card,
    ) -> Result<(), ChannelError> {
        self.updates
            .lock()
            .unwrap()
            .push((msg.as_str().to_owned(), card.clone()));
        Ok(())
    }
}

/// Blocks any text containing "BLOCK"; masks `ann@example.com` as `{EMAIL}`.
struct FakeGuard;

#[async_trait]
impl Guard for FakeGuard {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        Ok(if text.contains("BLOCK") {
            Verdict::Block
        } else if text.contains("ann@example.com") {
            Verdict::Mask(text.replace("ann@example.com", "{EMAIL}"))
        } else {
            Verdict::Pass
        })
    }
}

/// Ann owns `ann-bot`; Bob is a stranger to it; Ann, Cy and Dee are on team `eng` with
/// `eng-bot`. Slack and WhatsApp are installed; Ann linked both, Cy only Slack, Dee nothing.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    for (m, n) in [
        ("ann", "Ann Lee"),
        ("bob", "Bob Ray"),
        ("cy", "Cy Ng"),
        ("dee", "Dee Ko"),
    ] {
        add_member(s, &t, m, n, false).await;
    }
    personal_agent(s, &t, "ann-bot", "ann").await;
    team_agent(s, &t, "eng-bot", "eng", &["ann", "cy", "dee"]).await;
    for (kind, ext) in [("slack", Some("T1")), ("whatsapp", None)] {
        sqlx::query(
            "insert into channel_installations (tenant_id, id, kind, external_id, installed_by) \
             values ($1, $2, $3, $4, 'ann')",
        )
        .bind(t.as_str())
        .bind(Uuid::new_v4())
        .bind(kind)
        .bind(ext)
        .execute(&common::admin_pool().await)
        .await
        .unwrap();
    }
    for (m, kind, ext) in [
        ("ann", "slack", "T1:UANN"),
        ("ann", "whatsapp", "+15550001"),
        ("cy", "slack", "T1:UCY"),
    ] {
        link(&t, m, kind, ext).await;
    }
    t
}

async fn link(t: &TenantId, m: &str, kind: &str, ext: &str) {
    sqlx::query(
        "insert into channel_identities (tenant_id, member, kind, external_id, linked_via) \
         values ($1, $2, $3, $4, 'oauth')",
    )
    .bind(t.as_str())
    .bind(m)
    .bind(kind)
    .bind(ext)
    .execute(&common::admin_pool().await)
    .await
    .unwrap();
}

/// A Slack conversation started by `starter` in a `direct` or `shared` space, on `agent`.
async fn slack_thread(t: &TenantId, starter: &str, agent: &str, space_kind: &str) -> Uuid {
    let pool = common::admin_pool().await;
    let inst: Uuid = sqlx::query_scalar(
        "select id from channel_installations where tenant_id = $1 and kind = 'slack'",
    )
    .bind(t.as_str())
    .fetch_one(&pool)
    .await
    .unwrap();
    let (conv, thread) = (Uuid::new_v4(), Uuid::new_v4());
    let space = format!("sp-{}", Uuid::new_v4().simple());
    sqlx::query(
        "insert into channel_spaces (tenant_id, id, installation, external_id, kind) values ($1, $2, $3, $4, $5)",
    )
    .bind(t.as_str())
    .bind(&space)
    .bind(inst)
    .bind(format!("C{}", &space[3..10]))
    .bind(space_kind)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "insert into channel_threads (tenant_id, id, installation, space, thread_key, agent, conversation) \
         values ($1, $2, $3, $4, 'slack:C1:1700000000.000100', $5, $6)",
    )
    .bind(t.as_str())
    .bind(thread)
    .bind(inst)
    .bind(&space)
    .bind(agent)
    .bind(conv)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, channel, thread, space) \
         values ($1, $2, $3, $4, 'sess', 't', 'waiting', 'slack', $5, $6)",
    )
    .bind(t.as_str())
    .bind(conv)
    .bind(starter)
    .bind(agent)
    .bind(thread)
    .bind(&space)
    .execute(&pool)
    .await
    .unwrap();
    conv
}

/// A pending approval for `agent` asked by `by`, in `conversation`.
async fn ask_in(
    s: &Store,
    t: &TenantId,
    agent: &str,
    by: &str,
    args: Value,
    conversation: Option<Uuid>,
) -> Uuid {
    let (agent, by, tool) = (
        AgentId::parse(agent).unwrap(),
        member(by),
        ToolId::parse("web.submit_form").unwrap(),
    );
    let call = store::ApprovalCall {
        agent: &agent,
        member: &by,
        tool: &tool,
        args: &args,
        conversation,
    };
    let mut tx = s.begin(t).await.unwrap();
    let id = store::request_approval(&mut tx, &call, OffsetDateTime::now_utc())
        .await
        .unwrap()
        .unwrap();
    tx.commit().await.unwrap();
    id
}

struct Rig {
    slack: Arc<FakeDeliver>,
    whatsapp: Arc<FakeDeliver>,
    cards: Arc<Cards>,
}

fn rig(s: &Store) -> Rig {
    let slack = FakeDeliver::new(ChannelKind::Slack);
    let whatsapp = FakeDeliver::new(ChannelKind::Whatsapp);
    let cards = Cards::new(
        s.clone(),
        vec![slack.clone(), whatsapp.clone()],
        Arc::new(FakeGuard),
        key(),
        "https://app.example.com/",
    );
    Rig {
        slack,
        whatsapp,
        cards,
    }
}

/// Delivers every outbox event of `ty` to `consumer`, signed as the core, through the consumer kit.
async fn deliver(s: &Store, t: &TenantId, ty: &str, c: &mandate::events::Consumer) -> Vec<Outcome> {
    let signer = Signer::new(
        Source::core(),
        ed25519_dalek::SigningKey::from_bytes(&[7; 32]),
    );
    let mut keys = Keyring::default();
    keys.add(signer.source().clone(), signer.verifying_key());
    let mut tx = s.begin(t).await.unwrap();
    let rows: Vec<(Uuid, Value, OffsetDateTime)> =
        sqlx::query_as("select id, data, created_at from outbox where type = $1 order by seq")
            .bind(ty)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    drop(tx);
    let mut out = vec![];
    for (id, data, at) in rows {
        let env = Envelope {
            id,
            source: Source::core(),
            r#type: EventType::parse(ty).unwrap(),
            tenant: t.clone(),
            occurred_at: at,
            data,
            traceparent: None,
        };
        let raw = serde_json::to_vec(&signer.sign(env).unwrap()).unwrap();
        out.push(c.process(s, &keys, &raw, OffsetDateTime::now_utc()).await);
    }
    out
}

fn types(outbox: &[(String, Value)], ty: &str) -> Vec<Value> {
    outbox
        .iter()
        .filter(|(k, _)| k == ty)
        .map(|(_, d)| d.clone())
        .collect()
}

// ---- decisions ----

fn button(t: &TenantId, approval: Uuid, decision: Decision, to: Option<&str>) -> String {
    let expires_at = (OffsetDateTime::now_utc() + Duration::hours(1)).unix_timestamp();
    key()
        .sign(
            t,
            &DecisionToken {
                approval,
                decision,
                recipient: to.map(member),
                expires_at,
            },
        )
        .unwrap()
}

#[tokio::test]
#[ignore]
async fn a_click_decides_once_and_the_first_valid_decision_wins() {
    let s = app_store().await;
    let t = org(&s).await;
    let d = Decisions::new(s.clone(), key());
    let id = ask_in(&s, &t, "eng-bot", "ann", json!({ "n": 1 }), None).await;
    // Cy approves from Slack; Ann (the requester) can't decide her own team request.
    let cy = button(&t, id, Decision::Approved, Some("cy"));
    let first = d.handle(&t, &member("cy"), &cy, ChannelKind::Slack).await;
    assert_eq!(first, ActionReply::Decided(Decision::Approved));
    // Cy's deny button, or any other card, now reads "already decided".
    let deny = button(&t, id, Decision::Denied, Some("cy"));
    let second = d.handle(&t, &member("cy"), &deny, ChannelKind::Slack).await;
    assert_eq!(second, ActionReply::AlreadyDecided);
    let mut tx = s.begin(&t).await.unwrap();
    let a = approvals::load(&mut tx, id, OffsetDateTime::now_utc())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(a.decision, Some(Decision::Approved));
    assert_eq!(a.decided_by, Some(member("cy")));
    assert_eq!(a.decided_via, Some(ChannelKind::Slack));
    drop(tx);
    // One decided event, with where it came from.
    let decided = types(&outbox(&s, &t).await, "approval.decided.v1");
    assert_eq!(
        decided,
        vec![json!({ "approval": id, "decision": "approved", "by": "cy", "via": "slack" })]
    );
    // The inbox shows where it was decided.
    let (_, body) = call(
        &app(s.clone()),
        "GET",
        "/v1/approvals?state=decided",
        Some((&t, "cy")),
        None,
    )
    .await;
    assert_eq!(body["items"][0]["decided_via"], "slack", "{body}");
}

#[tokio::test]
#[ignore]
async fn concurrent_clicks_on_two_channels_decide_exactly_once() {
    let s = app_store().await;
    let t = org(&s).await;
    link(&t, "cy", "whatsapp", "+15550002").await;
    let id = ask_in(&s, &t, "eng-bot", "ann", json!({ "n": 2 }), None).await;
    let mut tasks = vec![];
    for (via, decision) in [
        (ChannelKind::Slack, Decision::Approved),
        (ChannelKind::Whatsapp, Decision::Denied),
        (ChannelKind::Slack, Decision::Denied),
        (ChannelKind::Whatsapp, Decision::Approved),
    ] {
        let (s, t) = (s.clone(), t.clone());
        let tok = button(&t, id, decision, Some("cy"));
        tasks.push(tokio::spawn(async move {
            Decisions::new(s, key())
                .handle(&t, &member("cy"), &tok, via)
                .await
        }));
    }
    let mut replies = vec![];
    for h in tasks {
        replies.push(h.await.unwrap());
    }
    let won = replies
        .iter()
        .filter(|r| matches!(r, ActionReply::Decided(_)))
        .count();
    assert_eq!(won, 1, "{replies:?}");
    assert!(
        replies
            .iter()
            .all(|r| matches!(r, ActionReply::Decided(_) | ActionReply::AlreadyDecided)),
        "{replies:?}"
    );
    assert_eq!(types(&outbox(&s, &t).await, "approval.decided.v1").len(), 1);
}

#[tokio::test]
#[ignore]
async fn forged_expired_foreign_and_typed_decisions_decide_nothing() {
    let s = app_store().await;
    let t = org(&s).await;
    let d = Decisions::new(s.clone(), key());
    let id = ask_in(&s, &t, "ann-bot", "bob", json!({ "n": 3 }), None).await;
    let other_key = DecisionKey::from_bytes([1; 32]);
    let token = |k: &DecisionKey, to: Option<&str>, expires_at: i64| {
        k.sign(
            &t,
            &DecisionToken {
                approval: id,
                decision: Decision::Approved,
                recipient: to.map(member),
                expires_at,
            },
        )
        .unwrap()
    };
    let later = (OffsetDateTime::now_utc() + Duration::hours(1)).unix_timestamp();
    let forged = token(&other_key, Some("ann"), later);
    let expired = token(&key(), Some("ann"), 1);
    let cys = token(&key(), Some("cy"), later);
    let other_tenant = key()
        .sign(
            &tenant(),
            &DecisionToken {
                approval: id,
                decision: Decision::Approved,
                recipient: Some(member("ann")),
                expires_at: later,
            },
        )
        .unwrap();
    for (tok, want) in [
        (forged.as_str(), ActionReply::Invalid),
        (other_tenant.as_str(), ActionReply::Invalid),
        (expired.as_str(), ActionReply::Expired),
        // Another decider's button is not Ann's to press.
        (cys.as_str(), ActionReply::NotAllowed),
        // A typed answer is never a token.
        ("yes", ActionReply::Invalid),
        ("approve", ActionReply::Invalid),
        ("1", ActionReply::Invalid),
    ] {
        assert_eq!(
            d.handle(&t, &member("ann"), tok, ChannelKind::Slack).await,
            want,
            "{tok}"
        );
    }
    // A thread card's token (no recipient) still needs a decider: Bob asked, and may not decide.
    let thread = token(&key(), None, later);
    assert_eq!(
        d.handle(&t, &member("bob"), &thread, ChannelKind::Slack)
            .await,
        ActionReply::NotAllowed
    );
    // Dee has no Slack account linked: an unlinked clicker decides nothing, even on her own team.
    let eng = ask_in(&s, &t, "eng-bot", "ann", json!({ "n": 4 }), None).await;
    let dee = key()
        .sign(
            &t,
            &DecisionToken {
                approval: eng,
                decision: Decision::Approved,
                recipient: Some(member("dee")),
                expires_at: later,
            },
        )
        .unwrap();
    assert_eq!(
        d.handle(&t, &member("dee"), &dee, ChannelKind::Slack).await,
        ActionReply::NotAllowed
    );
    // A click never claims to come from the web.
    let anns = token(&key(), Some("ann"), later);
    assert_eq!(
        d.handle(&t, &member("ann"), &anns, ChannelKind::Web).await,
        ActionReply::Invalid
    );
    // Nothing was decided.
    assert!(types(&outbox(&s, &t).await, "approval.decided.v1").is_empty());
    // The thread card's token works for Ann, the decider.
    assert_eq!(
        d.handle(&t, &member("ann"), &thread, ChannelKind::Slack)
            .await,
        ActionReply::Decided(Decision::Approved)
    );
}

// ---- approval-notify ----

#[tokio::test]
#[ignore]
async fn every_decider_gets_a_card_on_each_linked_channel_once() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    let id = ask_in(&s, &t, "eng-bot", "ann", json!({ "to": "x@y.z" }), None).await;
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    assert_eq!(
        deliver(&s, &t, "approval.requested.v1", &c).await,
        vec![Outcome::Handled]
    );
    // Deciders of a team request: Cy and Dee (not Ann, who asked). Only Cy linked a channel.
    let posts = r.slack.posts();
    assert_eq!(posts.len(), 1, "{posts:?}");
    let (to, card) = &posts[0];
    assert_eq!(to, "direct:T1:UCY");
    assert_eq!(card.state, CardState::Pending);
    assert_eq!(card.requester, "Ann Lee");
    assert_eq!(card.agent, "Team bot");
    assert_eq!(
        card.open_url.as_str(),
        format!("https://app.example.com/approvals/{id}")
    );
    let detail = card
        .detail
        .as_ref()
        .expect("a decider's own card shows the call");
    assert_eq!(detail.tool, "web.submit_form");
    assert!(detail.args_summary.contains("x@y.z"));
    assert!(!detail.masked);
    // Its buttons are Cy's: they verify for Cy, this approval, and its expiry.
    assert_eq!(card.buttons.len(), 2);
    let now = OffsetDateTime::now_utc().unix_timestamp();
    for b in &card.buttons {
        let tok = key().verify(&t, &b.token, now).unwrap();
        assert_eq!(
            (tok.approval, tok.decision, tok.recipient.clone()),
            (id, b.decision, Some(member("cy")))
        );
        assert_eq!(tok.expires_at, card.expires_at.unix_timestamp());
    }
    assert!(r.whatsapp.posts().is_empty());
    // Sent once: one notification.sent.v1, and a redelivery (even under another inbox) posts nothing.
    let sent = types(&outbox(&s, &t).await, "notification.sent.v1");
    let event: Uuid = {
        let mut tx = s.begin(&t).await.unwrap();
        sqlx::query_scalar("select id from outbox where type = 'approval.requested.v1'")
            .fetch_one(&mut *tx)
            .await
            .unwrap()
    };
    assert_eq!(
        sent,
        vec![json!({ "kind": "slack", "cause": event, "member": "cy", "approval": id })]
    );
    assert_eq!(
        deliver(&s, &t, "approval.requested.v1", &c).await,
        vec![Outcome::Skipped]
    );
    let again = consumer("approval-notify-replay", ApprovalNotify(r.cards.clone()));
    assert_eq!(
        deliver(&s, &t, "approval.requested.v1", &again).await,
        vec![Outcome::Handled]
    );
    assert_eq!(r.slack.posts().len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_card_is_not_posted_once_its_approval_is_decided() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    let id = ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    // Ann approves while Slack takes her first card; her WhatsApp card is planned but not yet sent.
    *r.slack.approve_on_post.lock().unwrap() = Some((s.clone(), t.clone(), id));
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    assert_eq!(
        deliver(&s, &t, "approval.requested.v1", &c).await,
        vec![Outcome::Handled]
    );
    assert_eq!(r.slack.posts().len(), 1);
    // A "pending" card posted now would never be updated: it is skipped and nothing is claimed.
    assert!(r.whatsapp.posts().is_empty());
    let mut tx = s.begin(&t).await.unwrap();
    let claimed: i64 =
        sqlx::query_scalar("select count(*) from channel_messages where approval = $1")
            .bind(id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(claimed, 1);
}

#[tokio::test]
#[ignore]
async fn card_recipients_are_exactly_the_deciders() {
    let s = app_store().await;
    let t = org(&s).await;
    link(&t, "dee", "slack", "T1:UDEE").await;
    let r = rig(&s);
    let id = ask_in(&s, &t, "eng-bot", "cy", json!({}), None).await;
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &c).await;
    let mut tx = s.begin(&t).await.unwrap();
    let now = OffsetDateTime::now_utc();
    let mut deciders: Vec<String> = approvals::deciders(&mut tx, id, now)
        .await
        .unwrap()
        .into_iter()
        .map(|d| d.member.to_string())
        .collect();
    deciders.sort();
    let members: Vec<String> = approvals::decider_members(&mut tx, id, now)
        .await
        .unwrap()
        .into_iter()
        .map(|m| m.to_string())
        .collect();
    assert_eq!(members, deciders);
    // Everyone linked to Slack among them got a card: Ann and Dee (Cy asked).
    let mut got: Vec<String> = r.slack.posts().into_iter().map(|(to, _)| to).collect();
    got.sort();
    assert_eq!(got, vec!["direct:T1:UANN", "direct:T1:UDEE"]);
    assert_eq!(deciders, vec!["ann", "dee"]);
}

#[tokio::test]
#[ignore]
async fn approval_channels_choose_where_cards_and_email_go() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    // Ann wants WhatsApp only; no email.
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'member', 'ann', 'approvals.channels', '[\"whatsapp\"]', 'ann')",
    )
    .bind(t.as_str())
    .execute(&common::admin_pool().await)
    .await
    .unwrap();
    ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &c).await;
    assert!(r.slack.posts().is_empty());
    let wa = r.whatsapp.posts();
    assert_eq!(wa.len(), 1);
    assert_eq!(wa[0].0, "direct:+15550001");
    let mut tx = s.begin(&t).await.unwrap();
    let list = mandate::channels::notify::approval_channels(&mut tx, &member("ann"))
        .await
        .unwrap();
    assert_eq!(
        list,
        Some(vec![mandate::settings::ApprovalChannel::Whatsapp])
    );
}

#[tokio::test]
#[ignore]
async fn an_unnamed_operator_is_atlas_on_every_card_and_a_renamed_one_its_name() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    // Ann's operator still has the placeholder nobody chose (ORY-190).
    ask_in(&s, &t, "ann-bot", "bob", json!({ "n": 1 }), None).await;
    deliver(&s, &t, "approval.requested.v1", &c).await;
    let (slack, phone) = (r.slack.posts(), r.whatsapp.posts());
    assert_eq!((slack.len(), phone.len()), (1, 1));
    assert_eq!((&*slack[0].1.agent, &*phone[0].1.agent), ("Atlas", "Atlas"));
    admin_exec(
        "update agents set name = 'Juno' where tenant_id = $1 and id = 'ann-bot'",
        &[t.as_str()],
    )
    .await;
    ask_in(&s, &t, "ann-bot", "bob", json!({ "n": 2 }), None).await;
    deliver(&s, &t, "approval.requested.v1", &c).await;
    let (slack, phone) = (r.slack.posts(), r.whatsapp.posts());
    assert_eq!((&*slack[1].1.agent, &*phone[1].1.agent), ("Juno", "Juno"));
}

#[tokio::test]
#[ignore]
async fn a_shared_thread_shows_a_neutral_status_card_and_never_the_call() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    // Bob asks Ann's operator in a shared channel: a guest's call, decided by Ann.
    let conv = slack_thread(&t, "bob", "ann-bot", "shared").await;
    let id = ask_in(
        &s,
        &t,
        "ann-bot",
        "bob",
        json!({ "secret": "s3" }),
        Some(conv),
    )
    .await;
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &c).await;
    let posts = r.slack.posts();
    let thread: Vec<_> = posts
        .iter()
        .filter(|(to, _)| to.starts_with("thread:"))
        .collect();
    assert_eq!(thread.len(), 1, "{posts:?}");
    let card = &thread[0].1;
    assert_eq!(card.detail, None);
    assert!(card.buttons.is_empty());
    assert_eq!(card.requester, "Bob Ray");
    // Ann still gets her own card, with the call, in her DM.
    let direct: Vec<_> = posts
        .iter()
        .filter(|(to, _)| to == "direct:T1:UANN")
        .collect();
    assert_eq!(direct.len(), 1);
    assert!(direct[0].1.detail.is_some());
    // The thread card has no member; nothing in any event names a provider id or the args.
    let all = outbox(&s, &t).await;
    let sent = types(&all, "notification.sent.v1");
    assert!(sent.contains(&json!({ "kind": "slack", "cause": sent[0]["cause"], "approval": id })));
    let text = serde_json::to_string(&all).unwrap();
    for planted in ["T1:", "UANN", "C1", "s3", "1700000000"] {
        assert!(!text.contains(planted), "{planted} in {text}");
    }
    // With `approvals.thread_cards` off for the space, no thread card.
    let space: String = sqlx::query_scalar("select space from conversations where id = $1")
        .bind(conv)
        .fetch_one(&common::admin_pool().await)
        .await
        .unwrap();
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'space', $2, 'approvals.thread_cards', '\"off\"', 'ann')",
    )
    .bind(t.as_str())
    .bind(&space)
    .execute(&common::admin_pool().await)
    .await
    .unwrap();
    let r2 = rig(&s);
    ask_in(&s, &t, "ann-bot", "bob", json!({ "n": 2 }), Some(conv)).await;
    let c2 = consumer("approval-notify-2", ApprovalNotify(r2.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &c2).await;
    assert!(
        r2.slack
            .posts()
            .iter()
            .all(|(to, _)| to.starts_with("direct:"))
    );
}

#[tokio::test]
#[ignore]
async fn in_the_deciders_own_dm_the_thread_card_is_their_card() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    let conv = slack_thread(&t, "ann", "ann-bot", "direct").await;
    // Ann asked her own operator... from a turn spoken by Ann: she decides it herself.
    let id = ask_in(&s, &t, "ann-bot", "ann", json!({ "n": 1 }), Some(conv)).await;
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &c).await;
    let posts = r.slack.posts();
    // One Slack card, in the thread, with her buttons; no second one in the same DM.
    assert_eq!(posts.len(), 1, "{posts:?}");
    assert!(posts[0].0.starts_with("thread:"));
    assert!(posts[0].1.detail.is_some());
    let now = OffsetDateTime::now_utc().unix_timestamp();
    for b in &posts[0].1.buttons {
        let tok = key().verify(&t, &b.token, now).unwrap();
        assert_eq!(
            (tok.approval, tok.recipient.clone()),
            (id, Some(member("ann")))
        );
    }
    // Her WhatsApp still gets one.
    assert_eq!(r.whatsapp.posts().len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_guard_blocked_summary_is_shown_nowhere() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    ask_in(&s, &t, "ann-bot", "bob", json!({ "q": "BLOCK me" }), None).await;
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &c).await;
    let mut all = r.slack.posts();
    all.extend(r.whatsapp.posts());
    assert_eq!(all.len(), 2);
    for (_, card) in all {
        assert_eq!(card.detail, None);
        // The decider can still decide, and open the request on the web.
        assert_eq!(card.buttons.len(), 2);
    }
}

#[tokio::test]
#[ignore]
async fn a_masked_summary_shows_only_the_masked_copy() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    let args = json!({ "to": "ann@example.com" });
    ask_in(&s, &t, "ann-bot", "bob", args, None).await;
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &c).await;
    let mut all = r.slack.posts();
    all.extend(r.whatsapp.posts());
    assert_eq!(all.len(), 2);
    for (_, card) in all {
        let detail = card.detail.expect("a masked summary is still shown");
        assert_eq!(detail.args_summary, r#"{"to":"{EMAIL}"}"#);
        // Marked masked, so the card keeps the link to the full request.
        assert!(detail.masked);
    }
}

#[tokio::test]
#[ignore]
async fn a_provider_outage_retries_only_the_card_that_failed() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    *r.whatsapp.fail.lock().unwrap() = 1;
    ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    let c = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    assert_eq!(
        deliver(&s, &t, "approval.requested.v1", &c).await,
        vec![Outcome::Failed]
    );
    assert_eq!((r.slack.posts().len(), r.whatsapp.posts().len()), (1, 0));
    assert_eq!(
        deliver(&s, &t, "approval.requested.v1", &c).await,
        vec![Outcome::Handled]
    );
    // The retry sent WhatsApp's card and never repeated Slack's.
    assert_eq!((r.slack.posts().len(), r.whatsapp.posts().len()), (1, 1));
}

// ---- card-update ----

#[tokio::test]
#[ignore]
async fn a_decision_updates_every_card_and_removes_the_buttons() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    let id = ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    let notify = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &notify).await;
    let anns = r.whatsapp.posts()[0].1.buttons[0].token.clone();
    let d = Decisions::new(s.clone(), key());
    assert_eq!(
        d.handle(&t, &member("ann"), &anns, ChannelKind::Whatsapp)
            .await,
        ActionReply::Decided(Decision::Approved)
    );
    let update = consumer("card-update", CardUpdate(r.cards.clone()));
    assert_eq!(
        deliver(&s, &t, "approval.decided.v1", &update).await,
        vec![Outcome::Handled]
    );
    let mut updates = r.slack.updates();
    updates.extend(r.whatsapp.updates());
    assert_eq!(updates.len(), 2);
    for (_, card) in &updates {
        assert_eq!(
            card.state,
            CardState::Approved {
                by: "Ann Lee".into(),
                via: ChannelKind::Whatsapp
            }
        );
        assert!(card.buttons.is_empty());
        assert_eq!(card.approval, id);
    }
    // Twice delivered, edited once.
    assert_eq!(
        deliver(&s, &t, "approval.decided.v1", &update).await,
        vec![Outcome::Skipped]
    );
    assert_eq!(r.slack.updates().len() + r.whatsapp.updates().len(), 2);
}

// ---- expiry ----

#[tokio::test]
#[ignore]
async fn the_sweep_expires_undecided_approvals_once_and_cards_follow() {
    let s = app_store().await;
    let t = org(&s).await;
    // The sweep visits every tenant the core knows.
    sqlx::query("insert into tenants (id, workos_org_id) values ($1, $1)")
        .bind(t.as_str())
        .execute(&common::admin_pool().await)
        .await
        .unwrap();
    let r = rig(&s);
    let id = ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    let decided = ask_in(&s, &t, "ann-bot", "bob", json!({ "n": 2 }), None).await;
    let notify = consumer("approval-notify", ApprovalNotify(r.cards.clone()));
    deliver(&s, &t, "approval.requested.v1", &notify).await;
    let mut tx = s.begin(&t).await.unwrap();
    assert!(
        common::approve(&mut tx, decided, &member("ann"))
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    // Both pass their expiry; only the undecided one expires.
    sqlx::query(
        "update approvals set expires_at = now() - interval '1 minute' where tenant_id = $1",
    )
    .bind(t.as_str())
    .execute(&common::admin_pool().await)
    .await
    .unwrap();
    let later = OffsetDateTime::now_utc();
    assert!(approvals::sweep_expired(&s, later).await.unwrap() >= 1);
    // Already swept: nothing more.
    let mut tx = s.begin(&t).await.unwrap();
    assert!(approvals::expire(&mut tx, later).await.unwrap().is_empty());
    tx.commit().await.unwrap();
    let expired = types(&outbox(&s, &t).await, "approval.expired.v1");
    // Only the undecided one, once.
    assert_eq!(expired, vec![json!({ "approval": id })]);
    let update = consumer("card-update", CardUpdate(r.cards.clone()));
    deliver(&s, &t, "approval.expired.v1", &update).await;
    let updates = r.slack.updates();
    assert!(!updates.is_empty());
    assert!(
        updates
            .iter()
            .all(|(_, c)| c.state == CardState::Expired && c.approval == id)
    );
    // A card's button, still in date itself, no longer decides the expired approval.
    let tok = r
        .slack
        .posts()
        .into_iter()
        .find(|(_, c)| c.approval == id)
        .unwrap()
        .1
        .buttons[0]
        .token
        .clone();
    let d = Decisions::new(s.clone(), key());
    let reply = d.handle(&t, &member("ann"), &tok, ChannelKind::Slack).await;
    assert_eq!(reply, ActionReply::Expired);
}

/// The approval's own `expires_at`, so a test can stand just before or after it.
async fn expiry_of(t: &TenantId, id: Uuid) -> OffsetDateTime {
    sqlx::query_scalar("select expires_at from approvals where tenant_id = $1 and id = $2")
        .bind(t.as_str())
        .bind(id)
        .fetch_one(&common::admin_pool().await)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore]
async fn a_decision_waiting_on_the_sweep_finds_the_approval_expired() {
    let s = app_store().await;
    let t = org(&s).await;
    let id = ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    let exp = expiry_of(&t, id).await;
    // The sweep (its clock past expiry) has marked it but not yet committed.
    let mut sweep = s.begin(&t).await.unwrap();
    assert_eq!(
        approvals::expire(&mut sweep, exp + Duration::seconds(1))
            .await
            .unwrap(),
        vec![id]
    );
    // A click whose clock is still before expiry waits on the sweep's row lock.
    let (s2, t2) = (s.clone(), t.clone());
    let click = tokio::spawn(async move {
        let mut tx = s2.begin(&t2).await.unwrap();
        let r = approvals::decide_approval(
            &mut tx,
            id,
            &member("ann"),
            Decision::Approved,
            exp - Duration::seconds(1),
            ChannelKind::Slack,
        )
        .await;
        tx.commit().await.unwrap();
        r.map(|a| a.state)
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!click.is_finished(), "the click did not wait for the sweep");
    sweep.commit().await.unwrap();
    let r = click.await.unwrap();
    assert!(matches!(r, Err(approvals::DecideError::Expired)), "{r:?}");
    let ob = outbox(&s, &t).await;
    assert_eq!(
        types(&ob, "approval.expired.v1"),
        vec![json!({ "approval": id })]
    );
    assert!(types(&ob, "approval.decided.v1").is_empty());
}

#[tokio::test]
#[ignore]
async fn the_sweep_skips_an_approval_being_decided_and_then_finds_it_decided() {
    let s = app_store().await;
    let t = org(&s).await;
    let id = ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    let exp = expiry_of(&t, id).await;
    // A click just before expiry holds the row, uncommitted.
    let mut click = s.begin(&t).await.unwrap();
    approvals::decide_approval(
        &mut click,
        id,
        &member("ann"),
        Decision::Approved,
        exp - Duration::seconds(1),
        ChannelKind::Slack,
    )
    .await
    .unwrap();
    // The sweep, past expiry, skips the locked row rather than waiting on it or expiring it.
    let after = exp + Duration::seconds(1);
    let mut sweep = s.begin(&t).await.unwrap();
    assert!(
        approvals::expire(&mut sweep, after)
            .await
            .unwrap()
            .is_empty()
    );
    sweep.commit().await.unwrap();
    click.commit().await.unwrap();
    // Its next pass finds it decided.
    let mut sweep = s.begin(&t).await.unwrap();
    assert!(
        approvals::expire(&mut sweep, after)
            .await
            .unwrap()
            .is_empty()
    );
    sweep.commit().await.unwrap();
    let ob = outbox(&s, &t).await;
    assert_eq!(types(&ob, "approval.decided.v1").len(), 1);
    assert!(types(&ob, "approval.expired.v1").is_empty());
}

/// A trigger that makes every outbox insert of these types fail for tenants named `tfail-…`.
async fn failing_publish() {
    let pool = common::admin_pool().await;
    sqlx::raw_sql(
        // the grants lock of common::app_store: concurrent DDL on outbox fails one side
        "begin; select pg_advisory_xact_lock(4242); \
         create or replace function test_fail_publish() returns trigger language plpgsql as $$ \
         begin if new.tenant_id like 'tfail-%' and new.type in ('approval.decided.v1', 'approval.expired.v1') \
         then raise exception 'publish failed (test)'; end if; return new; end $$; \
         create or replace trigger test_fail_publish before insert on outbox \
         for each row execute function test_fail_publish(); commit;",
    )
    .execute(&pool)
    .await
    .unwrap();
}

#[tokio::test]
#[ignore]
async fn a_failed_publish_rolls_back_the_decision_and_the_expiry() {
    let s = app_store().await;
    failing_publish().await;
    let t = TenantId::parse(&format!(
        "tfail-{}",
        &Uuid::new_v4().simple().to_string()[..12]
    ))
    .unwrap();
    add_member(&s, &t, "ann", "Ann", false).await;
    add_member(&s, &t, "bob", "Bob", false).await;
    personal_agent(&s, &t, "ann-bot", "ann").await;
    link(&t, "ann", "slack", "T9:UANN").await;
    let id = ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    // The decision's UPDATE and audit row are rolled back with its event.
    let tok = button(&t, id, Decision::Approved, Some("ann"));
    let reply = Decisions::new(s.clone(), key())
        .handle(&t, &member("ann"), &tok, ChannelKind::Slack)
        .await;
    assert_eq!(reply, ActionReply::Invalid);
    let pool = common::admin_pool().await;
    let (approved, via): (Option<String>, Option<String>) =
        sqlx::query_as("select approved_by, decided_via from approvals where id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((approved, via), (None, None));
    let audits: i64 = sqlx::query_scalar(
        "select count(*) from audit where tenant_id = $1 and decision = 'approved'",
    )
    .bind(t.as_str())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(audits, 0);
    // The sweep's expiry likewise: not marked, so the next pass tries again.
    let later = OffsetDateTime::now_utc() + Duration::hours(2);
    let mut tx = s.begin(&t).await.unwrap();
    assert!(approvals::expire(&mut tx, later).await.is_err());
    drop(tx);
    let expired: Option<OffsetDateTime> =
        sqlx::query_scalar("select expired_at from approvals where id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(expired, None);
}

#[tokio::test]
#[ignore]
async fn notify_handles_only_core_events() {
    let s = app_store().await;
    let t = org(&s).await;
    let r = rig(&s);
    let id = ask_in(&s, &t, "ann-bot", "bob", json!({}), None).await;
    let env = Envelope {
        id: Uuid::new_v4(),
        source: Source::parse("mandate.app.github").unwrap(),
        r#type: EventType::parse("approval.requested.v1").unwrap(),
        tenant: t.clone(),
        occurred_at: OffsetDateTime::now_utc(),
        data: json!({ "approval": id, "agent": "ann-bot" }),
        traceparent: None,
    };
    let mut tx = s.begin(&t).await.unwrap();
    ApprovalNotify(r.cards.clone())
        .handle(&mut tx, &env)
        .await
        .unwrap();
    assert!(r.slack.posts().is_empty());
}
