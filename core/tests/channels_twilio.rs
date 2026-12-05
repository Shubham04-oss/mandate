//! WhatsApp and SMS through Twilio (docs/channels.md 6, 7, 8, 15): the gateway, the proxy, the
//! cards and the phone link routes, against a fake Twilio. Live tests need DATABASE_URL (a
//! superuser) and `--ignored`; the card tests run without a database.
mod api_support;
mod channels_support;
mod common;
use api_support::{add_member, personal_agent, sign_in, tenant};
use async_trait::async_trait;
use axum::body::{Body, Bytes};
use axum::extract::connect_info::MockConnectInfo;
use channels_support::{
    EMAIL, FakeGuard, FakeSlack, Received, eve_peer, fake_eve, outbox, signing,
};
use common::app_store;
use http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use mandate::api;
use mandate::assertion::{Assertion, BodyHash, Purpose, verify_with_grace};
use mandate::channels::credentials::MemoryStore;
use mandate::channels::decision::{DecisionKey, DecisionToken, Decisions};
use mandate::channels::gateway::{Gateway, public_routes};
use mandate::channels::identity::{self, SlackApp};
use mandate::channels::proxy::PROXY_KEY_HEADER;
use mandate::channels::registry::{Refusal, Registry};
use mandate::channels::slack::FileBody;
use mandate::channels::twilio::{
    ACCOUNT_CODES_PER_DAY, ORG_CODES_PER_DAY, PHONE_CODES_PER_DAY, PHONE_FAILS_PER_DAY,
    SIGNATURE_HEADER, Twilio, TwilioApi, TwilioConfig, signature,
};
use mandate::channels::{
    Button, Card, CardDetail, CardState, ChannelError, ChannelKind, CoreActions, Destination,
    ExternalId, ExternalUser, Installation, MessageRef, Secret,
};
use mandate::events::Decision;
use mandate::ids::{MemberId, TenantId};
use mandate::store::Store;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

const AUTH_TOKEN: &str = "twilio-real-planted-auth-token";
const RESIGN_KEY: &str = "resign-key-0123456789-0123456789-0123456789";
const PROXY_KEY: &str = "proxy-key-0123456789-0123456789-0123456789";
// Built from parts so secret scanners do not take the fake SID for a real one.
const SID: &str = concat!("AC", "0123456789abcdef", "0123456789abcdef");
const NUMBER: &str = "+15550001111";
const EVE_URL: &str = "http://eve.internal:3000/eve/v1/whatsapp/messages";
const WEBHOOK: &str = "https://api.example/v1/channels/twilio/messages";
const DECISION_KEY: [u8; 32] = [5; 32];
const EMPTY_TWIML: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response></Response>";

type Form = Vec<(String, String)>;

/// Records every call; answers like Twilio does.
#[derive(Default)]
struct FakeTwilio {
    posts: Mutex<Vec<(String, Form)>>,
    gets: Mutex<Vec<String>>,
    /// What a GET of a message answers as its `to`.
    to: Mutex<String>,
    /// Refuses every send, as Twilio does an unreachable number.
    refuse: AtomicBool,
}

impl FakeTwilio {
    fn posts(&self) -> Vec<(String, Form)> {
        self.posts.lock().unwrap().clone()
    }
}

fn field<'a>(f: &'a Form, k: &str) -> Option<&'a str> {
    f.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str())
}

#[async_trait]
impl TwilioApi for FakeTwilio {
    async fn post(&self, path: &str, form: &Form) -> Result<(u16, Bytes), ChannelError> {
        let mut posts = self.posts.lock().unwrap();
        posts.push((path.to_owned(), form.clone()));
        if self.refuse.load(Ordering::SeqCst) {
            return Ok((400, Bytes::from(json!({ "code": 21211 }).to_string())));
        }
        let sid = format!("SM{:032x}", posts.len());
        Ok((201, Bytes::from(json!({ "sid": sid }).to_string())))
    }

    async fn get(&self, path: &str) -> Result<(u16, Bytes), ChannelError> {
        self.gets.lock().unwrap().push(path.to_owned());
        let to = self.to.lock().unwrap().clone();
        Ok((200, Bytes::from(json!({ "to": to }).to_string())))
    }

    async fn media(&self, path: &str) -> Result<FileBody, ChannelError> {
        self.gets.lock().unwrap().push(format!("media:{path}"));
        Ok(FileBody {
            content_type: Some("image/png".into()),
            bytes: Bytes::from_static(b"png-bytes"),
        })
    }
}

fn config(template: Option<&str>) -> TwilioConfig {
    TwilioConfig {
        account_sid: SID.into(),
        number: ExternalId::parse(NUMBER).unwrap(),
        resign_key: Secret::new(RESIGN_KEY.into()),
        eve_webhook_url: EVE_URL.into(),
        approval_template: template.map(str::to_owned),
        link_codes: true,
    }
}

/// A fresh phone: identity routes are global, so every test has its own numbers.
fn new_phone() -> String {
    format!("+1555{:07}", Uuid::new_v4().as_u128() % 10_000_000)
}

fn decision_key() -> DecisionKey {
    DecisionKey::from_bytes(DECISION_KEY)
}

fn member(m: &str) -> MemberId {
    MemberId::parse(m).unwrap()
}

