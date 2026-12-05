//! WorkOS sign-in and directory sync. Verifier tests are offline (local RSA key, fake JWKS);
//! live tests need DATABASE_URL (a superuser), `--ignored`, and are fed recorded event JSON.
mod common;
use async_trait::async_trait;
use axum::body::Body;
use common::{admin_pool, app_store};
use ed25519_dalek::SigningKey;
use futures::stream::{self, BoxStream, StreamExt};
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use mandate::assertion;
use mandate::gate::{self, Outcome};
use mandate::identity::{
    EventSource, IdentityError, KeySource, TokenVerifier, UserLookup, Workos, WorkosClaims,
    sync_directory,
};
use mandate::ids::{AgentId, MemberId, TeamId, TenantId, ToolId};
use mandate::mcp::{AppState, router};
use mandate::policy::{Effect, Policy};
use mandate::store::{self, Store};
use mandate::tools::Catalog;
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection, Row};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use uuid::Uuid;

const CLIENT_ID: &str = "client_test";
const ISSUER: &str = "https://api.workos.com/user_management/client_test";
const NOW: i64 = 1_800_000_000;

// Generated locally for these tests only (openssl genrsa 2048).
const RSA_PEM: &str = "-----BEGIN RSA PRIVATE KEY-----
MIIEpAIBAAKCAQEAnIEwImMhwZ1AM5VawKe2uoEioo2VCeeEmJL2hKdnTkcM8945
cVD2jNzaXK9Am4qic+QgScm8G1twJj5j2FNaygy4u+RaPFgfhQV7Hz8tynTppNSR
ClAzcGwJ6xQ9mcIUUkq8ijQixJ1Y6v6ZnhSp0ND+2pXJHxvTqApAYmVP58s8SCAH
P4CZ0k9jz8GWop+v1L6f3FXbXvzFM6QL+s9D2k8vm42CA+miQyCht3KqXMgmXLfb
nbS6yo1LYEHMURv9iBpCXGGi4+D39DhBI9b/ul6n5aDhcTNvdEDNxpgrEn2rqAxM
t5SwXFIgmj7/suuDlAAeQKG8Qd1He2VDWeAX7wIDAQABAoIBABR7o/0cKaguwzRS
cSo9yQs9KMygPcf/ZmSW929X1DbJKHInvNo5KnY31tcX6MYdWDMAFxRmiW6wgku/
EU+YDo3bKbe4T0cOkYbWDM3YyvlwYRPoQ4NXXnlxlRVl9MSm7gSchh3gbPHRViM2
EeI/+hRmW189s1uVnMH6ytUV8BCkswE7Ap6DPRhpw0g0QlGhUZKvBqA2DoYRbncB
MULW8cXI6GnrkOBP18S3YkIXR/bCey6a2WprLa4UnTzXEausSBLhoiheFNMOiBOT
g83ImTzpTPZUkCzjhDv/83r2mAUfNlf7mRwaH8Wp/rxJXgWzBMA/WDLGnuczR1JP
dCUW1aECgYEA0tokC1uQkuyerXqbsA4qkyWNFyxO02Uy9ynkVm4yxuL5tuxkmPmF
S/XLID8OlL3beYm4rK7J+mher2QYApGRh89IJtCC0Lab2rujg42pM/x/fUN1/u6D
7XvgyQsyFoVvxOGa8/qqIZVz8I++NG1CNPHxpzepGSBtwQbehJKK80sCgYEAvgP9
ilmijuLwUD1xrJ9Ar6+xZTaiB6dVtR0PQEXjyDx1ALzjvjmbXvXuHBGidg/yyQvN
jv/4ow6VlC5+mHCwWiEcnL18xVQ1YZrtGoIwnFc+qG+VJEmrN1RgCLRA3NjEVjmC
3RCMSZ6phvbhle9lGvYj3H0CI0uNkxowW2UR420CgYEAz38YpYywU8ZDyVi1SaZH
Q5Naq4lQ8TvP0egJ6vx7P7oyIE+2F8zF3qC+CrfDM6E7EPn1IQrJfYGkXFnWPwDe
BJZ53Kipc5eg/LpXCako8B31oGH5Bq3WaqjT50T7P6qE+W1DPgJZ1r7q37u1ZIZ4
9v154CMoZ6/AEoseA7zqvM0CgYEArJxXX6yZXQ+OmnWWo+dvDamejoEYo7dAxmwF
hK94gldZOjhc8lrGZ3ckvF7QpEtMk5GjQ/oHVahT/O5XlgcYTGez5DbF90PN0kK4
jNIjcoJWqw/h/brmTDbbnkyQd456nJFV7ZewuNfmzHHM7zUvNVTPsuXkYUeq7ixm
LUAdBekCgYAVJvT33LxcsCN1q6MlKsxjkt+eM9GlXTCrMKI+uIago5iMOJaCE6QW
/Eg8OGJvSL6f8n4fOlDTvXjrTVrVVq4g0RudBtyeYlGUWtsYiv2wVWLFh6mjH9Zy
zygjXBxBhSn6r5QdjVYVI8JkCvmy7YFRd0Fmpjnb9kCT29jR/dt0QA==
-----END RSA PRIVATE KEY-----";
const RSA_N: &str = "nIEwImMhwZ1AM5VawKe2uoEioo2VCeeEmJL2hKdnTkcM8945cVD2jNzaXK9Am4qic-QgScm8G1twJj5j2FNaygy4u-RaPFgfhQV7Hz8tynTppNSRClAzcGwJ6xQ9mcIUUkq8ijQixJ1Y6v6ZnhSp0ND-2pXJHxvTqApAYmVP58s8SCAHP4CZ0k9jz8GWop-v1L6f3FXbXvzFM6QL-s9D2k8vm42CA-miQyCht3KqXMgmXLfbnbS6yo1LYEHMURv9iBpCXGGi4-D39DhBI9b_ul6n5aDhcTNvdEDNxpgrEn2rqAxMt5SwXFIgmj7_suuDlAAeQKG8Qd1He2VDWeAX7w";

/// The shape `GET /sso/jwks/<client_id>` returns, one entry per kid (same key material).
fn jwks(kids: &[&str]) -> JwkSet {
    let keys: Vec<Value> = kids
        .iter()
        .map(|k| json!({ "alg": "RS256", "kty": "RSA", "use": "sig", "x5c": [], "n": RSA_N, "e": "AQAB", "kid": k, "x5t#S256": "" }))
        .collect();
    serde_json::from_value(json!({ "keys": keys })).unwrap()
}

/// Serves the JWKS versions in order (the last one repeats) and counts fetches; when `slow`,
/// each fetch waits for `release`.
struct FakeKeys {
    versions: Vec<JwkSet>,
    fetches: AtomicUsize,
    slow: AtomicBool,
    release: tokio::sync::Notify,
    fail: AtomicBool,
}

#[async_trait]
impl KeySource for FakeKeys {
    async fn keys(&self) -> Result<JwkSet, IdentityError> {
        let n = self.fetches.fetch_add(1, Ordering::SeqCst);
        if self.slow.load(Ordering::SeqCst) {
            self.release.notified().await;
        }
        if self.fail.load(Ordering::SeqCst) {
            return Err(IdentityError::Upstream("outage".into()));
        }
        Ok(self.versions[n.min(self.versions.len() - 1)].clone())
    }
}

fn verifier(versions: Vec<JwkSet>) -> (Arc<FakeKeys>, TokenVerifier) {
    let keys = Arc::new(FakeKeys {
        versions,
        fetches: AtomicUsize::new(0),
        slow: AtomicBool::new(false),
        release: tokio::sync::Notify::new(),
        fail: AtomicBool::new(false),
    });
    let v = TokenVerifier::with_source(keys.clone(), CLIENT_ID.into());
    (keys, v)
}

