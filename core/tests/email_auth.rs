//! Auth and invitation emails from WorkOS's events. Live: need DATABASE_URL (a superuser),
//! `--ignored`.
mod common;
use async_trait::async_trait;
use common::{admin_pool, app_store};
use mandate::api::ratelimit;
use mandate::email::auth::{
    ALL_PER_HOUR, AuthMail, AuthSource, Body, Message, PER_ADDRESS_PER_HOUR, TEMPLATES,
    WorkosEvent, sign_up_code_hash,
};
use mandate::email::templates::Templates;
use mandate::email::{Mail, MailError, Mailer, Names, address_hash};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use uuid::Uuid;

/// The cursor is one row for the whole database, so these tests take turns.
static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The hourly count of auth emails to everyone, as the core keys it in `rate_limits`.
const ALL_KEY: &str = "auth-email-all";

#[derive(Default)]
struct Outbox {
    sent: Mutex<Vec<Mail>>,
    refuse: Mutex<usize>,
    reject: Mutex<Vec<String>>,
}

#[async_trait]
impl Mailer for Outbox {
    async fn send(&self, mail: &Mail) -> Result<(), MailError> {
        if self.reject.lock().unwrap().contains(&mail.to) {
            return Err(MailError::Rejected("MessageRejected".into()));
        }
        let mut refuse = self.refuse.lock().unwrap();
        if *refuse > 0 {
            *refuse -= 1;
            return Err(MailError::Retryable("TooManyRequestsException".into()));
        }
        self.sent.lock().unwrap().push(mail.clone());
        Ok(())
    }
}

impl Outbox {
    fn to(&self) -> Vec<String> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .map(|m| m.to.clone())
            .collect()
    }
}

struct Acme;

#[async_trait]
impl Names for Acme {
    async fn organization(&self, _: &str) -> Result<String, MailError> {
        Ok("Acme & Co".into())
    }

    async fn person(&self, workos_user: &str) -> Option<String> {
        (workos_user == "user_eve").then(|| "Eve Ito".to_owned())
    }
}

/// One stored object per event: (event, email, minutes until it expires, body).
type Stored = (WorkosEvent, String, i64, fn() -> Body);

/// WorkOS as the loop sees it: events after a cursor, and each event's object.
struct Fake {
    stored: Vec<Stored>,
    /// Every `since` the loop asked with (only when it had no cursor).
    since: Mutex<Vec<OffsetDateTime>>,
}

#[async_trait]
impl AuthSource for Fake {
    async fn events(
        &self,
        after: Option<&str>,
        since: OffsetDateTime,
    ) -> Result<Vec<WorkosEvent>, MailError> {
        if after.is_none() {
            self.since.lock().unwrap().push(since);
        }
        Ok(self
            .stored
            .iter()
            .map(|(e, ..)| e.clone())
            .filter(|e| after.is_none_or(|a| e.id.as_str() > a))
            .collect())
    }

    async fn message(&self, event: &WorkosEvent) -> Result<Option<Message>, MailError> {
        Ok(self
            .stored
            .iter()
            .find(|(e, ..)| e == event)
            .map(|(_, email, minutes, body)| Message {
                email: email.clone(),
                expires_at: OffsetDateTime::now_utc() + time::Duration::minutes(*minutes),
                body: body(),
            }))
    }
}

/// A unique run prefix, so event ids from earlier runs never collide; ids sort by `n`.
fn ev(run: &str, n: u32, kind: &str) -> WorkosEvent {
    WorkosEvent {
        id: format!("event_{run}_{n:03}"),
        kind: kind.into(),
        object: format!("obj_{run}_{n}"),
    }
}

/// Templates with every placeholder each real one uses, in each part.
fn templates() -> Arc<Templates> {
    let dir = tempfile::tempdir().unwrap();
    let mut manifest = serde_json::Map::new();
    for (name, placeholders) in TEMPLATES {
        let all: Vec<String> = placeholders
            .iter()
            .map(|p| format!("{{{{{p}}}}}"))
            .collect();
        let all = all.join("|");
        manifest.insert(
            (*name).into(),
            json!({"subject": format!("{name}: {all}"), "placeholders": placeholders}),
        );
        std::fs::write(
            dir.path().join(format!("{name}.html")),
            format!("<p>{all}</p>"),
        )
        .unwrap();
        std::fs::write(dir.path().join(format!("{name}.txt")), &all).unwrap();
    }
    std::fs::write(
        dir.path().join("manifest.json"),
        serde_json::Value::Object(manifest).to_string(),
    )
    .unwrap();
    Arc::new(Templates::load(dir.path(), TEMPLATES).unwrap())
}

