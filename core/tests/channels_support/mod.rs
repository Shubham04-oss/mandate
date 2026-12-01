//! Shared by the `channels_*` tests: a fake Slack, a fake guard, a fake eve, and seeding.
// Each channels_* binary uses a different subset of these helpers.
#![allow(dead_code)]
use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::Request;
use ed25519_dalek::SigningKey;
use mandate::channels::credentials::MemoryStore;
use mandate::channels::slack::{ApiBody, FileBody, SlackApi};
use mandate::channels::{ChannelError, CredentialKey, CredentialStore, Secret};
use mandate::guard::{Guard, GuardError, Verdict};
use mandate::ids::TenantId;
use mandate::store::Store;
use serde_json::{Map, Value, json};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use url::Url;
use uuid::Uuid;

pub const REAL_TOKEN: &str = "xoxb-real-planted-token-9f8e7d";

pub fn signing() -> SigningKey {
    SigningKey::from_bytes(&[7; 32])
}

/// A fresh Slack team id: route tables are global, so every test has its own workspace.
pub fn team() -> String {
    format!(
        "T{}",
        Uuid::new_v4().simple().to_string()[..10].to_uppercase()
    )
}

/// One call the fake Slack received.
#[derive(Clone)]
pub struct Call {
    pub token: String,
    pub method: String,
    pub fields: Map<String, Value>,
}

/// Records every call; answers `ok` with a fixed `ts` unless told otherwise.
#[derive(Default)]
pub struct FakeSlack {
    pub calls: Mutex<Vec<Call>>,
    pub answers: Mutex<Vec<(String, Value)>>,
    pub uploads: Mutex<Vec<(String, Vec<u8>)>>,
}

impl FakeSlack {
    pub fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    pub fn methods(&self) -> Vec<String> {
        self.calls().into_iter().map(|c| c.method).collect()
    }

    pub fn answer(&self, method: &str, v: Value) {
        self.answers.lock().unwrap().push((method.into(), v));
    }
}

#[async_trait]
impl SlackApi for FakeSlack {
    async fn call(
        &self,
        token: &Secret,
        method: &str,
        body: &ApiBody,
    ) -> Result<Value, ChannelError> {
        self.calls.lock().unwrap().push(Call {
            token: token.expose().to_owned(),
            method: method.to_owned(),
            fields: body.fields.clone(),
        });
        let canned = self
            .answers
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(m, _)| m == method)
            .map(|(_, v)| v.clone());
        Ok(canned.unwrap_or_else(
            || json!({ "ok": true, "channel": body.fields.get("channel"), "ts": "1700.0001" }),
        ))
    }

    async fn exchange(&self, method: &str, form: &[(&str, &str)]) -> Result<Value, ChannelError> {
        let mut fields = Map::new();
        for (k, v) in form {
            fields.insert((*k).into(), json!(v));
        }
        self.calls.lock().unwrap().push(Call {
            token: String::new(),
            method: method.to_owned(),
            fields,
        });
        Ok(self
            .answers
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(m, _)| m == method)
            .map(|(_, v)| v.clone())
            .unwrap_or(json!({ "ok": false })))
    }

    async fn file(&self, token: &Secret, url: &Url) -> Result<FileBody, ChannelError> {
        assert_eq!(url.host_str(), Some("files.slack.com"));
        self.calls.lock().unwrap().push(Call {
            token: token.expose().to_owned(),
            method: format!("file:{}", url.path().trim_start_matches('/')),
            fields: Map::new(),
        });
        Ok(FileBody {
            content_type: Some("text/plain".into()),
            bytes: Bytes::from_static(b"file"),
        })
    }

    async fn upload(
        &self,
        token: &Secret,
        url: &Url,
        _: Option<&str>,
        bytes: Bytes,
    ) -> Result<(u16, Bytes), ChannelError> {
        self.uploads
            .lock()
            .unwrap()
            .push((format!("{}|{url}", token.expose()), bytes.to_vec()));
        Ok((200, Bytes::from_static(b"OK")))
    }
}

/// The address `FakeGuard` masks.
pub const EMAIL: &str = "ann@example.com";

/// Blocks any text containing `SECRET`, fails on `GUARDFAIL`, masks `ann@example.com` as
/// `{EMAIL}`, passes the rest; records each text.
#[derive(Default)]
pub struct FakeGuard(pub Mutex<Vec<String>>);