fn rs256(kid: &str, claims: Value) -> String {
    let mut h = Header::new(Algorithm::RS256);
    h.kid = Some(kid.into());
    encode(
        &h,
        &claims,
        &EncodingKey::from_rsa_pem(RSA_PEM.as_bytes()).unwrap(),
    )
    .unwrap()
}

fn claims(sub: &str, org: &str, exp: i64) -> Value {
    json!({ "iss": ISSUER, "sub": sub, "org_id": org, "exp": exp, "sid": "session_1" })
}

#[tokio::test]
async fn valid_token_verifies_and_hs256_or_expired_or_wrong_issuer_is_rejected() {
    let (_, v) = verifier(vec![jwks(&["k1"])]);
    let good = rs256("k1", claims("user_ann", "org_1", NOW + 60));
    assert_eq!(
        v.verify(&good, NOW).await.unwrap(),
        WorkosClaims {
            user: "user_ann".into(),
            org: "org_1".into(),
            expires_at: NOW + 60
        }
    );

    // HS256 keyed with the public modulus: the classic algorithm-confusion forgery.
    let mut h = Header::new(Algorithm::HS256);
    h.kid = Some("k1".into());
    let hs = encode(
        &h,
        &claims("user_ann", "org_1", NOW + 60),
        &EncodingKey::from_secret(RSA_N.as_bytes()).unwrap(),
    )
    .unwrap();
    // alg none: the good token's payload under an unsigned header.
    let payload = good.split('.').nth(1).unwrap();
    let none = format!("eyJhbGciOiJub25lIiwia2lkIjoiazEifQ.{payload}.");
    let wrong_iss = rs256(
        "k1",
        json!({ "iss": "https://api.workos.com/user_management/other", "sub": "user_ann", "org_id": "org_1", "exp": NOW + 60 }),
    );
    let no_org = rs256(
        "k1",
        json!({ "iss": ISSUER, "sub": "user_ann", "exp": NOW + 60 }),
    );
    for (name, t) in [
        ("hs256", hs),
        ("none", none),
        ("wrong issuer", wrong_iss),
        ("garbage", "a.b.c".into()),
    ] {
        assert!(
            matches!(v.verify(&t, NOW).await, Err(IdentityError::InvalidToken)),
            "{name}"
        );
    }
    assert!(matches!(
        v.verify(&no_org, NOW).await,
        Err(IdentityError::NoOrg)
    ));
    for exp in [NOW - 1, NOW] {
        let t = rs256("k1", claims("user_ann", "org_1", exp));
        assert!(matches!(
            v.verify(&t, NOW).await,
            Err(IdentityError::Expired)
        ));
    }
}

#[tokio::test]
async fn unknown_kid_refetches_keys_once() {
    let (keys, v) = verifier(vec![jwks(&["k1"]), jwks(&["k1", "k2"])]);
    let fetches = || keys.fetches.load(Ordering::SeqCst);
    let tok = |kid| rs256(kid, claims("user_ann", "org_1", NOW + 3600));

    v.verify(&tok("k1"), NOW).await.unwrap();
    v.verify(&tok("k1"), NOW + 1).await.unwrap();
    assert_eq!(fetches(), 1, "cached");
    // Rotation: an unknown kid triggers exactly one refetch, which finds it.
    v.verify(&tok("k2"), NOW + 2).await.unwrap();
    assert_eq!(fetches(), 2);
    // Unknown within a minute of that forced refetch: rejected from the cached set, no fetch.
    assert!(matches!(
        v.verify(&tok("k9"), NOW + 3).await,
        Err(IdentityError::InvalidToken)
    ));
    assert_eq!(fetches(), 2);
    // A minute later an unknown kid may force one refetch again; still unknown, rejected.
    assert!(matches!(
        v.verify(&tok("k9"), NOW + 62).await,
        Err(IdentityError::InvalidToken)
    ));
    assert_eq!(fetches(), 3);
    // The cache expires after ten minutes.
    v.verify(&tok("k1"), NOW + 63).await.unwrap();
    assert_eq!(fetches(), 3);
    v.verify(&tok("k1"), NOW + 62 + 600).await.unwrap();
    assert_eq!(fetches(), 4);
}

#[tokio::test]
async fn unknown_kids_cannot_flood_or_stall_key_fetches() {
    let (keys, v) = verifier(vec![jwks(&["k1"])]);
    let v = Arc::new(v);
    let fetches = || keys.fetches.load(Ordering::SeqCst);
    let tok = |kid: &str| rs256(kid, claims("user_ann", "org_1", NOW + 3600));
    v.verify(&tok("k1"), NOW).await.unwrap();
    for i in 0..50 {
        assert!(v.verify(&tok(&format!("x{i}")), NOW + 1 + i).await.is_err());
    }
    assert_eq!(fetches(), 2, "50 unknown kids in a minute: one extra fetch");

    // A slow forced refresh in flight does not hold up tokens whose kid is cached.
    keys.slow.store(true, Ordering::SeqCst);
    let v2 = v.clone();
    let stuck = tokio::spawn(async move { v2.verify(&tok("x99"), NOW + 120).await });
    while fetches() < 3 {
        tokio::task::yield_now().await;
    }
    let quick = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        v.verify(
            &rs256("k1", claims("user_ann", "org_1", NOW + 3600)),
            NOW + 121,
        ),
    )
    .await
    .expect("a cached kid does not wait on the refresh");
    assert!(quick.is_ok());
    keys.release.notify_one();
    assert!(stuck.await.unwrap().is_err());
}

#[tokio::test]
async fn a_failed_forced_refresh_also_cools_down() {
    let (keys, v) = verifier(vec![jwks(&["k1"])]);
    let tok = |kid: &str| rs256(kid, claims("user_ann", "org_1", NOW + 3600));
    v.verify(&tok("k1"), NOW).await.unwrap();
    keys.fail.store(true, Ordering::SeqCst);
    for i in 0..50 {
        assert!(v.verify(&tok(&format!("x{i}")), NOW + 1 + i).await.is_err());
    }
    assert_eq!(
        keys.fetches.load(Ordering::SeqCst),
        2,
        "one attempt during the outage"
    );
    // The cached set still serves known kids.
    v.verify(&tok("k1"), NOW + 51).await.unwrap();
}

// ---- live ----

/// Serves a fixed batch whatever the cursor (so replays really replay) and records each cursor.
struct FakeEvents {
    batch: Vec<workos::EventSchema>,
    seen_after: Mutex<Vec<Option<String>>>,
}

impl EventSource for FakeEvents {
    fn events_after(
        &self,
        after: Option<String>,
    ) -> BoxStream<'_, Result<workos::EventSchema, IdentityError>> {
        self.seen_after.lock().unwrap().push(after);
        stream::iter(self.batch.clone().into_iter().map(Ok)).boxed()
    }
}

fn source(events: Vec<Value>) -> FakeEvents {
    FakeEvents {
        batch: events
            .into_iter()
            .map(|e| serde_json::from_value(e).unwrap())
            .collect(),
        seen_after: Mutex::new(Vec::new()),
    }
}

// Recorded shapes of WorkOS `dsync.*` events (trimmed of attributes Mandate ignores).
fn user(id: &str, org: &str, state: &str) -> Value {
    json!({
        "object": "directory_user", "id": id, "directory_id": "directory_01", "organization_id": org,
        "idp_id": format!("idp-{id}"), "email": format!("{id}@example.com"), "first_name": "A", "last_name": "B",
        "state": state, "raw_attributes": {}, "custom_attributes": {}, "role": { "slug": "member" },
        "created_at": "2026-11-01T00:00:00.000Z", "updated_at": "2026-11-01T00:00:00.000Z"
    })
}