/// The real built emails (`cd emails && npm run build`) fill with what the loop provides.
#[test]
fn the_built_auth_templates_load_when_present() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../emails/dist");
    if !dir.join("manifest.json").exists() {
        eprintln!("emails/dist not built: skipped");
        return;
    }
    let t = Templates::load(&dir, TEMPLATES).unwrap();
    for (name, placeholders) in TEMPLATES {
        let values: Vec<(&str, &str)> = placeholders.iter().map(|n| (*n, "x")).collect();
        let filled = t.get(name).unwrap().fill(&values).unwrap();
        assert!(
            !filled.html.contains("{{") && !filled.text.contains("{{"),
            "{name}"
        );
    }
}

struct Rig {
    loop_: AuthMail,
    mail: Arc<Outbox>,
    fake: Arc<Fake>,
}

async fn rig(stored: Vec<Stored>) -> Rig {
    let store = app_store().await;
    // A fresh stream for each test: no cursor yet.
    sqlx::query("delete from auth_email_cursor")
        .execute(&admin_pool().await)
        .await
        .unwrap();
    // Fresh budgets, so earlier runs this hour or day don't use them up.
    let mut keys = vec![
        Sha256::digest(ALL_KEY.as_bytes()).to_vec(),
        Sha256::digest(b"auth-email-ceiling-alert").to_vec(),
    ];
    for (_, to, ..) in &stored {
        let to = to.trim().to_lowercase();
        for k in [
            format!("auth-email-hour:{to}"),
            format!("auth-email-day:{to}"),
        ] {
            keys.push(Sha256::digest(k.as_bytes()).to_vec());
        }
    }
    sqlx::query("delete from rate_limits where key = any($1)")
        .bind(&keys)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    let mail = Arc::new(Outbox::default());
    let fake = Arc::new(Fake {
        stored,
        since: Mutex::default(),
    });
    let loop_ = AuthMail::new(
        store,
        templates(),
        mail.clone(),
        Arc::new(Acme),
        fake.clone(),
        "https://app.example.com/",
    );
    Rig { loop_, mail, fake }
}

async fn cursor() -> Option<String> {
    sqlx::query_scalar("select after from auth_email_cursor")
        .fetch_optional(&admin_pool().await)
        .await
        .unwrap()
}

fn run_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..12].to_owned()
}

#[tokio::test]
#[ignore]
async fn each_event_sends_its_email_with_ids_only_tags() {
    let _turn = TURN.lock().await;
    let r = run_id();
    let rig = rig(vec![
        (
            ev(&r, 1, "magic_auth.created"),
            "a@acme.com".into(),
            10,
            || Body::Code("123456".into()),
        ),
        (
            ev(&r, 2, "email_verification.created"),
            "b@acme.com".into(),
            10,
            || Body::Code("654321".into()),
        ),
        (
            ev(&r, 3, "password_reset.created"),
            "c@acme.com".into(),
            30,
            || Body::Reset("tok/en+1".into()),
        ),
        (
            ev(&r, 4, "invitation.created"),
            "d@acme.com".into(),
            60 * 24 * 7,
            || Body::Invitation {
                token: "inv1".into(),
                organization: Some("org_1".into()),
                inviter: Some("user_eve".into()),
                pending: true,
            },
        ),
        (
            ev(&r, 5, "invitation.resent"),
            "e@acme.com".into(),
            60,
            || Body::Invitation {
                token: "inv2".into(),
                organization: Some("org_1".into()),
                inviter: None,
                pending: true,
            },
        ),
    ])
    .await;
    let now = OffsetDateTime::now_utc();
    assert_eq!(rig.loop_.run_once(now).await.unwrap(), 5);
    let sent = rig.mail.sent.lock().unwrap().clone();
    assert_eq!(
        rig.mail.to(),
        [
            "a@acme.com",
            "b@acme.com",
            "c@acme.com",
            "d@acme.com",
            "e@acme.com"
        ]
    );
    assert_eq!(sent[0].text, "a@acme.com|123456|10 minutes");
    assert!(sent[0].subject.starts_with("sign-in-code:"));
    assert_eq!(sent[1].text, "b@acme.com|654321|10 minutes");
    assert!(sent[1].subject.starts_with("verify-email:"));
    // The token is query-encoded, and the link points into the app.
    assert_eq!(
        sent[2].text,
        "c@acme.com|https://app.example.com/reset-password?token=tok%2Fen%2B1|30 minutes"
    );
    assert_eq!(
        sent[3].text,
        "d@acme.com|Eve Ito|Acme & Co|https://app.example.com/invite?token=inv1|7 days"
    );
    assert!(sent[3].html.contains("Acme &amp; Co"));
    // From the WorkOS dashboard: no inviter.
    assert!(sent[4].text.starts_with("e@acme.com|A teammate|"));
    for m in &sent {
        let keys: Vec<&str> = m.tags.iter().map(|(k, _)| *k).collect();
        assert_eq!(keys, ["template", "event"]);
        for (_, v) in &m.tags {
            for secret in ["@", "123456", "654321", "tok", "inv1", "inv2"] {
                assert!(!v.contains(secret), "{v}");
            }
        }
    }
    assert_eq!(cursor().await, Some(format!("event_{r}_005")));
}