#[async_trait]
impl Guard for FakeGuard {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        self.0.lock().unwrap().push(text.to_owned());
        if text.contains("GUARDFAIL") {
            return Err(GuardError("down".into()));
        }
        Ok(if text.contains("SECRET") {
            Verdict::Block
        } else if text.contains(EMAIL) {
            Verdict::Mask(text.replace(EMAIL, "{EMAIL}"))
        } else {
            Verdict::Pass
        })
    }
}

/// A stored real token for an installation.
pub async fn store_token(creds: &MemoryStore, t: &TenantId, installation: Uuid) {
    creds
        .put(
            &CredentialKey {
                tenant: t.clone(),
                installation,
            },
            &Secret::new(REAL_TOKEN.into()),
        )
        .await
        .unwrap();
}

/// A live Slack installation of `team` for `t`, with its route; `agent` is its team bot.
pub async fn install(s: &Store, t: &TenantId, team: &str, agent: Option<&str>) -> Uuid {
    let id = Uuid::new_v4();
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query(
        "insert into channel_installations (tenant_id, id, kind, external_id, agent, credential_ref, installed_by) \
         values ($1, $2, 'slack', $3, $4, 'ref', 'ann')",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(team)
    .bind(agent)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "insert into channel_installation_routes (kind, external_id, tenant_id, installation) \
         values ('slack', $1, $2, $3)",
    )
    .bind(team)
    .bind(t.as_str())
    .bind(id)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

/// Links Slack user `<team>:<user>` to `member` in `t`.
pub async fn link(s: &Store, t: &TenantId, member: &str, external: &str) {
    let mut tx = s.begin(t).await.unwrap();
    let user = mandate::channels::ExternalUser {
        kind: mandate::channels::ChannelKind::Slack,
        id: mandate::channels::ExternalId::parse(external).unwrap(),
    };
    assert!(
        mandate::channels::identity::link(
            &mut tx,
            &mandate::ids::MemberId::parse(member).unwrap(),
            &user,
            "oauth"
        )
        .await
        .unwrap()
    );
    tx.commit().await.unwrap();
}

/// What a fake eve received.
#[derive(Clone)]
pub struct Received {
    pub path: String,
    pub headers: http::HeaderMap,
    pub body: Vec<u8>,
}

/// An eve that records each request and answers `status` with `{"ok":true}`.
pub async fn fake_eve(status: u16) -> (Url, Arc<Mutex<Vec<Received>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = axum::Router::new().fallback(move |req: Request| {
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
                http::StatusCode::from_u16(status).unwrap(),
                axum::Json(json!({ "ok": true })),
            )
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    (Url::parse(&format!("http://{addr}")).unwrap(), seen)
}

/// eve's address on the private network, as the core sees it (never loopback).
pub fn eve_peer() -> SocketAddr {
    "10.0.1.20:51000".parse().unwrap()
}

/// `(type, data)` of the tenant's outbox, in publish order.
pub async fn outbox(s: &Store, t: &TenantId) -> Vec<(String, Value)> {
    let mut tx = s.begin(t).await.unwrap();
    let rows: Vec<(String, sqlx::types::Json<Value>)> =
        sqlx::query_as("select type, data from outbox order by seq")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    rows.into_iter().map(|(k, d)| (k, d.0)).collect()
}

/// Makes every outbox insert for a tenant whose id starts with `poison-` fail, so a test can show
/// a state change and its event commit together or not at all.
pub async fn install_poison() {
    sqlx::raw_sql(
        // the grants lock of common::app_store: concurrent DDL on outbox fails one side
        "begin; select pg_advisory_xact_lock(4242); \
         create or replace function mandate_test_poison() returns trigger language plpgsql as $$ \
         begin if new.tenant_id like 'poison-%' then raise exception 'poisoned outbox'; end if; \
         return new; end $$; \
         drop trigger if exists mandate_test_poison on outbox; \
         create trigger mandate_test_poison before insert on outbox \
         for each row execute function mandate_test_poison(); commit;",
    )
    .execute(&crate::common::admin_pool().await)
    .await
    .unwrap();
}

pub fn poisoned_tenant() -> TenantId {
    TenantId::parse(&format!("poison-{}", Uuid::new_v4().simple())).unwrap()
}