fn group(id: &str, org: &str) -> Value {
    json!({
        "object": "directory_group", "id": id, "idp_id": format!("idp-{id}"), "directory_id": "directory_01",
        "organization_id": org, "name": "Engineering", "raw_attributes": {},
        "created_at": "2026-11-01T00:00:00.000Z", "updated_at": "2026-11-01T00:00:00.000Z"
    })
}

/// Event ids sort in stream order and are unique per test process (dead letters are keyed by them).
fn eid(n: usize) -> String {
    static RUN: std::sync::LazyLock<u128> = std::sync::LazyLock::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    });
    format!("event_{:020}_{n:04}", *RUN)
}

fn event(n: usize, kind: &str, data: Value) -> Value {
    json!({
        "object": "event", "id": eid(n), "event": kind, "data": data,
        "created_at": "2026-11-21T00:00:00.000Z"
    })
}

fn membership(n: usize, kind: &str, u: &str, g: &str, org: &str) -> Value {
    event(
        n,
        kind,
        json!({ "directory_id": "directory_01", "user": user(u, org, "active"), "group": group(g, org) }),
    )
}

fn org() -> String {
    format!("org_{}", Uuid::new_v4().simple().to_string().to_uppercase())
}

/// Sync tests share the singleton cursor, so they take turns, each from a fresh cursor.
static SYNC: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn reset_cursor() {
    let url = std::env::var("DATABASE_URL").expect("DATABASE_URL");
    let mut c = PgConnection::connect(&url).await.unwrap();
    sqlx::query("delete from directory_cursor")
        .execute(&mut c)
        .await
        .unwrap();
}

/// AuthKit users: (id, email, org, verified).
struct FakeUsers(Vec<(String, String, String, bool)>);

#[async_trait]
impl UserLookup for FakeUsers {
    async fn user_by_email(&self, email: &str, org: &str) -> Result<Option<String>, IdentityError> {
        Ok(self
            .0
            .iter()
            .find(|u| u.3 && u.1.eq_ignore_ascii_case(email) && u.2 == org)
            .map(|u| u.0.clone()))
    }
    async fn verified_email(&self, user: &str) -> Result<Option<String>, IdentityError> {
        Ok(self
            .0
            .iter()
            .find(|u| u.0 == user && u.3)
            .map(|u| u.1.clone()))
    }
    async fn membership_active(&self, user: &str, org: &str) -> Result<bool, IdentityError> {
        Ok(self.0.iter().any(|u| u.0 == user && u.2 == org))
    }
}

/// WorkOS user lookups all fail (an outage).
struct DownUsers;

#[async_trait]
impl UserLookup for DownUsers {
    async fn user_by_email(&self, _: &str, _: &str) -> Result<Option<String>, IdentityError> {
        Err(IdentityError::Upstream("outage".into()))
    }
    async fn verified_email(&self, _: &str) -> Result<Option<String>, IdentityError> {
        Err(IdentityError::Upstream("outage".into()))
    }
    async fn membership_active(&self, _: &str, _: &str) -> Result<bool, IdentityError> {
        Err(IdentityError::Upstream("outage".into()))
    }
}

fn nobody() -> FakeUsers {
    FakeUsers(vec![])
}

fn authkit(
    id: &str,
    directory_user: &str,
    org: &str,
    verified: bool,
) -> (String, String, String, bool) {
    (
        id.into(),
        format!("{directory_user}@example.com"),
        org.into(),
        verified,
    )
}

async fn tenant_of(s: &Store, org: &str) -> TenantId {
    s.tenant_for_org(org)
        .await
        .unwrap()
        .expect("tenant created")
}

/// Ann and Bob in group Eng with Ann a member; agents: ann's, bob's and eng's.
async fn seed_directory(s: &Store, org: &str, users: &FakeUsers) -> TenantId {
    reset_cursor().await;
    let src = source(vec![
        event(
            1,
            "dsync.user.created",
            user("directory_user_ANN", org, "active"),
        ),
        event(
            2,
            "dsync.user.created",
            user("directory_user_BOB", org, "active"),
        ),
        event(3, "dsync.group.created", group("directory_group_ENG", org)),
        membership(
            4,
            "dsync.group.user_added",
            "directory_user_ANN",
            "directory_group_ENG",
            org,
        ),
    ]);
    assert_eq!(sync_directory(s, &src, users).await.unwrap(), 4);
    let t = tenant_of(s, org).await;
    let mut tx = admin_pool().await.begin().await.unwrap();
    for (id, kind, m, team) in [
        ("ann-bot", "personal", Some("directory_user_ann"), None),
        ("bob-bot", "personal", Some("directory_user_bob"), None),
        ("eng-bot", "team", None, Some("directory_group_eng")),
    ] {
        sqlx::query("insert into agents (tenant_id, id, kind, owner_member, owner_team) values ($1, $2, $3, $4, $5)")
            .bind(t.as_str())
            .bind(id)
            .bind(kind)
            .bind(m)
            .bind(team)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
    t
}

fn app(store: Store, verifier: TokenVerifier, users: FakeUsers) -> axum::Router {
    let key = SigningKey::from_bytes(&[7; 32]);
    router(Arc::new(AppState {
        store,
        policy: Policy::load(Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../policies"
        )))
        .unwrap(),
        catalog: Catalog::new(vec![]),
        assertion_key: key.verifying_key(),
        assertion_signing_key: key,
        workos: Some(Arc::new(Workos {
            verifier,
            users: Arc::new(users),
        })),
    }))
}