#[tokio::test]
#[ignore]
async fn an_email_is_never_sent_twice_even_from_the_start_again() {
    let _turn = TURN.lock().await;
    let r = run_id();
    let rig = rig(vec![(
        ev(&r, 1, "magic_auth.created"),
        "a@acme.com".into(),
        10,
        || Body::Code("111111".into()),
    )])
    .await;
    let now = OffsetDateTime::now_utc();
    assert_eq!(rig.loop_.run_once(now).await.unwrap(), 1);
    // Nothing new after the cursor.
    assert_eq!(rig.loop_.run_once(now).await.unwrap(), 0);
    // A lost cursor replays the event, and its claim stops the second send.
    sqlx::query("delete from auth_email_cursor")
        .execute(&admin_pool().await)
        .await
        .unwrap();
    assert_eq!(rig.loop_.run_once(now).await.unwrap(), 0);
    assert_eq!(rig.mail.to(), ["a@acme.com"]);
}

#[tokio::test]
#[ignore]
async fn expired_withdrawn_and_suppressed_are_skipped_and_passed() {
    let _turn = TURN.lock().await;
    let r = run_id();
    let suppressed = format!("bounced-{r}@acme.com");
    sqlx::query(
        "insert into email_suppressions (address_hash, reason) values ($1, 'bounce') \
         on conflict do nothing",
    )
    .bind(address_hash(&suppressed))
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let rig = rig(vec![
        // Read too late: the code has expired.
        (
            ev(&r, 1, "magic_auth.created"),
            "a@acme.com".into(),
            -1,
            || Body::Code("1".into()),
        ),
        (
            ev(&r, 2, "invitation.created"),
            "b@acme.com".into(),
            60,
            || Body::Invitation {
                token: "t".into(),
                organization: Some("org_1".into()),
                inviter: None,
                pending: false,
            },
        ),
        (
            ev(&r, 3, "password_reset.created"),
            suppressed.clone(),
            30,
            || Body::Reset("t".into()),
        ),
        // An invitation to no organization: Mandate has no use for it.
        (
            ev(&r, 4, "invitation.created"),
            "c@acme.com".into(),
            60,
            || Body::Invitation {
                token: "t".into(),
                organization: None,
                inviter: None,
                pending: true,
            },
        ),
        (
            ev(&r, 5, "magic_auth.created"),
            "d@acme.com".into(),
            10,
            || Body::Code("2".into()),
        ),
    ])
    .await;
    assert_eq!(
        rig.loop_.run_once(OffsetDateTime::now_utc()).await.unwrap(),
        1
    );
    assert_eq!(rig.mail.to(), ["d@acme.com"]);
    assert_eq!(cursor().await, Some(format!("event_{r}_005")));
}