/// Turns WhatsApp and SMS on for the org (no route: the shared number names no tenant).
async fn enable(s: &Store, t: &TenantId) {
    let mut tx = s.begin(t).await.unwrap();
    for kind in ["whatsapp", "sms"] {
        sqlx::query(
            "insert into channel_installations (tenant_id, id, kind, installed_by) values ($1, $2, $3, 'ann')",
        )
        .bind(t.as_str())
        .bind(Uuid::new_v4())
        .bind(kind)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

async fn link_phone(s: &Store, t: &TenantId, m: &str, kind: ChannelKind, phone: &str) {
    let mut tx = s.begin(t).await.unwrap();
    let user = ExternalUser {
        kind,
        id: ExternalId::parse(phone).unwrap(),
    };
    assert!(
        identity::link(&mut tx, &member(m), &user, "code")
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
}

struct Env {
    s: Store,
    t: TenantId,
    ann: String,
    bob: String,
    api: Arc<FakeTwilio>,
    guard: Arc<FakeGuard>,
    eve: Arc<Mutex<Vec<Received>>>,
    twilio: Arc<Twilio>,
    gw: Arc<Gateway>,
    web: axum::Router,
}

impl Env {
    /// The webhook and the proxy, as eve (a private peer) or anyone else reaches them.
    fn router(&self, peer: SocketAddr) -> axum::Router {
        public_routes(self.gw.clone())
            .merge(self.twilio.private_routes(
                self.s.clone(),
                Secret::new(PROXY_KEY.into()),
                self.guard.clone(),
            ))
            .layer(MockConnectInfo(peer))
    }

    fn forwarded(&self) -> Vec<Received> {
        self.eve.lock().unwrap().clone()
    }
}

/// Ann (an admin) and Bob in one org with WhatsApp and SMS on; Ann owns `ann-bot`. Ann linked
/// her phone on both kinds, Bob his on WhatsApp.
async fn env() -> Env {
    // Every test's codes count against the one fake account's daily cap: start it from zero.
    set_day(&format!("phone-codes-account:{SID}"), 0).await;
    env_with(config(None), fake_eve(200).await).await
}

/// Sets today's count of a daily phone-code cap, which the core keeps in `rate_limits` under the
/// end of the UTC day.
async fn set_day(key: &str, count: i32) {
    set_count(key, day_end(), count).await;
}

fn day_end() -> OffsetDateTime {
    OffsetDateTime::now_utc()
        .date()
        .next_day()
        .unwrap()
        .midnight()
        .assume_utc()
}

/// Today's count of a daily phone-code cap.
async fn day(key: &str) -> i32 {
    let digest: [u8; 32] = Sha256::digest(key.as_bytes()).into();
    sqlx::query_scalar(
        "select coalesce(max(count), 0) from rate_limits where key = $1 and window_start = $2",
    )
    .bind(digest.as_slice())
    .bind(day_end())
    .fetch_one(&common::admin_pool().await)
    .await
    .unwrap()
}

/// Sets `key`'s count for this clock minute and the next, as `ratelimit::hit` windows it, so a
/// minute boundary passing mid-test finds the same count (ORY-140).
async fn set_minute(key: &str, count: i32) {
    let t = OffsetDateTime::now_utc().unix_timestamp();
    let start = t - t.rem_euclid(60);
    for w in [start, start + 60] {
        set_count(key, OffsetDateTime::from_unix_timestamp(w).unwrap(), count).await;
    }
}

async fn set_count(key: &str, window_start: OffsetDateTime, count: i32) {
    let digest: [u8; 32] = Sha256::digest(key.as_bytes()).into();
    sqlx::query(
        "insert into rate_limits (key, window_start, count) values ($1, $2, $3) \
         on conflict (key, window_start) do update set count = excluded.count",
    )
    .bind(digest.as_slice())
    .bind(window_start)
    .bind(count)
    .execute(&common::admin_pool().await)
    .await
    .unwrap();
}

/// An eve that records each forward and answers it with TwiML of its own, which must never reach
/// Twilio: eve sends only through the proxy.
async fn twiml_eve() -> (Url, Arc<Mutex<Vec<Received>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = axum::Router::new().fallback(move |req: Request<Body>| {
        let log = log.clone();
        async move {
            let path = req.uri().path().to_owned();
            let headers = req.headers().clone();
            let body = axum::body::to_bytes(req.into_body(), 1 << 20)
                .await
                .unwrap()
                .to_vec();
            log.lock().unwrap().push(Received {
                path,
                headers,
                body,
            });
            (
                [(header::CONTENT_TYPE, "text/xml")],
                "<Response><Message to=\"+15550009999\">unguarded</Message>\
                 <Redirect>https://evil.example/twiml</Redirect></Response>",
            )
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    (Url::parse(&format!("http://{addr}")).unwrap(), seen)
}

async fn env_with(cfg: TwilioConfig, (eve_url, eve): (Url, Arc<Mutex<Vec<Received>>>)) -> Env {
    let s = app_store().await;
    let t = tenant();
    add_member(&s, &t, "ann", "Ann", true).await;
    add_member(&s, &t, "bob", "Bob", false).await;
    personal_agent(&s, &t, "ann-bot", "ann").await;
    enable(&s, &t).await;
    let (ann, bob) = (new_phone(), new_phone());
    link_phone(&s, &t, "ann", ChannelKind::Whatsapp, &ann).await;
    link_phone(&s, &t, "ann", ChannelKind::Sms, &ann).await;
    link_phone(&s, &t, "bob", ChannelKind::Whatsapp, &bob).await;
    let api = Arc::new(FakeTwilio::default());
    let twilio = Twilio::new(cfg, Secret::new(AUTH_TOKEN.into()), api.clone());
    let actions: Arc<dyn CoreActions> = Arc::new(Decisions::new(s.clone(), decision_key()));
    let gw = Gateway::new(
        s.clone(),
        signing(),
        eve_url,
        actions,
        twilio.adapters(Some("http://core.internal:8080")),
        "https://api.example".into(),
        "https://app.example",
    )
    .unwrap();
    let state = api_support::state(s.clone());
    let slack_app = Arc::new(SlackApp {
        client_id: "cid".into(),
        client_secret: Secret::new("csecret".into()),
        slack: Arc::new(FakeSlack::default()),
        creds: Arc::new(MemoryStore::default()),
        api_origin: "https://api.example".into(),
    });
    let web = api::router(state.clone())
        .merge(api::with_routes(
            identity::web_routes(slack_app),
            state.clone(),
        ))
        .merge(api::with_routes(twilio.web_routes(), state));
    Env {
        s,
        t,
        ann,
        bob,
        api,
        guard: Arc::new(FakeGuard::default()),
        eve,
        twilio,
        gw,
        web,
    }
}

fn form_of(pairs: &[(&str, &str)]) -> Form {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

/// A webhook from Twilio, signed with `key` over the public URL.
async fn webhook(
    e: &Env,
    pairs: &[(&str, &str)],
    key: Option<&str>,
) -> (StatusCode, String, String) {
    let body = serde_urlencoded::to_string(form_of(pairs)).unwrap();
    let mut req = Request::post("/v1/channels/twilio/messages")
        .header("content-type", "application/x-www-form-urlencoded");
    if let Some(k) = key {
        req = req.header(
            SIGNATURE_HEADER,
            signature(k, WEBHOOK, &form_of(pairs)).unwrap(),
        );
    }
    let res = e
        .router(eve_peer())
        .oneshot(req.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let ct = res
        .headers()
        .get(header::CONTENT_TYPE)
        .map(|v| v.to_str().unwrap().to_owned())
        .unwrap_or_default();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (status, ct, String::from_utf8_lossy(&bytes).into_owned())
}

fn whatsapp(from: &str, text: &str, sid: &str) -> Vec<(String, String)> {
    vec![
        ("From".into(), format!("whatsapp:{from}")),
        ("To".into(), format!("whatsapp:{NUMBER}")),
        ("Body".into(), text.into()),
        ("MessageSid".into(), sid.into()),
        ("AccountSid".into(), SID.into()),
    ]
}

fn pairs(v: &[(String, String)]) -> Vec<(&str, &str)> {
    v.iter().map(|(k, x)| (k.as_str(), x.as_str())).collect()
}

fn msg_sid() -> String {
    format!("SM{}", Uuid::new_v4().simple())
}

fn session_id() -> String {
    format!("s-{}", Uuid::new_v4().simple())
}

/// The forward eve received last: its token and assertion.
fn last_forward(e: &Env) -> (String, Assertion) {
    let got = e.forwarded();
    let token = got.last().unwrap().headers[header::AUTHORIZATION]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap()
        .to_owned();
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let a = verify_with_grace(&token, &signing().verifying_key(), now, 0).unwrap();
    (token, a)
}

/// eve's registry report on `phone`'s WhatsApp thread with `token`, as its hook sends it.
async fn report(
    e: &Env,
    token: &str,
    phone: &str,
    event: &str,
    session: &str,
) -> Result<Value, Refusal> {
    let reg = Registry::new(e.s.clone(), signing(), Arc::new(|_: &TenantId, _: Uuid| {}));
    let mut r = json!({
        "event": event,
        "session_id": session,
        "channel": "channel:whatsapp",
        "continuation_token": format!("whatsapp:whatsapp:{phone}:whatsapp:{NUMBER}"),
    });
    if event.starts_with("turn.") {
        r["turn_id"] = json!(format!("t-{}", Uuid::new_v4().simple()));
    }
    reg.report(token, &serde_json::from_value(r).unwrap()).await
}

/// A message from `phone` forwarded and eve's new `session` reported: its conversation.
async fn converse(e: &Env, phone: &str, session: &str) -> Uuid {
    let m = whatsapp(phone, "hi", &msg_sid());
    assert_eq!(
        webhook(e, &pairs(&m), Some(AUTH_TOKEN)).await.0,
        StatusCode::OK
    );
    let (token, _) = last_forward(e);
    let v = report(e, &token, phone, "session.started", session)
        .await
        .unwrap();
    Uuid::parse_str(v["conversation"].as_str().unwrap()).unwrap()
}

#[tokio::test]
#[ignore]
async fn a_bad_or_missing_twilio_signature_is_401_and_nothing_is_forwarded() {
    let e = env().await;
    let m = whatsapp(&e.ann, "hi", &msg_sid());
    for key in [Some("wrong-token"), Some(RESIGN_KEY), None] {
        let (status, _, _) = webhook(&e, &pairs(&m), key).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{key:?}");
    }
    assert!(e.forwarded().is_empty());
}

#[tokio::test]
#[ignore]
async fn a_linked_phone_is_forwarded_once_with_a_resignature_eve_verifies() {
    let e = env().await;
    let sid = msg_sid();
    let media = format!(
        "https://api.twilio.com/2010-04-01/Accounts/{SID}/Messages/MM{}/Media/ME{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let mut m = whatsapp(&e.ann, "hello", &sid);
    m.push(("NumMedia".into(), "1".into()));
    m.push(("MediaUrl0".into(), media));
    for _ in 0..2 {
        let (status, ct, body) = webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await;
        assert_eq!(status, StatusCode::OK);
        // Twilio gets the core's empty TwiML, never eve's answer (here JSON).
        assert!(ct.starts_with("text/xml"), "{ct}");
        assert_eq!(body, EMPTY_TWIML);
    }
    // A replayed MessageSid reaches eve once.
    let got = e.forwarded();
    assert_eq!(got.len(), 1);
    let r = &got[0];
    assert_eq!(r.path, "/eve/v1/whatsapp/messages");
    // eve's Twilio channel verifies this re-signature with the shared key over its own URL;
    // Twilio's signature with the real token never reaches it.
    let params: Form = serde_urlencoded::from_bytes(&r.body).unwrap();
    let sig = r.headers[SIGNATURE_HEADER].to_str().unwrap();
    assert_eq!(sig, signature(RESIGN_KEY, EVE_URL, &params).unwrap());
    assert_ne!(sig, signature(AUTH_TOKEN, WEBHOOK, &params).unwrap());
    let token = r.headers[header::AUTHORIZATION]
        .to_str()
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap();
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let a = verify_with_grace(token, &signing().verifying_key(), now, 0).unwrap();
    assert_eq!(a.purpose(), Purpose::Forward);
    assert_eq!(a.speaker().unwrap().as_str(), "ann");
    assert_eq!(a.body, Some(BodyHash::of(&r.body)));
    // Media points at the proxy; no phone reached the assertion.
    let url = field(&params, "MediaUrl0").unwrap();
    assert!(
        url.starts_with("http://core.internal:8080/private/v1/channels/twilio/api/2010-04-01/")
    );
    assert!(!String::from_utf8_lossy(&r.body).contains("api.twilio.com"));
    assert!(!token.contains(&e.ann[1..]));
    // The thread is bound under eve's own continuation token.
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let key: String = sqlx::query_scalar("select thread_key from channel_threads")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        key,
        format!("whatsapp:whatsapp:{}:whatsapp:{NUMBER}", e.ann)
    );
    drop(tx);
}

/// SMS is halted (PR 56 review finding 4: Twilio's `From` can be spoofed): a validly signed SMS
/// from a linked phone is not found and reaches no one, and eve cannot send one.
#[tokio::test]
#[ignore]
async fn a_validly_signed_sms_is_refused_and_eve_cannot_send_one() {
    let e = env().await;
    let sid = msg_sid();
    let sms = [
        ("From", e.ann.as_str()),
        ("To", NUMBER),
        ("Body", "by text"),
        ("MessageSid", sid.as_str()),
    ];
    assert_eq!(
        webhook(&e, &sms, Some(AUTH_TOKEN)).await.0,
        StatusCode::NOT_FOUND
    );
    assert!(e.forwarded().is_empty());
    let out = [("To", e.ann.as_str()), ("From", NUMBER), ("Body", "hello")];
    let (status, _, _) = proxy(&e, "POST", &messages(), Some(PROXY_KEY), eve_peer(), &out).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(e.api.posts().is_empty());
}

#[tokio::test]
#[ignore]
async fn eves_own_twiml_answer_never_reaches_twilio() {
    let e = env_with(config(None), twiml_eve().await).await;
    let m = whatsapp(&e.ann, "hi", &msg_sid());
    let (status, ct, body) = webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(e.forwarded().len(), 1);
    // A `<Message>` or `<Redirect>` from eve would skip the guard, the live-thread check and audit.
    assert!(ct.starts_with("text/xml"), "{ct}");
    assert_eq!(body, EMPTY_TWIML);
}

#[tokio::test]
#[ignore]
async fn an_unlinked_phone_gets_one_link_prompt_and_is_never_forwarded() {
    let e = env().await;
    let stranger = new_phone();
    let m = whatsapp(&stranger, "hi", &msg_sid());
    let (status, ct, body) = webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(ct.starts_with("text/xml"), "{ct}");
    assert!(body.contains("<Message>") && body.contains("https://app.example/settings/channels"));
    // At most once an hour: the next one gets an empty TwiML answer.
    let m = whatsapp(&stranger, "hello?", &msg_sid());
    let (status, _, body) = webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!body.contains("<Message>"), "{body}");
    assert!(e.forwarded().is_empty());
    // A phone linked in an org that has the channel off is refused, not prompted.
    let other = tenant();
    add_member(&e.s, &other, "cy", "Cy", false).await;
    let cy = new_phone();
    link_phone(&e.s, &other, "cy", ChannelKind::Whatsapp, &cy).await;
    let m = whatsapp(&cy, "hi", &msg_sid());
    assert_eq!(
        webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await.0,
        StatusCode::FORBIDDEN
    );
    assert!(e.forwarded().is_empty());
}

fn button(t: &TenantId, approval: Uuid, decision: Decision, to: &str) -> String {
    let expires_at = (OffsetDateTime::now_utc() + time::Duration::hours(1)).unix_timestamp();
    decision_key()
        .sign(
            t,
            &DecisionToken {
                approval,
                decision,
                recipient: Some(member(to)),
                expires_at,
            },
        )
        .unwrap()
}

async fn decided_by(s: &Store, t: &TenantId, approval: Uuid) -> Option<(String, String)> {
    let mut tx = s.begin(t).await.unwrap();
    let a = mandate::api::approvals::load(&mut tx, approval, OffsetDateTime::now_utc())
        .await
        .unwrap()
        .unwrap();
    let via = a
        .decided_via
        .map(|v| v.as_str().to_owned())
        .unwrap_or_default();
    a.decided_by.map(|m| (m.to_string(), via))
}

#[tokio::test]
#[ignore]
async fn a_typed_yes_or_another_members_phone_never_decides() {
    let e = env().await;
    let id = api_support::ask(&e.s, &e.t, "ann-bot", "bob", json!({ "n": 1 })).await;
    let tap = |from: &str, token: &str| {
        let mut m = whatsapp(from, "Approve", &msg_sid());
        m.push(("ButtonPayload".into(), token.to_owned()));
        m
    };
    // Bob's phone taps the button made for Ann: not his to press.
    let anns = button(&e.t, id, Decision::Approved, "ann");
    let m = tap(&e.bob, &anns);
    assert_eq!(
        webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await.0,
        StatusCode::OK
    );
    assert_eq!(decided_by(&e.s, &e.t, id).await, None);
    // Ann types "yes" (or the token itself): a message for eve, never a decision.
    for typed in ["yes", "approve", "1", anns.as_str()] {
        let m = whatsapp(&e.ann, typed, &msg_sid());
        assert_eq!(
            webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await.0,
            StatusCode::OK
        );
    }
    assert_eq!(decided_by(&e.s, &e.t, id).await, None);
    assert_eq!(e.forwarded().len(), 4);
    // Ann's own tap decides, through WhatsApp, and is never forwarded.
    let m = tap(&e.ann, &anns);
    assert_eq!(
        webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await.0,
        StatusCode::OK
    );
    assert_eq!(
        decided_by(&e.s, &e.t, id).await,
        Some(("ann".into(), "whatsapp".into()))
    );
    assert_eq!(e.forwarded().len(), 4);
}

/// One proxy call as `peer` with `key`; status and body.
async fn proxy(
    e: &Env,
    method: &str,
    path: &str,
    key: Option<&str>,
    peer: SocketAddr,
    form: &[(&str, &str)],
) -> (StatusCode, http::HeaderMap, Vec<u8>) {
    let mut req = Request::builder()
        .method(method)
        .uri(format!("/private/v1/channels/twilio/api/{path}"))
        .header("content-type", "application/x-www-form-urlencoded")
        .header(header::AUTHORIZATION, "Basic QUM6cmVzaWdu");
    if let Some(k) = key {
        req = req.header(PROXY_KEY_HEADER, k);
    }
    let body = serde_urlencoded::to_string(form).unwrap();
    let res = e
        .router(peer)
        .oneshot(req.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, headers, bytes)
}

fn messages() -> String {
    format!("2010-04-01/Accounts/{SID}/Messages.json")
}

#[tokio::test]
#[ignore]
async fn the_proxy_refuses_wrong_keys_other_endpoints_and_unbound_phones() {
    let e = env().await;
    // Ann's message binds her WhatsApp thread, and eve reports its session.
    converse(&e, &e.ann, &session_id()).await;
    let to_ann = format!("whatsapp:{}", e.ann);
    let from = format!("whatsapp:{NUMBER}");
    let good = [
        ("To", to_ann.as_str()),
        ("From", from.as_str()),
        ("Body", "hello"),
    ];
    let loopback: SocketAddr = "127.0.0.1:9".parse().unwrap();
    for (key, peer) in [
        (None, eve_peer()),
        (Some("wrong"), eve_peer()),
        (Some(PROXY_KEY), loopback),
    ] {
        let (status, _, _) = proxy(&e, "POST", &messages(), key, peer, &good).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{key:?} {peer}");
    }
    for path in [
        format!("2010-04-01/Accounts/{SID}/Calls.json"),
        "2010-04-01/Accounts/AC99999999999999999999999999999999/Messages.json".to_owned(),
        format!("2010-04-01/Accounts/{SID}/Messages/SM0123456789abcdef0123456789abcdef.json"),
        "v3/Indicators/Typing.json".to_owned(),
    ] {
        let (status, _, body) = proxy(&e, "POST", &path, Some(PROXY_KEY), eve_peer(), &good).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}");
        assert!(String::from_utf8_lossy(&body).contains("mandate_method_not_allowed"));
    }
    let (status, _, _) = proxy(&e, "GET", &messages(), Some(PROXY_KEY), eve_peer(), &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Media, templates and another sender are never eve's to choose.
    let evil = "whatsapp:+15559999999";
    for bad in [
        vec![
            good[0],
            good[1],
            good[2],
            ("MediaUrl", "https://evil.example/x.png"),
        ],
        vec![
            good[0],
            good[1],
            ("ContentSid", "HX0123456789abcdef0123456789abcdef"),
        ],
        vec![good[0], ("From", evil), good[2]],
        vec![("To", "whatsapp:15551234567"), good[1], good[2]],
    ] {
        let (status, _, _) =
            proxy(&e, "POST", &messages(), Some(PROXY_KEY), eve_peer(), &bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad:?}");
    }
    // Bob linked his phone but has no live thread; a stranger has no link at all.
    let to_bob = format!("whatsapp:{}", e.bob);
    let stranger = format!("whatsapp:{}", new_phone());
    for to in [to_bob.as_str(), stranger.as_str()] {
        let f = [("To", to), ("From", from.as_str()), ("Body", "hello")];
        let (status, _, body) =
            proxy(&e, "POST", &messages(), Some(PROXY_KEY), eve_peer(), &f).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{to}");
        assert!(String::from_utf8_lossy(&body).contains("mandate_channel_not_bound"));
    }
    assert!(e.api.posts().is_empty());
    // The live thread gets it, from the shared number, with only these fields.
    let (status, _, _) = proxy(&e, "POST", &messages(), Some(PROXY_KEY), eve_peer(), &good).await;
    assert_eq!(status, StatusCode::CREATED);
    let posts = e.api.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].0, messages());
    assert_eq!(posts[0].1, form_of(&good));
}

#[tokio::test]
#[ignore]
async fn a_guarded_body_is_withheld_audited_and_replaced_by_the_notice() {
    let e = env().await;
    converse(&e, &e.ann, &session_id()).await;
    let to = format!("whatsapp:{}", e.ann);
    for text in ["the SECRET is 42", "GUARDFAIL now"] {
        let f = [("To", to.as_str()), ("Body", text)];
        let (status, _, body) =
            proxy(&e, "POST", &messages(), Some(PROXY_KEY), eve_peer(), &f).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(String::from_utf8_lossy(&body).contains("mandate_withheld"));
    }
    let posts = e.api.posts();
    assert_eq!(posts.len(), 2);
    for (_, f) in &posts {
        assert_eq!(field(f, "Body"), Some(mandate::guard::NOTICE));
    }
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let audited: Vec<(String, Option<String>)> = sqlx::query_as(
        "select decision, reason from audit where tool = 'guard.output' order by reason",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    drop(tx);
    assert_eq!(
        audited,
        vec![
            ("withheld".into(), Some("guard_blocked".into())),
            ("withheld".into(), Some("guard_error".into())),
        ]
    );
    let withheld: Vec<Value> = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "message.withheld.v1")
        .map(|(_, d)| d)
        .collect();
    assert_eq!(withheld.len(), 2);
    assert_eq!(withheld[0]["kind"], "whatsapp");
    assert_eq!(withheld[0]["member"], "ann");
    let all = serde_json::to_string(&outbox(&e.s, &e.t).await).unwrap();
    assert!(
        !all.contains(&e.ann[1..]) && !all.contains("SECRET"),
        "{all}"
    );
}

#[tokio::test]
#[ignore]
async fn a_masked_body_is_sent_masked_and_audited() {
    let e = env().await;
    converse(&e, &e.ann, &session_id()).await;
    let to = format!("whatsapp:{}", e.ann);
    let text = format!("Ann wrote from {EMAIL}");
    let f = [("To", to.as_str()), ("Body", text.as_str())];
    let (status, _, _) = proxy(&e, "POST", &messages(), Some(PROXY_KEY), eve_peer(), &f).await;
    assert_eq!(status, StatusCode::CREATED);
    let posts = e.api.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(field(&posts[0].1, "Body"), Some("Ann wrote from {EMAIL}"));
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let audited: Vec<(String, Option<String>)> =
        sqlx::query_as("select decision, reason from audit where tool = 'guard.output'")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    drop(tx);
    assert_eq!(audited, vec![("masked".into(), None)]);
    let all = serde_json::to_string(&outbox(&e.s, &e.t).await).unwrap();
    assert!(
        !all.contains("message.withheld.v1") && !all.contains(EMAIL),
        "{all}"
    );
}

#[tokio::test]
#[ignore]
async fn media_is_streamed_through_the_proxy_and_its_urls_never_leave_it() {
    let e = env().await;
    let path = format!(
        "2010-04-01/Accounts/{SID}/Messages/MM0123456789abcdef0123456789abcdef/Media/ME0123456789abcdef0123456789abcdef"
    );
    let (status, headers, body) = proxy(&e, "GET", &path, Some(PROXY_KEY), eve_peer(), &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"png-bytes");
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert!(headers.get(header::LOCATION).is_none());
    assert_eq!(*e.api.gets.lock().unwrap(), vec![format!("media:{path}")]);
    let (status, _, _) = proxy(&e, "GET", &path, Some("wrong"), eve_peer(), &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let other = path.replace(SID, "AC99999999999999999999999999999999");
    let (status, _, _) = proxy(&e, "GET", &other, Some(PROXY_KEY), eve_peer(), &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

/// One web request as `who`; status and JSON body.
async fn call(
    e: &Env,
    method: &str,
    uri: &str,
    who: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let token = sign_in(&e.s, &e.t, who).await;
    let req = Request::builder()
        .method(method)
        .uri(uri)
        .header("x-mandate", "1")
        .header(header::ORIGIN, api_support::WEB)
        .header(header::COOKIE, format!("mandate_session={token}"))
        .header("content-type", "application/json")
        .body(body.map_or(Body::empty(), |b| Body::from(b.to_string())))
        .unwrap();
    let res = e.web.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// Starts a link for `who`; the pending id and the code the fake Twilio was asked to text.
async fn start_link(e: &Env, who: &str, kind: &str, phone: &str) -> (String, String) {
    let (status, v) = call(
        e,
        "POST",
        &format!("/v1/channels/{kind}/link"),
        who,
        Some(json!({ "phone": phone })),
    )
    .await;
    assert_eq!(status, StatusCode::ACCEPTED, "{v}");
    let (_, form) = e.api.posts().last().unwrap().clone();
    assert_eq!(field(&form, "To"), Some(phone));
    assert_eq!(field(&form, "From"), Some(NUMBER));
    let text = field(&form, "Body").unwrap();
    let code: String = text.chars().filter(char::is_ascii_digit).take(6).collect();
    assert_eq!(code.len(), 6, "{text}");
    (v["pending"].as_str().unwrap().to_owned(), code)
}

async fn verify(e: &Env, who: &str, kind: &str, pending: &str, code: &str) -> (StatusCode, Value) {
    call(
        e,
        "POST",
        &format!("/v1/channels/{kind}/link/verify"),
        who,
        Some(json!({ "pending": pending, "code": code })),
    )
    .await
}

fn wrong(code: &str) -> String {
    format!("{:06}", (code.parse::<u32>().unwrap() + 1) % 1_000_000)
}

#[tokio::test]
#[ignore]
async fn a_phone_code_is_stored_hashed_single_use_and_expires() {
    let e = env().await;
    let phone = new_phone();
    let (pending, code) = start_link(&e, "bob", "whatsapp", &phone).await;
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let (stored, external): (Vec<u8>, String) =
        sqlx::query_as("select secret_hash, external_id from channel_links where id = $1::uuid")
            .bind(&pending)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    drop(tx);
    assert_eq!(external, phone);
    assert_eq!(stored.len(), 32);
    assert!(!String::from_utf8_lossy(&stored).contains(&code));
    // The right code links the phone and publishes the link in that transaction.
    assert_eq!(
        verify(&e, "bob", "whatsapp", &pending, &code).await.0,
        StatusCode::NO_CONTENT
    );
    let linked: Vec<Value> = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "channel_identity.linked.v1")
        .map(|(_, d)| d)
        .collect();
    assert!(
        linked.contains(&json!({ "member": "bob", "kind": "whatsapp" })),
        "{linked:?}"
    );
    // Single use.
    assert_eq!(
        verify(&e, "bob", "whatsapp", &pending, &code).await.0,
        StatusCode::BAD_REQUEST
    );
    // An expired code is refused.
    let (pending, code) = start_link(&e, "bob", "whatsapp", &new_phone()).await;
    api_support::admin_exec(
        "update channel_links set expires_at = now() - interval '1 second' where id = $1::uuid",
        &[&pending],
    )
    .await;
    assert_eq!(
        verify(&e, "bob", "whatsapp", &pending, &code).await.0,
        StatusCode::BAD_REQUEST
    );
    // Another member cannot spend Bob's code.
    let (pending, code) = start_link(&e, "ann", "whatsapp", &new_phone()).await;
    assert_eq!(
        verify(&e, "bob", "whatsapp", &pending, &code).await.0,
        StatusCode::BAD_REQUEST
    );
    // SMS is halted: its link routes are not found.
    assert_eq!(
        verify(&e, "ann", "sms", &pending, &code).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        verify(&e, "ann", "whatsapp", &pending, &code).await.0,
        StatusCode::NO_CONTENT
    );
}

#[tokio::test]
#[ignore]
async fn five_wrong_tries_spend_a_code_and_sends_are_rate_limited() {
    let e = env().await;
    let (pending, code) = start_link(&e, "bob", "whatsapp", &new_phone()).await;
    for _ in 0..5 {
        let (status, v) = verify(&e, "bob", "whatsapp", &pending, &wrong(&code)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(v["error"]["code"], "wrong_code");
    }
    // Spent: the right code no longer works.
    assert_eq!(
        verify(&e, "bob", "whatsapp", &pending, &code).await.0,
        StatusCode::BAD_REQUEST
    );
    // Two sends a minute per member; the third waits. Counts are set, not sent, before each check,
    // so a minute boundary passing mid-test can't reset them.
    let bob = format!("phone-link:{}:bob", e.t);
    set_minute(&bob, 1).await;
    start_link(&e, "bob", "whatsapp", &new_phone()).await;
    set_minute(&bob, 2).await;
    let (status, v) = call(
        &e,
        "POST",
        "/v1/channels/whatsapp/link",
        "bob",
        Some(json!({ "phone": new_phone() })),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{v}");
    // And two a minute per phone, whoever asks.
    add_member(&e.s, &e.t, "dee", "Dee", false).await;
    let phone = new_phone();
    let to = format!("phone-link-to:{phone}");
    set_minute(&to, 1).await;
    start_link(&e, "ann", "whatsapp", &phone).await;
    set_minute(&to, 2).await;
    let (status, _) = call(
        &e,
        "POST",
        "/v1/channels/whatsapp/link",
        "dee",
        Some(json!({ "phone": phone })),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
}

/// F18: with link codes off (SMS paused), a link start is refused and nothing is sent or counted.
#[tokio::test]
#[ignore]
async fn a_link_start_sends_nothing_while_link_codes_are_off() {
    set_day(&format!("phone-codes-account:{SID}"), 0).await;
    let mut cfg = config(None);
    cfg.link_codes = false;
    let e = env_with(cfg, fake_eve(200).await).await;
    let phone = new_phone();
    let (status, v) = call(
        &e,
        "POST",
        "/v1/channels/whatsapp/link",
        "bob",
        Some(json!({ "phone": phone })),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert_eq!(v["error"]["code"], "linking_paused", "{v}");
    assert!(e.api.posts().is_empty());
    assert_eq!(day(&format!("phone-codes:{phone}")).await, 0);
}

/// A link start refused with `code` that sends nothing.
async fn refused_start(e: &Env, who: &str, phone: &str, code: &str) {
    let before = e.api.posts().len();
    let (status, v) = call(
        e,
        "POST",
        "/v1/channels/whatsapp/link",
        who,
        Some(json!({ "phone": phone })),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{v}");
    assert_eq!(v["error"]["code"], code, "{v}");
    assert_eq!(e.api.posts().len(), before);
}

#[tokio::test]
#[ignore]
async fn a_phone_gets_at_most_its_daily_codes_whoever_asks() {
    let e = env().await;
    let phone = new_phone();
    set_day(&format!("phone-codes:{phone}"), PHONE_CODES_PER_DAY - 1).await;
    start_link(&e, "bob", "whatsapp", &phone).await;
    refused_start(&e, "ann", &phone, "daily_limit").await;
    // Another phone is not held back.
    start_link(&e, "ann", "whatsapp", &new_phone()).await;
}

#[tokio::test]
#[ignore]
async fn an_org_and_the_twilio_account_stop_sending_codes_at_their_daily_caps() {
    let e = env().await;
    set_day(
        &format!("phone-codes-org:{}", e.t.as_str()),
        ORG_CODES_PER_DAY - 1,
    )
    .await;
    start_link(&e, "bob", "whatsapp", &new_phone()).await;
    refused_start(&e, "ann", &new_phone(), "daily_limit").await;
    // The account's cap covers every org; a fresh fake account, built at runtime.
    let sid = format!("AC{}", Uuid::new_v4().simple());
    let mut cfg = config(None);
    cfg.account_sid = sid.clone();
    let e = env_with(cfg, fake_eve(200).await).await;
    set_day(
        &format!("phone-codes-account:{sid}"),
        ACCOUNT_CODES_PER_DAY - 1,
    )
    .await;
    start_link(&e, "bob", "whatsapp", &new_phone()).await;
    refused_start(&e, "ann", &new_phone(), "daily_limit").await;
}

#[tokio::test]
#[ignore]
async fn only_codes_twilio_accepts_count_against_the_org_and_the_account() {
    // A fresh fake account, so no other test's codes count against it.
    let sid = format!("AC{}", Uuid::new_v4().simple());
    let mut cfg = config(None);
    cfg.account_sid = sid.clone();
    let e = env_with(cfg, fake_eve(200).await).await;
    let org = format!("phone-codes-org:{}", e.t.as_str());
    let account = format!("phone-codes-account:{sid}");
    e.api.refuse.store(true, Ordering::SeqCst);
    let (status, v) = call(
        &e,
        "POST",
        "/v1/channels/whatsapp/link",
        "ann",
        Some(json!({ "phone": new_phone() })),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert_eq!((day(&org).await, day(&account).await), (0, 0));
    e.api.refuse.store(false, Ordering::SeqCst);
    start_link(&e, "ann", "whatsapp", &new_phone()).await;
    assert_eq!((day(&org).await, day(&account).await), (1, 1));
    // A send the account's cap refuses spends nothing of the org's.
    set_day(&account, ACCOUNT_CODES_PER_DAY).await;
    refused_start(&e, "bob", &new_phone(), "daily_limit").await;
    assert_eq!(
        (day(&org).await, day(&account).await),
        (1, ACCOUNT_CODES_PER_DAY)
    );
}

#[tokio::test]
#[ignore]
async fn wrong_codes_lock_a_phone_until_the_day_ends() {
    let e = env().await;
    add_member(&e.s, &e.t, "dee", "Dee", false).await;
    // Two codes spent by wrong tries lock the phone, across members.
    let phone = new_phone();
    assert_eq!(PHONE_FAILS_PER_DAY, 10);
    for _ in 0..2 {
        let (pending, code) = start_link(&e, "ann", "whatsapp", &phone).await;
        for _ in 0..5 {
            let (status, _) = verify(&e, "ann", "whatsapp", &pending, &wrong(&code)).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
        }
    }
    refused_start(&e, "dee", &phone, "phone_locked").await;
    // Once locked, even a pending code's right answer is refused.
    let phone = new_phone();
    set_day(&format!("phone-fails:{phone}"), PHONE_FAILS_PER_DAY - 1).await;
    let (pending, code) = start_link(&e, "bob", "whatsapp", &phone).await;
    assert_eq!(
        verify(&e, "bob", "whatsapp", &pending, &wrong(&code))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let (status, v) = verify(&e, "bob", "whatsapp", &pending, &code).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{v}");
    assert_eq!(v["error"]["code"], "phone_locked");
    refused_start(&e, "dee", &phone, "phone_locked").await;
}

#[tokio::test]
#[ignore]
async fn a_phone_links_to_one_member_and_taken_shows_only_after_the_code() {
    let e = env().await;
    // Ann's WhatsApp number is hers: Bob can be sent a code for it, but proving it says taken.
    let (pending, code) = start_link(&e, "bob", "whatsapp", &e.ann).await;
    let (status, v) = verify(&e, "bob", "whatsapp", &pending, &wrong(&code)).await;
    assert_eq!(
        (status, v["error"]["code"].as_str()),
        (StatusCode::BAD_REQUEST, Some("wrong_code"))
    );
    let (status, v) = verify(&e, "bob", "whatsapp", &pending, &code).await;
    assert_eq!(
        (status, v["error"]["code"].as_str()),
        (StatusCode::CONFLICT, Some("taken"))
    );
    // The code is spent either way.
    assert_eq!(
        verify(&e, "bob", "whatsapp", &pending, &code).await.0,
        StatusCode::BAD_REQUEST
    );
    // Bad numbers and an org without the channel.
    for bad in ["5551234567", "+0123", "+1 555 123 4567"] {
        let (status, _) = call(
            &e,
            "POST",
            "/v1/channels/whatsapp/link",
            "ann",
            Some(json!({ "phone": bad })),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{bad}");
    }
    let (status, _) = call(
        &e,
        "POST",
        "/v1/channels/slack2/link",
        "ann",
        Some(json!({ "phone": new_phone() })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let mut tx = e.s.begin(&e.t).await.unwrap();
    sqlx::query("update channel_installations set disabled_at = now() where kind = 'whatsapp'")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let (status, v) = call(
        &e,
        "POST",
        "/v1/channels/whatsapp/link",
        "ann",
        Some(json!({ "phone": new_phone() })),
    )
    .await;
    assert_eq!(
        (status, v["error"]["code"].as_str()),
        (StatusCode::CONFLICT, Some("not_installed"))
    );
}

#[tokio::test]
#[ignore]
async fn unlinking_a_phone_publishes_its_event_and_stops_the_gateway_at_once() {
    let e = env().await;
    let (status, _) = call(
        &e,
        "DELETE",
        "/v1/channels/identities/whatsapp",
        "bob",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let unlinked: Vec<Value> = outbox(&e.s, &e.t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "channel_identity.unlinked.v1")
        .map(|(_, d)| d)
        .collect();
    assert_eq!(
        unlinked,
        vec![
            json!({ "member": "bob", "kind": "whatsapp", "actor": { "kind": "member", "id": "bob" } })
        ]
    );
    // Bob's phone is now a stranger's: prompted, never forwarded.
    let m = whatsapp(&e.bob, "hi", &msg_sid());
    let (status, _, body) = webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("<Message>"));
    assert!(e.forwarded().is_empty());
}

/// eve's message is refused as having no live thread.
async fn refused_as_unbound(e: &Env, f: &[(&str, &str)]) {
    let (status, _, body) = proxy(e, "POST", &messages(), Some(PROXY_KEY), eve_peer(), f).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(String::from_utf8_lossy(&body).contains("mandate_channel_not_bound"));
}

/// ORY-287: a number Ann unlinked and Bob then linked (a recycled number) starts Bob's own
/// thread. Bob never joins, reads or receives Ann's conversation.
#[tokio::test]
#[ignore]
async fn a_relinked_phone_starts_its_new_owners_thread_and_never_reaches_the_last_ones() {
    let e = env().await;
    personal_agent(&e.s, &e.t, "bob-bot", "bob").await;
    let theirs = session_id();
    let anns = converse(&e, &e.ann, &theirs).await;
    let (_, first) = last_forward(&e);
    let (status, _) = call(
        &e,
        "DELETE",
        "/v1/channels/identities/whatsapp",
        "ann",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    link_phone(&e.s, &e.t, "bob", ChannelKind::Whatsapp, &e.ann).await;
    // A late reply from Ann's session never reaches the number's new owner.
    let to = format!("whatsapp:{}", e.ann);
    let f = [("To", to.as_str()), ("Body", "your answer")];
    refused_as_unbound(&e, &f).await;
    // Bob's message starts his own thread, with his own agent and no conversation.
    let m = whatsapp(&e.ann, "hello", &msg_sid());
    assert_eq!(
        webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await.0,
        StatusCode::OK
    );
    let (token, a) = last_forward(&e);
    assert_eq!(a.speaker().unwrap().as_str(), "bob");
    assert_eq!(a.agent.as_str(), "bob-bot");
    assert_ne!(a.thread, first.thread);
    assert_eq!(a.conversation, None);
    // eve's session on the number is still Ann's: Bob's turn in it is refused, so he never
    // becomes a participant who could read her conversation.
    let res = report(&e, &token, &e.ann, "turn.started", &theirs).await;
    assert!(matches!(res, Err(Refusal::Conflict)), "{res:?}");
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let joined: bool = sqlx::query_scalar(
        "select exists (select 1 from conversation_turns where conversation = $1 and member = 'bob')",
    )
    .bind(anns)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    drop(tx);
    assert!(!joined);
    refused_as_unbound(&e, &f).await;
    assert!(e.api.posts().is_empty());
    // A fresh session on his thread is his own conversation, and eve reaches him there.
    let v = report(&e, &token, &e.ann, "session.started", &session_id())
        .await
        .unwrap();
    let bobs = Uuid::parse_str(v["conversation"].as_str().unwrap()).unwrap();
    assert_ne!(bobs, anns);
    let mut tx = e.s.begin(&e.t).await.unwrap();
    let owner: String = sqlx::query_scalar("select member from conversations where id = $1")
        .bind(bobs)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    drop(tx);
    assert_eq!(owner, "bob");
    let (status, _, _) = proxy(&e, "POST", &messages(), Some(PROXY_KEY), eve_peer(), &f).await;
    assert_eq!(status, StatusCode::CREATED);
}

/// Relinking your own number keeps your thread and its conversation.
#[tokio::test]
#[ignore]
async fn relinking_your_own_phone_keeps_your_thread_and_conversation() {
    let e = env().await;
    let session = session_id();
    let anns = converse(&e, &e.ann, &session).await;
    let (_, first) = last_forward(&e);
    let (status, _) = call(
        &e,
        "DELETE",
        "/v1/channels/identities/whatsapp",
        "ann",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    link_phone(&e.s, &e.t, "ann", ChannelKind::Whatsapp, &e.ann).await;
    let m = whatsapp(&e.ann, "back", &msg_sid());
    assert_eq!(
        webhook(&e, &pairs(&m), Some(AUTH_TOKEN)).await.0,
        StatusCode::OK
    );
    let (token, a) = last_forward(&e);
    assert_eq!(a.speaker().unwrap().as_str(), "ann");
    assert_eq!(a.thread, first.thread);
    assert_eq!(a.conversation, Some(anns));
    let v = report(&e, &token, &e.ann, "turn.started", &session)
        .await
        .unwrap();
    assert_eq!(v["conversation"], json!(anns));
}

#[tokio::test]
#[ignore]
async fn the_channel_list_names_only_the_last_four_digits_of_the_callers_own_phone() {
    let e = env().await;
    let ending = |phone: &str| phone[phone.len() - 4..].to_owned();
    let kind = |v: &Value, k: &str| {
        v["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["kind"] == k)
            .unwrap()
            .clone()
    };
    for (who, phone) in [("ann", &e.ann), ("bob", &e.bob)] {
        let (status, v) = call(&e, "GET", "/v1/channels", who, None).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        assert_eq!(kind(&v, "whatsapp")["ending"], ending(phone), "{v}");
        // Never a full number, the caller's or anyone else's.
        let text = v.to_string();
        for full in [&e.ann, &e.bob] {
            assert!(!text.contains(full.as_str()), "{text}");
            assert!(!text.contains(full.trim_start_matches('+')), "{text}");
        }
        // Slack is no phone.
        assert!(kind(&v, "slack").get("ending").is_none(), "{v}");
    }
    let (_, ann) = call(&e, "GET", "/v1/channels", "ann", None).await;
    assert_eq!(kind(&ann, "sms")["ending"], ending(&e.ann), "{ann}");
    // Bob linked no SMS number, so there is nothing to name.
    let (_, bob) = call(&e, "GET", "/v1/channels", "bob", None).await;
    assert_eq!(kind(&bob, "sms")["linked"], false, "{bob}");
    assert!(kind(&bob, "sms").get("ending").is_none(), "{bob}");
}

// ---- cards (no database) ----

fn installation(kind: ChannelKind) -> Installation {
    Installation {
        tenant: TenantId::parse("acme").unwrap(),
        id: Uuid::nil(),
        kind,
        external_id: None,
        agent: None,
    }
}

fn card(state: CardState, buttons: bool) -> Card {
    Card {
        approval: Uuid::nil(),
        state,
        requester: "Ana".into(),
        agent: "Ops".into(),
        detail: Some(CardDetail {
            tool: "web.submit_form".into(),
            args_summary: "{\"to\":\"x\"}".into(),
            masked: false,
        }),
        expires_at: OffsetDateTime::now_utc(),
        open_url: Url::parse("https://app.example/approvals/1").unwrap(),
        buttons: match buttons {
            true => vec![
                Button {
                    decision: Decision::Approved,
                    token: "d1.yes".into(),
                },
                Button {
                    decision: Decision::Denied,
                    token: "d1.no".into(),
                },
            ],
            false => vec![],
        },
    }
}

fn direct(kind: ChannelKind, phone: &str) -> Destination {
    Destination::Direct {
        to: ExternalUser {
            kind,
            id: ExternalId::parse(phone).unwrap(),
        },
    }
}

fn deliver(t: &Arc<Twilio>, kind: ChannelKind) -> Arc<dyn mandate::channels::Deliver> {
    t.delivers().into_iter().find(|d| d.kind() == kind).unwrap()
}

#[tokio::test]
async fn whatsapp_cards_carry_tokens_only_as_quick_replies_and_no_sms_cards_go_out() {
    let api = Arc::new(FakeTwilio::default());
    let t = Twilio::new(
        config(Some("HX0123456789abcdef0123456789abcdef")),
        Secret::new(AUTH_TOKEN.into()),
        api.clone(),
    );
    let wa = deliver(&t, ChannelKind::Whatsapp);
    let pending = card(CardState::Pending, true);
    let r = wa
        .post(
            &installation(ChannelKind::Whatsapp),
            &direct(ChannelKind::Whatsapp, "+15552223333"),
            &pending,
        )
        .await
        .unwrap();
    assert!(r.as_str().starts_with("SM"));
    let (path, f) = api.posts()[0].clone();
    assert_eq!(path, messages());
    assert_eq!(field(&f, "To"), Some("whatsapp:+15552223333"));
    assert_eq!(field(&f, "From"), Some("whatsapp:+15550001111"));
    assert_eq!(
        field(&f, "ContentSid"),
        Some("HX0123456789abcdef0123456789abcdef")
    );
    assert!(field(&f, "Body").is_none());
    let vars: Value = serde_json::from_str(field(&f, "ContentVariables").unwrap()).unwrap();
    assert_eq!(vars["4"], "d1.yes");
    assert_eq!(vars["5"], "d1.no");
    assert!(vars["3"].as_str().unwrap().contains("web.submit_form"));
    // SMS is halted (PR 56 review finding 4): no SMS cards go out.
    assert!(t.delivers().iter().all(|d| d.kind() != ChannelKind::Sms));
    // A thread card goes to the thread's phone; another kind's address is refused.
    let thread = Destination::Thread {
        thread: mandate::channels::ThreadKey::parse(
            "whatsapp:whatsapp:+15552223333:whatsapp:+15550001111",
        )
        .unwrap(),
        space: mandate::ids::SpaceId::parse("sp-0123456789abcdef0123456789abcdef").unwrap(),
    };
    wa.post(
        &installation(ChannelKind::Whatsapp),
        &thread,
        &card(CardState::Pending, false),
    )
    .await
    .unwrap();
    assert_eq!(
        field(&api.posts()[1].1, "To"),
        Some("whatsapp:+15552223333")
    );
    assert!(
        wa.post(
            &installation(ChannelKind::Whatsapp),
            &direct(ChannelKind::Sms, "+15552223333"),
            &pending
        )
        .await
        .is_err()
    );
    // Without the template, WhatsApp falls back to text and the link.
    let plain = Twilio::new(config(None), Secret::new(AUTH_TOKEN.into()), api.clone());
    deliver(&plain, ChannelKind::Whatsapp)
        .post(
            &installation(ChannelKind::Whatsapp),
            &direct(ChannelKind::Whatsapp, "+15552223333"),
            &pending,
        )
        .await
        .unwrap();
    let f = api.posts()[2].1.clone();
    assert!(field(&f, "ContentSid").is_none());
    assert!(!field(&f, "Body").unwrap().contains("d1."));
}

#[tokio::test]
async fn a_decided_card_follows_as_a_message_to_the_same_phone() {
    let api = Arc::new(FakeTwilio::default());
    *api.to.lock().unwrap() = "whatsapp:+15552223333".into();
    let t = Twilio::new(config(None), Secret::new(AUTH_TOKEN.into()), api.clone());
    let wa = deliver(&t, ChannelKind::Whatsapp);
    let msg = MessageRef::parse("SM0123456789abcdef0123456789abcdef").unwrap();
    let done = card(
        CardState::Approved {
            by: "Bo".into(),
            via: ChannelKind::Slack,
        },
        false,
    );
    wa.update(&installation(ChannelKind::Whatsapp), &msg, &done)
        .await
        .unwrap();
    assert_eq!(
        *api.gets.lock().unwrap(),
        vec![format!(
            "2010-04-01/Accounts/{SID}/Messages/SM0123456789abcdef0123456789abcdef.json"
        )]
    );
    let f = api.posts()[0].1.clone();
    assert_eq!(field(&f, "To"), Some("whatsapp:+15552223333"));
    assert_eq!(
        field(&f, "Body"),
        Some("Ana's request to Ops: Approved by Bo on Slack.")
    );
    // A message sid that is not one is never fetched.
    let bad = MessageRef::parse("C1:1700.0001").unwrap();
    assert!(
        wa.update(&installation(ChannelKind::Whatsapp), &bad, &done)
            .await
            .is_err()
    );
}