async fn exchange(app: &axum::Router, bearer: &str, body: Value) -> (StatusCode, Value) {
    let req = Request::post("/v1/assertions")
        .header("content-type", "application/json")
        .header("authorization", format!("Bearer {bearer}"))
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
#[ignore]
async fn assertion_only_for_own_or_team_agents() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    // Ann's AuthKit account exists at sync time and is linked then; Bob's is linked at first sign-in.
    let t = seed_directory(
        &s,
        &o,
        &FakeUsers(vec![authkit("user_ann", "directory_user_ANN", &o, true)]),
    )
    .await;
    let (_, v) = verifier(vec![jwks(&["k1"])]);
    let app = app(
        s,
        v,
        FakeUsers(vec![
            authkit("user_ann", "directory_user_ANN", &o, true),
            authkit("user_bob", "directory_user_BOB", &o, true),
            authkit("user_eve", "eve", &o, true),
            authkit("user_zed", "directory_user_BOB", &o, false),
        ]),
    );
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let ann = rs256("k1", claims("user_ann", &o, now + 600));

    for agent in ["ann-bot", "eng-bot"] {
        let (status, body) = exchange(&app, &ann, json!({ "agent": agent })).await;
        assert_eq!(status, StatusCode::OK, "{agent}: {body}");
        let a = assertion::verify(
            body["assertion"].as_str().unwrap(),
            &SigningKey::from_bytes(&[7; 32]).verifying_key(),
            now,
        )
        .unwrap();
        assert_eq!(a.tenant, t);
        assert_eq!(a.speaker().unwrap().as_str(), "directory_user_ann");
        assert_eq!(a.agent, AgentId::parse(agent).unwrap());
        assert_eq!(a.space, None);
        assert!((now + 300..=now + 302).contains(&a.expires_at));
        assert_eq!(body["expires_at"], json!(a.expires_at));
    }
    // Another member's personal agent, an unknown agent, an unknown org, an AuthKit user whose
    // verified email matches no member, one whose matching email is unverified, and a
    // directory id as `sub` (not an AuthKit user): 403.
    let tok = |sub: &str, org: &str| rs256("k1", claims(sub, org, now + 600));
    let (stranger_org, eve, zed, dir) = (
        tok("user_ann", &org()),
        tok("user_eve", &o),
        tok("user_zed", &o),
        tok("directory_user_ANN", &o),
    );
    for (bearer, agent) in [
        (&ann, "bob-bot"),
        (&ann, "nobody"),
        (&stranger_org, "ann-bot"),
        (&eve, "bob-bot"),
        (&zed, "bob-bot"),
        (&dir, "ann-bot"),
    ] {
        let (status, _) = exchange(&app, bearer, json!({ "agent": agent })).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{agent}");
    }
    // Bob signs in for the first time: linked by verified email, then served.
    let bob = tok("user_bob", &o);
    let (status, body) = exchange(&app, &bob, json!({ "agent": "bob-bot" })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let a = assertion::verify(
        body["assertion"].as_str().unwrap(),
        &SigningKey::from_bytes(&[7; 32]).verifying_key(),
        now,
    )
    .unwrap();
    assert_eq!(a.speaker().unwrap().as_str(), "directory_user_bob");
    // A bad or missing WorkOS token is 401, and a Mandate assertion is not a WorkOS token.
    let (status, _) = exchange(&app, "garbage", json!({ "agent": "ann-bot" })).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let expired = rs256("k1", claims("user_ann", &o, now - 1));
    let (status, _) = exchange(&app, &expired, json!({ "agent": "ann-bot" })).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

/// The gate with an exchange-minted token (channels.md §4): only the gateway and registry place a
/// call in a space, so a direct client never reaches the guest path.
#[tokio::test]
#[ignore]
async fn a_client_cannot_name_a_space_so_a_removed_member_is_refused() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    let ann_user = || FakeUsers(vec![authkit("user_ann", "directory_user_ANN", &o, true)]);
    let t = seed_directory(&s, &o, &ann_user()).await;
    let (_, v) = verifier(vec![jwks(&["k1"])]);
    let app = app(s.clone(), v, ann_user());
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let ann = rs256("k1", claims("user_ann", &o, now + 600));
    let space = "sp-0123456789abcdef0123456789abcdef";
    let (status, _) = exchange(&app, &ann, json!({ "agent": "eng-bot", "space": space })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, body) = exchange(&app, &ann, json!({ "agent": "eng-bot" })).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let a = assertion::verify(
        body["assertion"].as_str().unwrap(),
        &SigningKey::from_bytes(&[7; 32]).verifying_key(),
        now,
    )
    .unwrap();
    assert_eq!(a.space, None);
    // Ann leaves Eng while her token is still in date.
    let mut tx = s.begin(&t).await.unwrap();
    store::set_team_member(
        &mut tx,
        &TeamId::parse("directory_group_eng").unwrap(),
        &MemberId::parse("directory_user_ann").unwrap(),
        false,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let policy = Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap();
    let out = gate::authorize(
        &s,
        &policy,
        &a,
        &ToolId::parse("web.submit_form").unwrap(),
        Effect::External,
        &json!({}),
        OffsetDateTime::now_utc(),
    )
    .await;
    assert_eq!(
        out,
        Outcome::Refuse {
            reason: "not_member"
        }
    );
    // Refused, not asked: no approval card for anyone.
    let mut tx = s.begin(&t).await.unwrap();
    let asked: i64 = sqlx::query_scalar("select count(*) from approvals")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(asked, 0);
}

#[tokio::test]
#[ignore]
async fn removed_user_loses_grants_and_pending_approvals() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    let t = seed_directory(&s, &o, &nobody()).await;
    let (ann, bob) = ("directory_user_ann", "directory_user_bob");
    let later = OffsetDateTime::now_utc() + Duration::hours(1);
    let mut tx = admin_pool().await.begin().await.unwrap();
    for (kind, id, by) in [
        ("member", ann, "admin"),
        ("agent", "bob-bot", ann),
        ("team", "directory_group_eng", bob),
    ] {
        sqlx::query("insert into grants (tenant_id, principal_kind, principal_id, tool, expires_at, granted_by) values ($1, $2, $3, 'web.read_page', $4, $5)")
            .bind(t.as_str()).bind(kind).bind(id).bind(later).bind(by)
            .execute(&mut *tx).await.unwrap();
    }
    // (agent, requested_by, approved_by, used): which survive Ann's removal is asserted below.
    for (agent, req, appr, used) in [
        ("bob-bot", ann, None, false),      // she requested it
        ("ann-bot", bob, None, false),      // she could approve it: stays (others' requests)
        ("eng-bot", bob, None, false),      // Eng can still approve it: stays
        ("bob-bot", bob, Some(ann), false), // she approved it, not yet used
        ("bob-bot", bob, None, false),      // nothing to do with her: stays
        ("bob-bot", ann, Some(bob), true),  // spent: history, stays
    ] {
        sqlx::query("insert into approvals (tenant_id, id, agent, tool, args, args_hash, requested_by, approved_by, expires_at, used_at) values ($1, $2, $3, 'web.submit_form', '{}', '\\x00', $4, $5, $6, $7)")
            .bind(t.as_str()).bind(Uuid::new_v4()).bind(agent).bind(req).bind(appr).bind(later)
            .bind(used.then_some(later))
            .execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();

    let gone = source(vec![event(
        5,
        "dsync.user.deleted",
        user("directory_user_ANN", &o, "inactive"),
    )]);
    assert_eq!(sync_directory(&s, &gone, &nobody()).await.unwrap(), 1);

    let mut tx = s.begin(&t).await.unwrap();
    let members: Vec<String> = sqlx::query_scalar("select id from members order by id")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(members, [bob]);
    let tm: i64 = sqlx::query_scalar("select count(*) from team_members")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(tm, 0);
    // The grant to her is gone; the one she gave Bob's agent stays, so teammates keep access.
    let grants: Vec<String> =
        sqlx::query_scalar("select principal_id from grants order by principal_id")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert_eq!(grants, ["bob-bot", "directory_group_eng"]);
    let left: Vec<(String, String, bool)> = sqlx::query(
        "select agent, requested_by, used_at is not null as used from approvals order by used, agent",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap()
    .into_iter()
    .map(|r| (r.get(0), r.get(1), r.get(2)))
    .collect();
    assert_eq!(
        left,
        [
            ("ann-bot".into(), bob.into(), false),
            ("bob-bot".into(), bob.into(), false),
            ("eng-bot".into(), bob.into(), false),
            ("bob-bot".into(), ann.into(), true)
        ]
    );
    // Her personal agent is disabled: the gate no longer finds it; Bob's still works.
    let ann_bot = AgentId::parse("ann-bot").unwrap();
    assert!(
        store::agent_parents(&mut tx, &ann_bot)
            .await
            .unwrap()
            .is_none()
    );
    let bob_bot = AgentId::parse("bob-bot").unwrap();
    assert!(
        store::agent_parents(&mut tx, &bob_bot)
            .await
            .unwrap()
            .is_some()
    );
    drop(tx);

    // Deactivation (suspended) has the same effect as deletion.
    let suspended = source(vec![event(
        6,
        "dsync.user.updated",
        user("directory_user_BOB", &o, "suspended"),
    )]);
    sync_directory(&s, &suspended, &nobody()).await.unwrap();
    let mut tx = s.begin(&t).await.unwrap();
    let n: i64 = sqlx::query_scalar("select count(*) from members")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(n, 0);
    assert!(
        store::agent_parents(&mut tx, &bob_bot)
            .await
            .unwrap()
            .is_none()
    );
}

async fn snapshot(s: &Store, t: &TenantId) -> Vec<String> {
    let mut tx = s.begin(t).await.unwrap();
    let mut out = Vec::new();
    for q in [
        "select id || ':' || coalesce(workos_directory_user_id, '') || ':' || coalesce(workos_user_id, '') from members order by 1",
        "select id || ':' || coalesce(workos_group_id, '') from teams order by 1",
        "select team_id || ':' || member_id from team_members order by 1",
    ] {
        let rows: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(q))
            .fetch_all(&mut *tx)
            .await
            .unwrap();
        out.push(rows.join(","));
    }
    out
}

#[tokio::test]
#[ignore]
async fn replayed_events_change_nothing() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let users = FakeUsers(vec![authkit("user_ann", "directory_user_ANN", &o, true)]);
    let src = source(vec![
        event(
            1,
            "dsync.user.created",
            user("directory_user_ANN", &o, "active"),
        ),
        event(
            2,
            "dsync.user.created",
            user("directory_user_BOB", &o, "active"),
        ),
        event(
            3,
            "dsync.user.created",
            user("directory_user_CY", &o, "active"),
        ),
        event(4, "dsync.group.created", group("directory_group_ENG", &o)),
        membership(
            5,
            "dsync.group.user_added",
            "directory_user_ANN",
            "directory_group_ENG",
            &o,
        ),
        membership(
            6,
            "dsync.group.user_added",
            "directory_user_BOB",
            "directory_group_ENG",
            &o,
        ),
        membership(
            7,
            "dsync.group.user_removed",
            "directory_user_BOB",
            "directory_group_ENG",
            &o,
        ),
        event(
            8,
            "dsync.user.updated",
            user("directory_user_BOB", &o, "active"),
        ),
        event(
            9,
            "dsync.user.deleted",
            user("directory_user_CY", &o, "inactive"),
        ),
        event(10, "dsync.group.updated", group("directory_group_ENG", &o)),
    ]);
    assert_eq!(sync_directory(&s, &src, &users).await.unwrap(), 10);
    let t = tenant_of(&s, &o).await;
    let first = snapshot(&s, &t).await;
    assert_eq!(
        first,
        [
            "directory_user_ann:directory_user_ANN:user_ann,directory_user_bob:directory_user_BOB:",
            "directory_group_eng:directory_group_ENG",
            "directory_group_eng:directory_user_ann",
        ]
    );
    // The cursor was committed with the last event: the next pull starts after it, and an
    // event the source sends again anyway is skipped.
    assert_eq!(sync_directory(&s, &src, &users).await.unwrap(), 0);
    assert_eq!(
        src.seen_after.lock().unwrap().last().unwrap().as_deref(),
        Some(eid(10).as_str())
    );
    // With the cursor gone, the whole batch really is applied again: same rows.
    reset_cursor().await;
    assert_eq!(sync_directory(&s, &src, &users).await.unwrap(), 10);
    assert_eq!(snapshot(&s, &t).await, first);
    // Deleting the group drops its memberships.
    let del = source(vec![event(
        11,
        "dsync.group.deleted",
        group("directory_group_ENG", &o),
    )]);
    sync_directory(&s, &del, &users).await.unwrap();
    assert_eq!(snapshot(&s, &t).await[1..], ["", ""]);
}

#[tokio::test]
#[ignore]
async fn concurrent_syncs_apply_each_event_once() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let src = source(vec![
        event(
            1,
            "dsync.user.created",
            user("directory_user_ANN", &o, "active"),
        ),
        event(
            2,
            "dsync.user.deleted",
            user("directory_user_ANN", &o, "inactive"),
        ),
        event(
            3,
            "dsync.user.created",
            user("directory_user_BOB", &o, "active"),
        ),
    ]);
    let users = nobody();
    let (a, b) = tokio::join!(
        sync_directory(&s, &src, &users),
        sync_directory(&s, &src, &users)
    );
    assert_eq!(a.unwrap() + b.unwrap(), 3);
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(3)));
    let t = tenant_of(&s, &o).await;
    assert_eq!(
        snapshot(&s, &t).await[0],
        "directory_user_bob:directory_user_BOB:"
    );
}