#[tokio::test]
#[ignore]
async fn a_throttled_send_stops_the_round_and_is_retried() {
    let _turn = TURN.lock().await;
    let r = run_id();
    let rig = rig(vec![
        (
            ev(&r, 1, "magic_auth.created"),
            "a@acme.com".into(),
            10,
            || Body::Code("1".into()),
        ),
        (
            ev(&r, 2, "magic_auth.created"),
            "b@acme.com".into(),
            10,
            || Body::Code("2".into()),
        ),
    ])
    .await;
    *rig.mail.refuse.lock().unwrap() = 1;
    let now = OffsetDateTime::now_utc();
    assert!(rig.loop_.run_once(now).await.is_err());
    // Nothing passed: the first event stays ahead of the cursor, with its claim released.
    assert_eq!(cursor().await, None);
    assert_eq!(rig.loop_.run_once(now).await.unwrap(), 2);
    assert_eq!(rig.mail.to(), ["a@acme.com", "b@acme.com"]);
}

#[tokio::test]
#[ignore]
async fn a_rejected_address_keeps_its_claim_and_the_others_go_on() {
    let _turn = TURN.lock().await;
    let r = run_id();
    let rig = rig(vec![
        (
            ev(&r, 1, "magic_auth.created"),
            "bad@acme.com".into(),
            10,
            || Body::Code("1".into()),
        ),
        (
            ev(&r, 2, "magic_auth.created"),
            "b@acme.com".into(),
            10,
            || Body::Code("2".into()),
        ),
    ])
    .await;
    rig.mail.reject.lock().unwrap().push("bad@acme.com".into());
    let now = OffsetDateTime::now_utc();
    assert_eq!(rig.loop_.run_once(now).await.unwrap(), 1);
    assert_eq!(rig.mail.to(), ["b@acme.com"]);
    // Replayed from the start: the rejected one is not tried again.
    sqlx::query("delete from auth_email_cursor")
        .execute(&admin_pool().await)
        .await
        .unwrap();
    rig.mail.reject.lock().unwrap().clear();
    assert_eq!(rig.loop_.run_once(now).await.unwrap(), 0);
}

#[tokio::test]
#[ignore]
async fn the_first_run_looks_back_only_minutes() {
    let _turn = TURN.lock().await;
    let rig = rig(vec![]).await;
    let now = OffsetDateTime::now_utc();
    rig.loop_.run_once(now).await.unwrap();
    assert_eq!(
        *rig.fake.since.lock().unwrap(),
        [now - time::Duration::minutes(2)]
    );
}

/// A sign-up waiting for its code, as `/v1/auth/sign-up` leaves it, expiring in `minutes`. Every
/// other sign-up is cleared first, so the loop sends only this test's.
async fn waiting_sign_up(email: &str, minutes: i64) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "insert into sign_ups (id, email, name, org_name, expires_at) \
         values ($1, $2, 'Ann Lee', 'Acme', now() + make_interval(mins => $3))",
    )
    .bind(id)
    .bind(email)
    .bind(minutes as i32)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    id
}

async fn clear_sign_ups() {
    sqlx::query("delete from sign_ups")
        .execute(&admin_pool().await)
        .await
        .unwrap();
}

/// `(code_hash, sent)` of a sign-up.
async fn sign_up_state(id: Uuid) -> (Option<Vec<u8>>, bool) {
    sqlx::query_as("select code_hash, sent_at is not null from sign_ups where id = $1")
        .bind(id)
        .fetch_one(&admin_pool().await)
        .await
        .unwrap()
}

/// Sets `key`'s count for this clock hour and the next, as the hourly budgets window it, so an hour
/// passing mid-test finds the same count.
async fn set_hour(key: &str, count: i32) {
    let t = OffsetDateTime::now_utc().unix_timestamp();
    let start = t - t.rem_euclid(3600);
    for w in [start, start + 3600] {
        sqlx::query(
            "insert into rate_limits (key, window_start, count) values ($1, $2, $3) \
             on conflict (key, window_start) do update set count = excluded.count",
        )
        .bind(Sha256::digest(key.as_bytes()).as_slice())
        .bind(OffsetDateTime::from_unix_timestamp(w).unwrap())
        .bind(count)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    }
}