#[tokio::test]
#[ignore]
async fn bad_events_are_dead_lettered_and_removals_keep_flowing() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let (o, other) = (org(), org());
    reset_cursor().await;
    let mut cross = membership(
        3,
        "dsync.group.user_added",
        "directory_user_ANN",
        "directory_group_ENG",
        &o,
    );
    cross["data"]["user"]["organization_id"] = json!(other);
    let src = source(vec![
        event(
            1,
            "dsync.user.created",
            user("directory_user_ANN", &o, "active"),
        ),
        event(2, "dsync.user.created", json!({ "unexpected": true })),
        cross,
        event(
            4,
            "dsync.user.deleted",
            user("directory_user_ANN", &o, "inactive"),
        ),
    ]);
    assert_eq!(sync_directory(&s, &src, &nobody()).await.unwrap(), 2);
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(4)));
    let t = tenant_of(&s, &o).await;
    assert_eq!(
        snapshot(&s, &t).await,
        ["", "", ""],
        "removal applied, cross-org join not"
    );
    let url = std::env::var("DATABASE_URL").unwrap();
    let mut c = PgConnection::connect(&url).await.unwrap();
    let dead: Vec<(String, Option<String>)> = sqlx::query(
        "select event_id, org_id from directory_dead_letters where event_id = any($1) order by event_id",
    )
    .bind(vec![eid(2), eid(3)])
    .fetch_all(&mut c)
    .await
    .unwrap()
    .into_iter()
    .map(|r| (r.get(0), r.get(1)))
    .collect();
    assert_eq!(dead, [(eid(2), None), (eid(3), Some(o.clone()))]);
}

async fn member_row(s: &Store, t: &TenantId, id: &str) -> (Option<String>, Option<String>) {
    let mut tx = s.begin(t).await.unwrap();
    let r = sqlx::query("select email, workos_user_id from members where id = $1")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    (r.get(0), r.get(1))
}

#[tokio::test]
#[ignore]
async fn email_changes_relink_and_lookup_outages_do_not_halt_sync() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let ann = "directory_user_ann";
    let old = "directory_user_ANN@example.com".to_owned();
    let linked = FakeUsers(vec![authkit("user_ann", "directory_user_ANN", &o, true)]);
    let n = std::cell::Cell::new(0);
    let next = |data: Value| {
        n.set(n.get() + 1);
        source(vec![event(n.get(), "dsync.user.updated", data)])
    };
    let with_email = |email: Option<&str>| {
        let mut u = user("directory_user_ANN", &o, "active");
        match email {
            Some(e) => u["email"] = json!(e),
            None => drop(u.as_object_mut().unwrap().remove("email")),
        }
        u
    };

    sync_directory(&s, &next(with_email(Some(&old))), &linked)
        .await
        .unwrap();
    let t = tenant_of(&s, &o).await;
    assert_eq!(
        member_row(&s, &t, ann).await,
        (Some(old.clone()), Some("user_ann".into()))
    );
    // Same email, lookup finds nothing this time: the link stays.
    sync_directory(&s, &next(with_email(Some(&old))), &nobody())
        .await
        .unwrap();
    assert_eq!(
        member_row(&s, &t, ann).await,
        (Some(old.clone()), Some("user_ann".into()))
    );
    // An event without an email keeps the stored email and link.
    sync_directory(&s, &next(with_email(None)), &nobody())
        .await
        .unwrap();
    assert_eq!(
        member_row(&s, &t, ann).await,
        (Some(old.clone()), Some("user_ann".into()))
    );
    // The directory email changes to an address with no AuthKit user: the old link goes.
    let new = "ann.new@example.com";
    sync_directory(&s, &next(with_email(Some(new))), &linked)
        .await
        .unwrap();
    assert_eq!(member_row(&s, &t, ann).await, (Some(new.into()), None));
    // A lookup outage at sync: applied, unlinked, the run carries on.
    let src = source(vec![
        event(
            10,
            "dsync.user.created",
            user("directory_user_BOB", &o, "active"),
        ),
        event(
            11,
            "dsync.user.deleted",
            user("directory_user_ANN", &o, "inactive"),
        ),
    ]);
    assert_eq!(sync_directory(&s, &src, &DownUsers).await.unwrap(), 2);
    assert_eq!(
        snapshot(&s, &t).await[0],
        "directory_user_bob:directory_user_BOB:"
    );
}

/// ORY-293: an email change that moves the member off its AuthKit user ends the web sessions
/// and channel links that user made, in the sync's transaction; a sync that keeps the link
/// keeps them. The member stays.
#[tokio::test]
#[ignore]
async fn email_change_ends_the_old_users_sessions_and_channel_links() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let ann = MemberId::parse("directory_user_ann").unwrap();
    let new = "ann.new@example.com";
    let users = FakeUsers(vec![
        authkit("user_ann", "directory_user_ANN", &o, true),
        ("user_ann_new".into(), new.into(), o.clone(), true),
    ]);
    let n = std::cell::Cell::new(0);
    let next = |email: &str| {
        n.set(n.get() + 1);
        let mut u = user("directory_user_ANN", &o, "active");
        u["email"] = json!(email);
        source(vec![event(n.get(), "dsync.user.updated", u)])
    };
    let old = "directory_user_ANN@example.com";
    sync_directory(&s, &next(old), &users).await.unwrap();
    let t = tenant_of(&s, &o).await;
    assert_eq!(
        member_row(&s, &t, ann.as_str()).await.1.as_deref(),
        Some("user_ann")
    );
    // Signed in on the web and linked to Slack as user_ann.
    let mut tx = s.begin(&t).await.unwrap();
    let now = OffsetDateTime::now_utc();
    mandate::api::session::create(&mut tx, &t, &ann, "user_ann", &json!({}), now)
        .await
        .unwrap();
    let slack = mandate::channels::ExternalUser {
        kind: mandate::channels::ChannelKind::Slack,
        id: mandate::channels::ExternalId::parse(&format!("T{}:U1", o.to_lowercase())).unwrap(),
    };
    assert!(
        mandate::channels::identity::link(&mut tx, &ann, &slack, "oauth")
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    let held = || async {
        let admin = admin_pool().await;
        let count = |table: &'static str| {
            let (admin, t, ann) = (admin.clone(), t.clone(), ann.clone());
            async move {
                let sql =
                    format!("select count(*) from {table} where tenant_id = $1 and member = $2");
                sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(sql))
                    .bind(t.as_str())
                    .bind(ann.as_str())
                    .fetch_one(&admin)
                    .await
                    .unwrap()
            }
        };
        (count("sessions").await, count("channel_identities").await)
    };
    assert_eq!(held().await, (1, 1));
    // Same email: the link, and what it holds, stay.
    sync_directory(&s, &next(old), &users).await.unwrap();
    assert_eq!(held().await, (1, 1));
    // A new email with its own AuthKit user: user_ann's session and Slack link go with the link.
    sync_directory(&s, &next(new), &users).await.unwrap();
    assert_eq!(
        member_row(&s, &t, ann.as_str()).await,
        (Some(new.into()), Some("user_ann_new".into()))
    );
    assert_eq!(held().await, (0, 0));
}

// ---- WorkOS organization memberships (orgs without directory sync) ----

/// Recorded shape of a WorkOS `organization_membership.*` event (trimmed of attributes Mandate ignores).
fn org_membership(n: usize, kind: &str, user: &str, org: &str, status: &str) -> Value {
    event(
        n,
        kind,
        json!({
            "object": "organization_membership", "id": format!("om_{user}"), "user_id": user,
            "organization_id": org, "status": status, "role": { "slug": "member" },
            "custom_attributes": {}, "directory_managed": false,
            "created_at": "2026-11-01T00:00:00.000Z", "updated_at": "2026-11-01T00:00:00.000Z"
        }),
    )
}

/// A tenant without directory sync whose members were made the way first sign-in makes them:
/// a member keyed by the WorkOS user, with a personal agent. Returns the tenant.
async fn sign_in_tenant(s: &Store, org: &str, users: &[&str]) -> TenantId {
    let t = TenantId::parse(&org.to_lowercase()).unwrap();
    sqlx::query("insert into tenants (id, workos_org_id) values ($1, $2)")
        .bind(t.as_str())
        .bind(org)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    let mut tx = s.begin(&t).await.unwrap();
    for u in users {
        let m = MemberId::parse(&u.to_lowercase()).unwrap();
        sqlx::query(
            "insert into members (tenant_id, id, workos_user_id, email) \
             values (current_setting('mandate.tenant'), $1, $2, $3)",
        )
        .bind(m.as_str())
        .bind(u)
        .bind(format!("{u}@example.com"))
        .execute(&mut *tx)
        .await
        .unwrap();
        store::ensure_personal_agent(&mut tx, &m).await.unwrap();
    }
    tx.commit().await.unwrap();
    t
}

/// `(type, member, actor kind)` of the tenant's lifecycle events, each with its outbox row.
async fn lifecycle(s: &Store, t: &TenantId) -> Vec<(String, Option<String>, String)> {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_as(
        "select l.type, l.member, l.actor_kind from lifecycle_log l \
         join outbox o on o.tenant_id = l.tenant_id and o.id = l.event_id and o.type = l.type \
         order by o.seq",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap()
}

/// `(member, personal agent disabled)` per member ever given a personal agent, by member.
async fn personal_agents(s: &Store, t: &TenantId) -> Vec<(String, bool)> {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_as(
        "select owner_member, disabled from agents where kind = 'personal' order by owner_member",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap()
}

fn removed(member: &str) -> (String, Option<String>, String) {
    (
        "member.removed.v1".into(),
        Some(member.into()),
        "system".into(),
    )
}

#[tokio::test]
#[ignore]
async fn membership_deleted_removes_a_signed_in_member() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let t = sign_in_tenant(&s, &o, &["user_ANN", "user_BOB"]).await;
    let (ann, bob) = ("user_ann", "user_bob");
    let later = OffsetDateTime::now_utc() + Duration::hours(1);
    let mut tx = admin_pool().await.begin().await.unwrap();
    let ann_agent: String = sqlx::query_scalar(
        "select id from agents where tenant_id = $1 and kind = 'personal' and owner_member = $2",
    )
    .bind(t.as_str())
    .bind(ann)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    sqlx::query("insert into teams (tenant_id, id) values ($1, 'eng')")
        .bind(t.as_str())
        .execute(&mut *tx)
        .await
        .unwrap();
    for m in [ann, bob] {
        sqlx::query(
            "insert into team_members (tenant_id, team_id, member_id) values ($1, 'eng', $2)",
        )
        .bind(t.as_str())
        .bind(m)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    for who in [ann, bob] {
        sqlx::query("insert into grants (tenant_id, principal_kind, principal_id, tool, expires_at, granted_by) values ($1, 'member', $2, 'web.read_page', $3, 'admin')")
            .bind(t.as_str()).bind(who).bind(later)
            .execute(&mut *tx).await.unwrap();
    }
    for (agent, req) in [(ann_agent.as_str(), ann), ("eng-bot", bob)] {
        sqlx::query("insert into approvals (tenant_id, id, agent, tool, args, args_hash, requested_by, expires_at) values ($1, $2, $3, 'web.submit_form', '{}', '\\x00', $4, $5)")
            .bind(t.as_str()).bind(Uuid::new_v4()).bind(agent).bind(req).bind(later)
            .execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();

    let gone = source(vec![org_membership(
        1,
        "organization_membership.deleted",
        "user_ANN",
        &o,
        "inactive",
    )]);
    assert_eq!(sync_directory(&s, &gone, &nobody()).await.unwrap(), 1);
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(1)));

    let mut tx = s.begin(&t).await.unwrap();
    let members: Vec<String> = sqlx::query_scalar("select id from members order by id")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(members, [bob]);
    let tm: Vec<String> = sqlx::query_scalar("select member_id from team_members")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(tm, [bob]);
    let grants: Vec<String> =
        sqlx::query_scalar("select principal_id from grants order by principal_id")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert_eq!(grants, [bob]);
    let requested: Vec<String> = sqlx::query_scalar("select requested_by from approvals")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(requested, [bob]);
    drop(tx);
    assert_eq!(
        personal_agents(&s, &t).await,
        [(ann.into(), true), (bob.into(), false)]
    );
    assert_eq!(lifecycle(&s, &t).await, [removed(ann)]);
}

#[tokio::test]
#[ignore]
async fn membership_deactivated_removes_and_active_update_changes_nothing() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let t = sign_in_tenant(&s, &o, &["user_ANN", "user_BOB"]).await;
    let before = snapshot(&s, &t).await;

    // A role change or reactivation: still a member, nothing to do.
    let active = source(vec![org_membership(
        1,
        "organization_membership.updated",
        "user_ANN",
        &o,
        "active",
    )]);
    sync_directory(&s, &active, &nobody()).await.unwrap();
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(1)));
    assert_eq!(snapshot(&s, &t).await, before);
    assert_eq!(lifecycle(&s, &t).await, []);

    let deactivated = source(vec![org_membership(
        2,
        "organization_membership.updated",
        "user_ANN",
        &o,
        "inactive",
    )]);
    assert_eq!(
        sync_directory(&s, &deactivated, &nobody()).await.unwrap(),
        1
    );
    assert_eq!(snapshot(&s, &t).await[0], "user_bob::user_BOB");
    assert_eq!(
        personal_agents(&s, &t).await,
        [("user_ann".into(), true), ("user_bob".into(), false)]
    );
    assert_eq!(lifecycle(&s, &t).await, [removed("user_ann")]);
}