fn code(r: &str, n: u32, to: &str) -> Stored {
    (ev(r, n, "magic_auth.created"), to.into(), 10, || {
        Body::Code("1".into())
    })
}

#[tokio::test]
#[ignore]
async fn one_address_gets_at_most_its_hourly_budget() {
    let _turn = TURN.lock().await;
    let r = run_id();
    let bombed = format!("bombed-{r}@acme.com");
    let mut stored: Vec<Stored> = (1..=PER_ADDRESS_PER_HOUR as u32 + 2)
        .map(|n| code(&r, n, &bombed))
        .collect();
    // However it is typed.
    stored.push(code(&r, 50, &format!(" BOMBED-{r}@acme.com")));
    stored.push(code(&r, 51, &format!("other-{r}@acme.com")));
    let rig = rig(stored).await;
    let now = OffsetDateTime::now_utc();
    assert_eq!(
        rig.loop_.run_once(now).await.unwrap(),
        PER_ADDRESS_PER_HOUR as usize + 1
    );
    let to = rig.mail.to();
    assert_eq!(
        to.iter().filter(|t| **t == bombed).count(),
        PER_ADDRESS_PER_HOUR as usize
    );
    assert_eq!(to.last().unwrap(), &format!("other-{r}@acme.com"));
    // The skipped ones are passed, not retried.
    assert_eq!(cursor().await, Some(format!("event_{r}_051")));
}

/// The hourly count of `key`, without adding one.
async fn hour(key: &str) -> i32 {
    ratelimit::window_count(&app_store().await, key, 3600, OffsetDateTime::now_utc())
        .await
        .unwrap()
}

/// The code a filled test template carries (`{{email}}|{{code}}|{{expires_in}}`).
fn code_in(mail: &Mail) -> String {
    mail.text.split('|').nth(1).unwrap().to_owned()
}

#[tokio::test]
#[ignore]
async fn a_sign_up_code_is_sent_once_and_only_its_hash_is_kept() {
    let _turn = TURN.lock().await;
    clear_sign_ups().await;
    let rig = rig(vec![]).await;
    let email = format!("new-{}@acme.com", run_id());
    let id = waiting_sign_up(&email, 10).await;
    let now = OffsetDateTime::now_utc();
    assert_eq!(rig.loop_.send_sign_up_codes(now).await.unwrap(), 1);
    let sent = rig.mail.sent.lock().unwrap().clone();
    assert_eq!(rig.mail.to(), [email.as_str()]);
    let code = code_in(&sent[0]);
    assert!(
        code.len() == 6 && code.chars().all(|c| c.is_ascii_digit()),
        "{code}"
    );
    assert!(sent[0].subject.starts_with("verify-email: "));
    assert_eq!(
        sent[0].tags,
        [
            ("template", "verify_email".to_owned()),
            ("sign_up", id.to_string())
        ]
    );
    // Only the code's hash is kept.
    let (hash, was_sent) = sign_up_state(id).await;
    assert!(was_sent);
    assert_eq!(
        hash.as_deref(),
        Some(sign_up_code_hash(id, &code).as_slice())
    );
    // Sent once.
    assert_eq!(rig.loop_.send_sign_up_codes(now).await.unwrap(), 0);
    // Resend queues it again, and a new code replaces the hash.
    sqlx::query("update sign_ups set sent_at = null where id = $1")
        .bind(id)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    assert_eq!(rig.loop_.send_sign_up_codes(now).await.unwrap(), 1);
    let again = code_in(&rig.mail.sent.lock().unwrap()[1]);
    assert_eq!(
        sign_up_state(id).await.0.as_deref(),
        Some(sign_up_code_hash(id, &again).as_slice())
    );
}

#[tokio::test]
#[ignore]
async fn a_throttled_sign_up_code_is_sent_next_round() {
    let _turn = TURN.lock().await;
    clear_sign_ups().await;
    let rig = rig(vec![]).await;
    let email = format!("new-{}@acme.com", run_id());
    let id = waiting_sign_up(&email, 10).await;
    *rig.mail.refuse.lock().unwrap() = 1;
    let now = OffsetDateTime::now_utc();
    assert!(rig.loop_.send_sign_up_codes(now).await.is_err());
    assert!(rig.mail.to().is_empty());
    assert!(!sign_up_state(id).await.1, "released");
    assert_eq!(rig.loop_.send_sign_up_codes(now).await.unwrap(), 1);
    assert_eq!(rig.mail.to(), [email]);
}