#[tokio::test]
#[ignore]
async fn membership_events_never_create_tenants_or_touch_other_orgs() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let (o, unknown) = (org(), org());
    reset_cursor().await;
    // Ann is a member here. Event numbers are this test's own: dead letters are keyed by id.
    let t = sign_in_tenant(&s, &o, &["user_ANN"]).await;
    let deleted = "organization_membership.deleted";
    let mut missing_user = org_membership(104, deleted, "x", &o, "inactive");
    missing_user["data"]
        .as_object_mut()
        .unwrap()
        .remove("user_id");
    let src = source(vec![
        // Her membership in an org Mandate does not know.
        org_membership(101, deleted, "user_ANN", &unknown, "inactive"),
        // A user with no member in this tenant.
        org_membership(102, deleted, "user_NOBODY", &o, "inactive"),
        org_membership(
            103,
            "organization_membership.updated",
            "user_NOBODY",
            &o,
            "inactive",
        ),
        missing_user,
        org_membership(105, deleted, "user ANN@x", &o, "inactive"),
    ]);
    sync_directory(&s, &src, &nobody()).await.unwrap();
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(105)));
    assert_eq!(s.tenant_for_org(&unknown).await.unwrap(), None);
    assert_eq!(snapshot(&s, &t).await[0], "user_ann::user_ANN");
    assert_eq!(lifecycle(&s, &t).await, []);
    let url = std::env::var("DATABASE_URL").unwrap();
    let mut c = PgConnection::connect(&url).await.unwrap();
    let dead: Vec<(String, Option<String>, String)> = sqlx::query_as(
        "select event_id, org_id, error from directory_dead_letters where event_id = any($1) order by event_id",
    )
    .bind((101..=105).map(eid).collect::<Vec<_>>())
    .fetch_all(&mut c)
    .await
    .unwrap();
    assert_eq!(
        dead,
        [
            (
                eid(104),
                None,
                "malformed data (data error at line 0 column 0)".into()
            ),
            (eid(105), Some(o.clone()), "invalid workos user id".into()),
        ],
        "only the malformed ones, never quoting the value"
    );

    // The cursor also moves when the last event is for an unknown org.
    let last = source(vec![org_membership(
        106, deleted, "user_ANN", &unknown, "inactive",
    )]);
    sync_directory(&s, &last, &nobody()).await.unwrap();
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(106)));
    assert_eq!(s.tenant_for_org(&unknown).await.unwrap(), None);
}

/// Review of ORY-94: the sync replays old events (oldest first, and up to 30 days on its first
/// run), so a removal stands only if WorkOS still says the membership is not active.
#[tokio::test]
#[ignore]
async fn stale_membership_events_remove_no_one_still_in_the_org() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let t = sign_in_tenant(&s, &o, &["user_ANN"]).await;
    let before = snapshot(&s, &t).await;
    // Ann was deactivated, then reactivated (or removed, then invited back): active now.
    let ann_is_back = FakeUsers(vec![(
        "user_ANN".into(),
        "user_ANN@example.com".into(),
        o.clone(),
        true,
    )]);
    let old = source(vec![
        org_membership(
            1,
            "organization_membership.updated",
            "user_ANN",
            &o,
            "inactive",
        ),
        org_membership(
            2,
            "organization_membership.deleted",
            "user_ANN",
            &o,
            "inactive",
        ),
    ]);
    sync_directory(&s, &old, &ann_is_back).await.unwrap();
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(2)));
    assert_eq!(snapshot(&s, &t).await, before);
    assert_eq!(lifecycle(&s, &t).await, []);

    // WorkOS can't confirm: nothing is removed and the event is retried, not passed.
    let again = source(vec![org_membership(
        3,
        "organization_membership.deleted",
        "user_ANN",
        &o,
        "inactive",
    )]);
    assert!(sync_directory(&s, &again, &DownUsers).await.is_err());
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(2)));
    assert_eq!(snapshot(&s, &t).await, before);
    // Once WorkOS answers that she is gone, she is removed.
    sync_directory(&s, &again, &nobody()).await.unwrap();
    assert_eq!(lifecycle(&s, &t).await, [removed("user_ann")]);
}

/// The same WorkOS user in two orgs: leaving one leaves the other untouched.
#[tokio::test]
#[ignore]
async fn leaving_one_org_keeps_the_member_in_another() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let (a, b) = (org(), org());
    reset_cursor().await;
    let ta = sign_in_tenant(&s, &a, &["user_ANN"]).await;
    let tb = sign_in_tenant(&s, &b, &["user_ANN"]).await;
    let before = snapshot(&s, &tb).await;
    let gone = source(vec![org_membership(
        1,
        "organization_membership.deleted",
        "user_ANN",
        &a,
        "inactive",
    )]);
    assert_eq!(sync_directory(&s, &gone, &nobody()).await.unwrap(), 1);
    assert_eq!(lifecycle(&s, &ta).await, [removed("user_ann")]);
    assert_eq!(snapshot(&s, &tb).await, before);
    assert_eq!(lifecycle(&s, &tb).await, []);
    assert_eq!(personal_agents(&s, &tb).await, [("user_ann".into(), false)]);
}

// ---- WorkOS users deleted outright (ORY-96) ----

/// Recorded shape of a WorkOS `user.deleted` event (trimmed of attributes Mandate ignores): a
/// user, with no org.
fn user_deleted(n: usize, user: &str) -> Value {
    event(
        n,
        "user.deleted",
        json!({
            "object": "user", "id": user, "email": format!("{user}@example.com"),
            "email_verified": true, "first_name": "A", "last_name": "B",
            "created_at": "2026-11-01T00:00:00.000Z", "updated_at": "2026-11-01T00:00:00.000Z"
        }),
    )
}

/// ORY-96: a user deleted in WorkOS leaves every tenant they were in, each removal its own
/// transaction; others, and tenants they were not in, are untouched. A replay changes nothing.
#[tokio::test]
#[ignore]
async fn user_deleted_removes_them_from_every_tenant_once() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let (a, b, c) = (org(), org(), org());
    reset_cursor().await;
    let ta = sign_in_tenant(&s, &a, &["user_ANN", "user_BOB"]).await;
    let tb = sign_in_tenant(&s, &b, &["user_ANN"]).await;
    let tc = sign_in_tenant(&s, &c, &["user_BOB"]).await;
    let bob_in_c = snapshot(&s, &tc).await;

    let gone = source(vec![user_deleted(1, "user_ANN")]);
    assert_eq!(sync_directory(&s, &gone, &nobody()).await.unwrap(), 1);
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(1)));
    assert_eq!(snapshot(&s, &ta).await[0], "user_bob::user_BOB");
    assert_eq!(snapshot(&s, &tb).await[0], "");
    assert_eq!(snapshot(&s, &tc).await, bob_in_c);
    assert_eq!(lifecycle(&s, &ta).await, [removed("user_ann")]);
    assert_eq!(lifecycle(&s, &tb).await, [removed("user_ann")]);
    assert_eq!(lifecycle(&s, &tc).await, []);
    assert_eq!(
        personal_agents(&s, &ta).await,
        [("user_ann".into(), true), ("user_bob".into(), false)]
    );
    assert_eq!(personal_agents(&s, &tb).await, [("user_ann".into(), true)]);

    // The same event again (a replay), or a later one for the same user: no-ops.
    reset_cursor().await;
    sync_directory(&s, &gone, &nobody()).await.unwrap();
    let again = source(vec![user_deleted(2, "user_ANN")]);
    assert_eq!(sync_directory(&s, &again, &nobody()).await.unwrap(), 1);
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(2)));
    assert_eq!(lifecycle(&s, &ta).await, [removed("user_ann")]);
    assert_eq!(lifecycle(&s, &tb).await, [removed("user_ann")]);
    assert_eq!(snapshot(&s, &tc).await, bob_in_c);
}

/// A `user.deleted` whose id is not a WorkOS id is dead-lettered without quoting it, and later
/// events keep flowing.
#[tokio::test]
#[ignore]
async fn malformed_user_deleted_is_dead_lettered() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let t = sign_in_tenant(&s, &o, &["user_ANN"]).await;
    let src = source(vec![
        user_deleted(201, "user ANN@x"),
        user_deleted(202, "user_ANN"),
    ]);
    sync_directory(&s, &src, &nobody()).await.unwrap();
    assert_eq!(s.directory_cursor().await.unwrap(), Some(eid(202)));
    assert_eq!(lifecycle(&s, &t).await, [removed("user_ann")]);
    let url = std::env::var("DATABASE_URL").unwrap();
    let mut c = PgConnection::connect(&url).await.unwrap();
    let dead: Vec<(String, Option<String>, String)> = sqlx::query_as(
        "select event_id, org_id, error from directory_dead_letters where event_id = any($1)",
    )
    .bind(vec![eid(201), eid(202)])
    .fetch_all(&mut c)
    .await
    .unwrap();
    assert_eq!(dead, [(eid(201), None, "invalid workos user id".into())]);
}

/// `(type, data)` of the tenant's `team.*` events, in publish order.
async fn team_events(s: &Store, t: &TenantId) -> Vec<(String, Value)> {
    let mut tx = s.begin(t).await.unwrap();
    let rows: Vec<(String, sqlx::types::Json<Value>)> =
        sqlx::query_as("select type, data from outbox where type like 'team.%' order by seq")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    rows.into_iter().map(|(k, d)| (k, d.0)).collect()
}

#[tokio::test]
#[ignore]
async fn directory_team_changes_publish_team_events_once() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    reset_cursor().await;
    let mut renamed = group("directory_group_ENG", &o);
    renamed["name"] = json!("Platform");
    let src = source(vec![
        event(
            1,
            "dsync.user.created",
            user("directory_user_ANN", &o, "active"),
        ),
        event(2, "dsync.group.created", group("directory_group_ENG", &o)),
        membership(
            3,
            "dsync.group.user_added",
            "directory_user_ANN",
            "directory_group_ENG",
            &o,
        ),
        // Each repeat or unchanged update below publishes nothing.
        membership(
            4,
            "dsync.group.user_added",
            "directory_user_ANN",
            "directory_group_ENG",
            &o,
        ),
        event(5, "dsync.group.updated", group("directory_group_ENG", &o)),
        event(6, "dsync.group.updated", renamed),
        membership(
            7,
            "dsync.group.user_removed",
            "directory_user_ANN",
            "directory_group_ENG",
            &o,
        ),
        membership(
            8,
            "dsync.group.user_removed",
            "directory_user_ANN",
            "directory_group_ENG",
            &o,
        ),
        // A user added to a group the sync has not seen creates it too.
        membership(
            9,
            "dsync.group.user_added",
            "directory_user_ANN",
            "directory_group_OPS",
            &o,
        ),
        event(10, "dsync.group.deleted", group("directory_group_OPS", &o)),
        event(11, "dsync.group.deleted", group("directory_group_OPS", &o)),
    ]);
    assert_eq!(sync_directory(&s, &src, &nobody()).await.unwrap(), 11);
    let t = tenant_of(&s, &o).await;
    let actor = json!({ "kind": "directory" });
    let (eng, ops, ann) = (
        "directory_group_eng",
        "directory_group_ops",
        "directory_user_ann",
    );
    let expected = [
        (
            "team.created.v1",
            json!({ "team": eng, "source": "directory", "actor": actor }),
        ),
        (
            "team.member_added.v1",
            json!({ "team": eng, "member": ann, "actor": actor }),
        ),
        ("team.updated.v1", json!({ "team": eng, "actor": actor })),
        (
            "team.member_removed.v1",
            json!({ "team": eng, "member": ann, "actor": actor }),
        ),
        (
            "team.created.v1",
            json!({ "team": ops, "source": "directory", "actor": actor }),
        ),
        (
            "team.member_added.v1",
            json!({ "team": ops, "member": ann, "actor": actor }),
        ),
        ("team.deleted.v1", json!({ "team": ops, "actor": actor })),
    ]
    .map(|(k, v)| (k.to_owned(), v));
    assert_eq!(team_events(&s, &t).await, expected);
    // The cursor holds: the batch sent again applies and publishes nothing.
    assert_eq!(sync_directory(&s, &src, &nobody()).await.unwrap(), 0);
    assert_eq!(team_events(&s, &t).await, expected);
}

#[tokio::test]
#[ignore]
async fn the_directory_never_takes_over_a_hand_made_team() {
    let _turn = SYNC.lock().await;
    let s = app_store().await;
    let o = org();
    let t = seed_directory(&s, &o, &nobody()).await;
    // A hand-made team whose id a directory group would map to.
    let mut tx = s.begin(&t).await.unwrap();
    sqlx::query("insert into teams (tenant_id, id, name) values ($1, 'directory_group_x', 'Mine')")
        .bind(t.as_str())
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let src = source(vec![
        event(10, "dsync.group.created", group("directory_group_X", &o)),
        membership(
            11,
            "dsync.group.user_added",
            "directory_user_BOB",
            "directory_group_X",
            &o,
        ),
        event(12, "dsync.group.deleted", group("directory_group_X", &o)),
    ]);
    sync_directory(&s, &src, &nobody()).await.unwrap();
    let mut tx = s.begin(&t).await.unwrap();
    let row: (String, Option<String>, String, i64) = sqlx::query_as(
        "select name, workos_group_id, source, (select count(*) from team_members tm \
         where tm.tenant_id = t.tenant_id and tm.team_id = t.id) from teams t \
         where tenant_id = $1 and id = 'directory_group_x'",
    )
    .bind(t.as_str())
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(row, ("Mine".into(), None, "manual".into(), 0));
}