#[tokio::test]
#[ignore]
async fn expired_and_suppressed_sign_ups_get_no_code() {
    let _turn = TURN.lock().await;
    clear_sign_ups().await;
    let rig = rig(vec![]).await;
    let r = run_id();
    let suppressed = format!("bounced-{r}@acme.com");
    sqlx::query(
        "insert into email_suppressions (address_hash, reason) values ($1, 'bounce') \
         on conflict do nothing",
    )
    .bind(address_hash(&suppressed))
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let expired = waiting_sign_up(&format!("late-{r}@acme.com"), -1).await;
    let barred = waiting_sign_up(&suppressed, 10).await;
    let now = OffsetDateTime::now_utc();
    assert_eq!(rig.loop_.send_sign_up_codes(now).await.unwrap(), 0);
    assert!(rig.mail.to().is_empty());
    assert!(!sign_up_state(expired).await.1);
    // The suppressed one is passed for good, not tried every round.
    assert!(sign_up_state(barred).await.1);
}

/// A throttled send that is retried counts once, when it is sent, so throttling can't spend an
/// address's budget and drop its code.
#[tokio::test]
#[ignore]
async fn a_retried_send_counts_against_the_budget_once() {
    let _turn = TURN.lock().await;
    let r = run_id();
    let to = format!("retried-{r}@acme.com");
    let rig = rig(vec![code(&r, 1, &to)]).await;
    let tries = PER_ADDRESS_PER_HOUR as usize + 2;
    *rig.mail.refuse.lock().unwrap() = tries;
    let now = OffsetDateTime::now_utc();
    for _ in 0..tries {
        assert!(rig.loop_.run_once(now).await.is_err());
    }
    assert_eq!(rig.loop_.run_once(now).await.unwrap(), 1);
    assert_eq!(rig.mail.to(), std::slice::from_ref(&to));
    assert_eq!(hour(&format!("auth-email-hour:{to}")).await, 1);
}

#[tokio::test]
#[ignore]
async fn auth_emails_stop_for_everyone_past_the_hourly_ceiling() {
    let _turn = TURN.lock().await;
    let r = run_id();
    let rig = rig(vec![
        code(&r, 1, &format!("a-{r}@acme.com")),
        code(&r, 2, &format!("b-{r}@acme.com")),
    ])
    .await;
    set_hour(ALL_KEY, ALL_PER_HOUR).await;
    assert_eq!(
        rig.loop_.run_once(OffsetDateTime::now_utc()).await.unwrap(),
        0
    );
    assert!(rig.mail.to().is_empty());
    // Skipped and passed, not retried.
    assert_eq!(cursor().await, Some(format!("event_{r}_002")));
    set_hour(ALL_KEY, 0).await;
}

#[tokio::test]
#[ignore]
async fn a_sign_up_code_keeps_to_the_address_budget() {
    let _turn = TURN.lock().await;
    clear_sign_ups().await;
    let rig = rig(vec![]).await;
    let email = format!("busy-{}@acme.com", run_id());
    let key = format!("auth-email-hour:{email}");
    let id = waiting_sign_up(&email, 10).await;
    set_hour(&key, PER_ADDRESS_PER_HOUR).await;
    let now = OffsetDateTime::now_utc();
    assert_eq!(rig.loop_.send_sign_up_codes(now).await.unwrap(), 0);
    assert!(rig.mail.to().is_empty());
    // Passed, not tried every round; asking again later queues a new code.
    assert!(sign_up_state(id).await.1);
    // The unsent code can't be guessed: nobody was told it.
    assert!(sign_up_state(id).await.0.is_none());
    set_hour(&key, 0).await;
    // A sent code counts like any auth email.
    let other = format!("fresh-{}@acme.com", run_id());
    waiting_sign_up(&other, 10).await;
    assert_eq!(rig.loop_.send_sign_up_codes(now).await.unwrap(), 1);
    assert_eq!(hour(&format!("auth-email-hour:{other}")).await, 1);
}
