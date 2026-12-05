//! The channel proxy (docs/channels.md 6.3, 7): every Slack Web API call eve makes comes here.
//! Each call is re-checked (proxy key, installation, method, live thread), guarded on the way
//! out, and only then sent with the installation's real token, which eve never sees.
use super::identity;
use super::slack::{
    ApiBody, DUMMY_TOKEN_PREFIX, FILES_ORIGIN, SlackApi, VISIBLE_FIELDS, strip_fetched_urls,
};
use super::{
    Adapter, ChannelError, ChannelKind, CredentialKey, CredentialStore, ExternalId, InstallKey,
    Installation, MessageRef, Outbound, Secret, private_peer,
};
use crate::events::{self, Event, WithheldReason};
use crate::gate::args_hash;
use crate::guard::{Guard, NOTICE, screen};
use crate::ids::{AgentId, MemberId, SpaceId, ToolId};
use crate::settings::{self, Streaming};
use crate::store::{self, AuditEntry, Store, StoreError};
use axum::extract::{OriginalUri, Path, Request, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use http::{HeaderMap, StatusCode, header};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tracing::Instrument;
use tracing::field::Empty;
use url::Url;
use uuid::Uuid;

pub const PROXY_KEY_HEADER: &str = "x-mandate-proxy-key";
const MAX_BODY: usize = 1024 * 1024;
const MAX_UPLOAD: usize = 10 * 1024 * 1024;
// A live thread: the provider's own reply window, and the most a binding is trusted for.
const LIVE_THREAD: &str = "24 hours";
const TOKEN_CACHE: Duration = Duration::from_secs(5 * 60);
const UPLOAD_TTL: Duration = Duration::from_secs(10 * 60);
// Stream state is dropped once a message has been quiet this long.
const STREAM_TTL: Duration = Duration::from_secs(2 * 60 * 60);
/// The most text the proxy holds for one streamed or edited message (Slack's 40,000 characters
/// fit in any script).
pub const MAX_STREAM_TEXT: usize = 160 * 1024;
/// The most streamed or edited messages held per installation; the oldest makes room.
pub const MAX_STREAMS: usize = 128;
const UPLOADS_PATH: &str = "/private/v1/channels/slack/uploads/";
// Fields that would let a message pass as someone else, or make Slack fetch a URL the model chose.
// `file_ids` would share any file the bot can read; eve's own uploads go by completeUploadExternal.
const STRIPPED: &[&str] = &[
    "username",
    "icon_url",
    "icon_emoji",
    "as_user",
    "token",
    "file_ids",
];
// An upload's name stands in for one the guard would not pass; its alt text is never sent.
const UPLOAD_NAME: &str = "reply.txt";
const UPLOAD_UNSHOWN: &[&str] = &["alt_txt", "alt_text"];
const UNFURLS: &[&str] = &["chat.postMessage", "chat.postEphemeral", "chat.update"];
// Every key a Slack method names its target channel by (`channels` is a comma-separated list).
const CHANNEL_KEYS: &[&str] = &["channel", "channel_id", "channels"];
// The only methods that may name no channel; every other one must name exactly one live channel.
const NO_CHANNEL: &[&str] = &[
    "auth.test",
    "files.getUploadURLExternal",
    "conversations.open",
];
// Every method that acts on one message, and the key it names that message's ts by.
const MESSAGE_TS: &[(&str, &str)] = &[
    ("chat.update", "ts"),
    ("chat.delete", "ts"),
    ("chat.appendStream", "ts"),
    ("chat.stopStream", "ts"),
    ("reactions.add", "timestamp"),
    ("reactions.remove", "timestamp"),
];
const MAX_TS: usize = 32;

fn locked<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A Slack-shaped refusal: eve's Slack client reads `ok` and `error`.
fn refused(reason: &str) -> Response {
    Json(json!({ "ok": false, "error": format!("mandate_{reason}") })).into_response()
}

/// An upload URL Slack gave, kept in process under a random id; never logged.
struct Upload {
    url: Url,
    installation: Uuid,
    file: String,
    at: Instant,
}

/// An upload the guard blocked: no channel is known until eve completes it, so it is audited then.
struct Blocked {
    reason: &'static str,
    hash: [u8; 32],
    at: Instant,
}

/// One message eve edits or streams: the text so far (guarded), when it was last guarded, and
/// whether it was withheld or masked. `latest` lets a newer `chat.update` supersede a waiting one.
struct Slot {
    latest: AtomicU64,
    created: Instant,
    /// `chat.startStream` opened it, so stream pieces may follow.
    stream: bool,
    state: tokio::sync::Mutex<Msg>,
}

#[derive(Default)]
struct Msg {
    text: String,
    last: Option<Instant>,
    withheld: bool,
    /// The guard masked it: a piece can't carry the masks, so the rest is held for the stop.
    masked: bool,
}

type MsgKey = (Uuid, String, String);

pub struct Proxy {
    store: Store,
    key: Secret,
    creds: Arc<dyn CredentialStore>,
    slack: Arc<dyn SlackApi>,
    adapter: Arc<dyn Adapter>,
    guard: Arc<dyn Guard>,
    /// eve's view of the core's private origin, for the upload URLs it is handed.
    private_base: Option<String>,
    /// At most one guard pass per message per this long.
    pace: Duration,
    tokens: Mutex<HashMap<Uuid, (Secret, Instant)>>,
    // ponytail: one core task; the upload and stream maps move to a table when the core runs more.
    uploads: Mutex<HashMap<String, Upload>>,
    blocked: Mutex<HashMap<(Uuid, String), Blocked>>,
    messages: Mutex<HashMap<MsgKey, Arc<Slot>>>,
}

/// Why a call was refused before reaching Slack.
enum Denied {
    Unauthorized,
    NotInstalled,
}

impl Proxy {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        store: Store,
        key: Secret,
        creds: Arc<dyn CredentialStore>,
        slack: Arc<dyn SlackApi>,
        adapter: Arc<dyn Adapter>,
        guard: Arc<dyn Guard>,
        private_base: Option<String>,
        pace: Duration,
    ) -> Arc<Proxy> {
        Arc::new(Proxy {
            store,
            key,
            creds,
            slack,
            adapter,
            guard,
            private_base: private_base.map(|b| b.trim_end_matches('/').to_owned()),
            pace,
            tokens: Mutex::new(HashMap::new()),
            uploads: Mutex::new(HashMap::new()),
            blocked: Mutex::new(HashMap::new()),
            messages: Mutex::new(HashMap::new()),
        })
    }

    /// Peer, proxy key (constant time) and the installation the dummy bot token selects.
    async fn authorize(
        &self,
        ext: &http::Extensions,
        headers: &HeaderMap,
    ) -> Result<Installation, Denied> {
        if !private_peer(ext) {
            return Err(Denied::Unauthorized);
        }
        let given = headers
            .get(PROXY_KEY_HEADER)
            .map(|v| v.as_bytes())
            .unwrap_or_default();
        if !bool::from(given.ct_eq(self.key.expose().as_bytes())) {
            return Err(Denied::Unauthorized);
        }
        let team = headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .and_then(|t| t.strip_prefix(DUMMY_TOKEN_PREFIX))
            .and_then(|t| ExternalId::parse(t).ok())
            .ok_or(Denied::Unauthorized)?;
        let key = InstallKey::Team(team);
        match identity::resolve(&self.store, ChannelKind::Slack, &key, None).await {
            Ok(Some(i)) => Ok(i),
            Ok(None) => Err(Denied::NotInstalled),
            Err(e) => {
                tracing::error!(error = %e, "proxy installation lookup failed");
                Err(Denied::NotInstalled)
            }
        }
    }

    /// The installation's real token, cached briefly; removal is enforced by `authorize`.
    async fn token(&self, inst: &Installation) -> Result<Secret, ChannelError> {
        if let Some((s, at)) = locked(&self.tokens).get(&inst.id)
            && at.elapsed() < TOKEN_CACHE
        {
            return Ok(s.clone());
        }
        let key = CredentialKey {
            tenant: inst.tenant.clone(),
            installation: inst.id,
        };
        let s = self.creds.get(&key).await?;
        locked(&self.tokens).insert(inst.id, (s.clone(), Instant::now()));
        Ok(s)
    }

    /// True when the installation has a thread in this channel that heard from a person in the
    /// last 24 hours (a handoff's DM counts once the core bound it).
    async fn live_channel(&self, inst: &Installation, channel: &str) -> Result<bool, StoreError> {
        let mut tx = self.store.begin(&inst.tenant).await?;
        let live: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "select exists (select 1 from channel_spaces s join channel_threads t \
               on t.tenant_id = s.tenant_id and t.space = s.id \
             where s.tenant_id = current_setting('mandate.tenant', true) and s.installation = $1 \
               and s.external_id = $2 and t.last_inbound_at > now() - interval '{LIVE_THREAD}')"
        )))
        .bind(inst.id)
        .bind(channel)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(live)
    }

    /// True when `<channel>:<ts>` is a message the core posted itself (an approval card).
    async fn core_message(
        &self,
        inst: &Installation,
        channel: &str,
        ts: &str,
    ) -> Result<bool, StoreError> {
        // Every card the core posted has a valid ref, so one that won't parse is not one.
        let Ok(card) = MessageRef::parse(&format!("{channel}:{ts}")) else {
            return Ok(false);
        };
        let mut tx = self.store.begin(&inst.tenant).await?;
        let ours = identity::core_card(&mut tx, inst.id, &card).await?;
        tx.commit().await?;
        Ok(ours)
    }

    /// `POST /private/v1/channels/slack/api/{method}`.
    async fn api(&self, method: &str, req: Request) -> (&'static str, &'static str, Response) {
        let inst = match self.authorize(req.extensions(), req.headers()).await {
            Ok(i) => i,
            Err(Denied::Unauthorized) => return ("other", "refused", refused("unauthorized")),
            Err(Denied::NotInstalled) => return ("other", "refused", refused("not_installed")),
        };
        crate::telemetry::record_tenant(inst.tenant.as_str());
        let Some(rule) = self.adapter.outbound(method) else {
            return ("other", "refused", refused("method_not_allowed"));
        };
        let content_type = req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let Ok(bytes) = axum::body::to_bytes(req.into_body(), MAX_BODY).await else {
            return (rule.name, "refused", refused("invalid"));
        };
        let Ok(mut body) = ApiBody::parse(content_type.as_deref(), &bytes) else {
            return (rule.name, "refused", refused("invalid"));
        };
        let (outcome, res) = match self.call(&inst, rule, &mut body).await {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!(error = %e, method = rule.name, "proxy call failed");
                ("error", refused("unavailable"))
            }
        };
        (rule.name, outcome, res)
    }

    async fn call(
        &self,
        inst: &Installation,
        rule: Outbound,
        body: &mut ApiBody,
    ) -> Result<(&'static str, Response), ChannelError> {
        for f in STRIPPED {
            body.fields.remove(*f);
        }
        strip_fetched_urls(&mut body.fields);
        let channel = match targets(body).as_deref() {
            Some([]) if NO_CHANNEL.contains(&rule.name) => None,
            Some([one]) => {
                if !self.live_channel(inst, one).await? {
                    return Ok(("refused", refused("channel_not_bound")));
                }
                Some(one.clone())
            }
            _ => return Ok(("refused", refused("invalid"))),
        };
        // eve never touches the core's own cards: a guard block or masked stop on one would have
        // the core itself rewrite it.
        if let Some((_, key)) = MESSAGE_TS.iter().find(|(m, _)| *m == rule.name) {
            let Some(ts) = body.str(key).filter(|t| slack_ts(t)) else {
                return Ok(("refused", refused("invalid")));
            };
            if let Some(c) = &channel
                && self.core_message(inst, c, ts).await?
            {
                return Ok(("refused", refused("not_allowed")));
            }
        }
        if UNFURLS.contains(&rule.name) {
            body.fields.insert("unfurl_links".into(), json!(false));
            body.fields.insert("unfurl_media".into(), json!(false));
        }
        let fields = Value::Object(body.fields.clone());
        let Ok(text) = self.adapter.visible_text(rule.name, &fields) else {
            return Ok(("refused", refused("invalid")));
        };
        let channel = channel.unwrap_or_default();
        if rule.name == "files.completeUploadExternal" {
            let blocked = self.take_blocked(inst, body);
            if !blocked.is_empty() {
                let thread_ts = body.str("thread_ts").map(str::to_owned);
                for b in blocked {
                    self.withhold(inst, &channel, thread_ts.as_deref(), b.reason, &b.hash)
                        .await?;
                }
                return Ok(("withheld", refused("withheld")));
            }
        }
        if rule.stream || rule.name == "chat.update" {
            return self.piece(inst, rule, &channel, body, text).await;
        }
        if rule.guarded && !text.trim().is_empty() {
            let thread_ts = body.str("thread_ts").map(str::to_owned);
            let post = matches!(rule.name, "chat.postMessage" | "chat.postEphemeral");
            let reason = match screen(self.guard.as_ref(), &text).await {
                Ok(None) => None,
                Ok(Some(masked)) if post => {
                    self.masked(inst, &channel, thread_ts.as_deref(), &hash(&text))
                        .await?;
                    show_only(body, &masked);
                    let answer = self.send(inst, rule.name, body).await?;
                    return Ok(("masked", Json(answer).into_response()));
                }
                // Only a post's text can be swapped whole; elsewhere a mask withholds (fail closed).
                Ok(Some(_)) => Some("guard_blocked"),
                Err(reason) => Some(reason),
            };
            if let Some(reason) = reason {
                self.withhold(inst, &channel, thread_ts.as_deref(), reason, &hash(&text))
                    .await?;
                if post {
                    strip_shown(body);
                    body.fields.insert("text".into(), json!(NOTICE));
                    self.send(inst, rule.name, body).await?;
                }
                return Ok(("withheld", refused("withheld")));
            }
        }
        if rule.name == "files.getUploadURLExternal" {
            for f in UPLOAD_UNSHOWN {
                body.fields.remove(*f);
            }
            // Slack shows the name in the channel when no title is given.
            let name = body.str("filename").map(str::to_owned);
            if let Some(n) = name
                && !matches!(screen(self.guard.as_ref(), &n).await, Ok(None))
            {
                body.fields.insert("filename".into(), json!(UPLOAD_NAME));
            }
        }
        let mut answer = self.send(inst, rule.name, body).await?;
        if rule.name == "files.getUploadURLExternal" && !self.rewrite_upload(inst, &mut answer) {
            return Ok(("refused", refused("invalid")));
        }
        Ok(("sent", Json(answer).into_response()))
    }

    async fn send(
        &self,
        inst: &Installation,
        method: &str,
        body: &ApiBody,
    ) -> Result<Value, ChannelError> {
        let token = self.token(inst).await?;
        self.slack.call(&token, method, body).await
    }

    /// Swaps Slack's upload URL for a proxy one; the real URL stays here for 10 minutes.
    fn rewrite_upload(&self, inst: &Installation, answer: &mut Value) -> bool {
        let Some(real) = answer["upload_url"].as_str() else {
            return true;
        };
        let Some(file) = answer["file_id"].as_str().map(str::to_owned) else {
            return false;
        };
        let (Ok(url), Some(base)) = (Url::parse(real), &self.private_base) else {
            return false;
        };
        if url.scheme() != "https" || url.host_str() != Some("files.slack.com") {
            return false;
        }
        let id = Uuid::new_v4().simple().to_string();
        answer["upload_url"] = json!(format!("{base}{UPLOADS_PATH}{id}"));
        let mut uploads = locked(&self.uploads);
        uploads.retain(|_, u| u.at.elapsed() < UPLOAD_TTL);
        uploads.insert(
            id,
            Upload {
                url,
                installation: inst.id,
                file,
                at: Instant::now(),
            },
        );
        true
    }

    /// The blocked uploads among the files a `files.completeUploadExternal` shares, taken once.
    fn take_blocked(&self, inst: &Installation, body: &ApiBody) -> Vec<Blocked> {
        let mut blocked = locked(&self.blocked);
        let before = blocked.len();
        blocked.retain(|_, b| b.at.elapsed() < UPLOAD_TTL);
        if blocked.len() < before {
            // ponytail: kept in process; an upload eve never completes is dropped unaudited.
            tracing::warn!(
                dropped = before - blocked.len(),
                "withheld uploads were never completed"
            );
        }
        let ids = body
            .fields
            .get("files")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|f| f["id"].as_str());
        ids.filter_map(|id| blocked.remove(&(inst.id, id.to_owned())))
            .collect()
    }

    /// The message's state, made if new; an installation holding `MAX_STREAMS` drops its oldest,
    /// whose later stream pieces are then refused and whose edits are guarded whole as ever.
    fn slot(&self, key: MsgKey, stream: bool) -> Arc<Slot> {
        let mut m = locked(&self.messages);
        m.retain(|_, s| s.created.elapsed() < STREAM_TTL);
        if !m.contains_key(&key) && m.keys().filter(|k| k.0 == key.0).count() >= MAX_STREAMS {
            let oldest = m
                .iter()
                .filter(|(k, _)| k.0 == key.0)
                .min_by_key(|(_, s)| s.created)
                .map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                m.remove(&k);
            }
        }
        m.entry(key)
            .or_insert_with(|| {
                Arc::new(Slot {
                    latest: AtomicU64::new(0),
                    created: Instant::now(),
                    stream,
                    state: tokio::sync::Mutex::new(Msg::default()),
                })
            })
            .clone()
    }

    /// A stream `chat.startStream` opened and the proxy still holds; pieces go to no other ts.
    fn stream(&self, key: &MsgKey) -> Option<Arc<Slot>> {
        locked(&self.messages)
            .get(key)
            .filter(|s| s.stream && s.created.elapsed() < STREAM_TTL)
            .cloned()
    }

    /// A streamed piece or an edit of a message: the whole text so far is guarded each pass, at
    /// most once per `pace` per message; a withheld message sends nothing more.
    async fn piece(
        &self,
        inst: &Installation,
        rule: Outbound,
        channel: &str,
        body: &mut ApiBody,
        text: String,
    ) -> Result<(&'static str, Response), ChannelError> {
        let streaming = {
            let mut tx = self.store.begin(&inst.tenant).await?;
            let s = settings::streaming(&mut tx, ChannelKind::Slack).await?;
            tx.commit().await.map_err(StoreError::from)?;
            s
        };
        if text.len() > MAX_STREAM_TEXT {
            return Ok(("refused", refused("too_long")));
        }
        if rule.name == "chat.startStream" {
            return self
                .start_stream(inst, channel, body, text, streaming)
                .await;
        }
        let Some(ts) = body.str("ts").map(str::to_owned) else {
            return Ok(("refused", refused("invalid")));
        };
        let held = || Json(json!({ "ok": true, "channel": channel, "ts": ts })).into_response();
        let edit = rule.name == "chat.update";
        let key = (inst.id, channel.to_owned(), ts.clone());
        let slot = match edit {
            true => self.slot(key, false),
            false => match self.stream(&key) {
                Some(s) => s,
                None => return Ok(("refused", refused("invalid"))),
            },
        };
        let seq = slot.latest.fetch_add(1, Ordering::SeqCst) + 1;
        let mut msg = slot.state.lock().await;
        let superseded = |s: &Slot| edit && s.latest.load(Ordering::SeqCst) != seq;
        if msg.withheld || superseded(&slot) {
            return Ok(("withheld", held()));
        }
        let full = match edit {
            true => text,
            false => format!("{}{text}", msg.text),
        };
        if full.len() > MAX_STREAM_TEXT {
            return Ok(("refused", refused("too_long")));
        }
        let stop = rule.name == "chat.stopStream";
        if (streaming == Streaming::Off || msg.masked) && !edit && !stop {
            msg.text = full;
            let outcome = if msg.masked { "masked" } else { "withheld" };
            return Ok((outcome, held()));
        }
        if let Some(last) = msg.last {
            let wait = self.pace.saturating_sub(last.elapsed());
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
            }
            // A newer edit replaces this one whole: only the newest is guarded and sent.
            if superseded(&slot) {
                return Ok(("withheld", held()));
            }
        }
        let masked = match full.trim().is_empty() {
            true => None,
            false => match screen(self.guard.as_ref(), &full).await {
                Ok(m) => m,
                Err(reason) => {
                    msg.withheld = true;
                    self.withhold(inst, channel, None, reason, &hash(&full))
                        .await?;
                    self.replace_with_notice(inst, channel, &ts, rule.stream)
                        .await;
                    return Ok(("withheld", refused("withheld")));
                }
            },
        };
        let now_masked = masked.is_some();
        if now_masked && !msg.masked {
            // Once per message, by the hash of the first text masked.
            self.masked(inst, channel, None, &hash(&full)).await?;
            msg.masked = true;
        }
        let outcome = if msg.masked { "masked" } else { "sent" };
        if now_masked && !edit && !stop {
            msg.text = full;
            return Ok((outcome, held()));
        }
        let out = masked.unwrap_or_else(|| full.clone());
        if streaming == Streaming::Off && stop {
            // Every piece was held: the guarded whole goes out once, with the stop.
            body.fields.remove("chunks");
            if msg.masked {
                strip_shown(body);
            }
            body.fields.insert("markdown_text".into(), json!(out));
        } else if stop && msg.masked {
            // The stream showed only what passed: stop it bare and put the masked whole in its place.
            strip_shown(body);
            msg.text = full;
            let answer = self.send(inst, rule.name, body).await?;
            self.send(inst, "chat.update", &replacement(channel, &ts, &out))
                .await?;
            return Ok((outcome, Json(answer).into_response()));
        } else if edit && now_masked {
            show_only(body, &out);
        }
        msg.text = full;
        msg.last = Some(Instant::now());
        let answer = self.send(inst, rule.name, body).await?;
        Ok((outcome, Json(answer).into_response()))
    }

    async fn start_stream(
        &self,
        inst: &Installation,
        channel: &str,
        body: &mut ApiBody,
        text: String,
        streaming: Streaming,
    ) -> Result<(&'static str, Response), ChannelError> {
        let thread_ts = body.str("thread_ts").map(str::to_owned);
        let mut masked = false;
        if streaming == Streaming::Off {
            body.fields.remove("markdown_text");
            body.fields.remove("chunks");
        } else if !text.trim().is_empty() {
            match screen(self.guard.as_ref(), &text).await {
                Ok(None) => {}
                // It starts empty; the masked whole goes out with the stop.
                Ok(Some(_)) => {
                    self.masked(inst, channel, thread_ts.as_deref(), &hash(&text))
                        .await?;
                    strip_shown(body);
                    masked = true;
                }
                Err(reason) => {
                    self.withhold(inst, channel, thread_ts.as_deref(), reason, &hash(&text))
                        .await?;
                    return Ok(("withheld", refused("withheld")));
                }
            }
        }
        let answer = self.send(inst, "chat.startStream", body).await?;
        if let Some(ts) = answer["ts"].as_str().filter(|t| slack_ts(t)) {
            let slot = self.slot((inst.id, channel.to_owned(), ts.to_owned()), true);
            let mut msg = slot.state.lock().await;
            msg.text = text;
            msg.last = (streaming == Streaming::On).then(Instant::now);
            msg.masked = masked;
        }
        let outcome = if masked { "masked" } else { "sent" };
        Ok((outcome, Json(answer).into_response()))
    }

    /// Stops a withheld stream and puts the guard's notice in its place; failures are logged,
    /// since the message is already withheld either way.
    async fn replace_with_notice(
        &self,
        inst: &Installation,
        channel: &str,
        ts: &str,
        stream: bool,
    ) {
        let mut stop = Map::new();
        stop.insert("channel".into(), json!(channel));
        stop.insert("ts".into(), json!(ts));
        if stream
            && self
                .send(inst, "chat.stopStream", &ApiBody::json(stop))
                .await
                .is_err()
        {
            tracing::warn!("could not stop a withheld stream");
        }
        let notice = replacement(channel, ts, NOTICE);
        if self.send(inst, "chat.update", &notice).await.is_err() {
            tracing::warn!("could not replace a withheld message with the notice");
        }
    }

    /// The audit row and `message.withheld.v1` of a withheld message, in one transaction, named
    /// for the agent and the latest speaker of the thread it was posted in.
    async fn withhold(
        &self,
        inst: &Installation,
        channel: &str,
        thread_ts: Option<&str>,
        reason: &'static str,
        hash: &[u8; 32],
    ) -> Result<(), StoreError> {
        let reason = match reason {
            "guard_blocked" => WithheldReason::GuardBlocked,
            _ => WithheldReason::GuardError,
        };
        self.audit(inst, channel, thread_ts, Some(reason), hash)
            .await
    }

    /// The audit row of a message sent masked (decision `masked`, by hash only); no event.
    async fn masked(
        &self,
        inst: &Installation,
        channel: &str,
        thread_ts: Option<&str>,
        hash: &[u8; 32],
    ) -> Result<(), StoreError> {
        self.audit(inst, channel, thread_ts, None, hash).await
    }

    /// The guard's audit row, named for the agent and the latest speaker of the thread: withheld
    /// with `reason` (and `message.withheld.v1` in the same transaction), or masked if `None`.
    async fn audit(
        &self,
        inst: &Installation,
        channel: &str,
        thread_ts: Option<&str>,
        reason: Option<WithheldReason>,
        hash: &[u8; 32],
    ) -> Result<(), StoreError> {
        let key = thread_ts.map(|t| format!("slack:{channel}:{t}"));
        let mut tx = self.store.begin(&inst.tenant).await?;
        let thread: Option<(String, Option<Uuid>, String)> = sqlx::query_as(
            "select t.agent, t.conversation, t.space from channel_threads t \
             join channel_spaces s on s.tenant_id = t.tenant_id and s.id = t.space \
             where t.tenant_id = current_setting('mandate.tenant', true) and t.installation = $1 \
               and s.external_id = $2 and ($3::text is null or t.thread_key = $3) \
             order by t.last_inbound_at desc limit 1",
        )
        .bind(inst.id)
        .bind(channel)
        .bind(key)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((agent, conversation, space)) = thread else {
            tracing::warn!("guarded a message in a channel with no thread");
            return Ok(());
        };
        let member: Option<String> = match conversation {
            Some(c) => {
                sqlx::query_scalar(
                    "select coalesce((select member from conversation_turns \
                       where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 \
                         and member is not null order by started_at desc limit 1), \
                     (select member from conversations \
                       where tenant_id = current_setting('mandate.tenant', true) and id = $1))",
                )
                .bind(c)
                .fetch_one(&mut *tx)
                .await?
            }
            None => None,
        };
        let agent = AgentId::parse(&agent)?;
        let member = member.map(|m| MemberId::parse(&m)).transpose()?;
        if let Some(m) = &member {
            let entry = AuditEntry {
                agent: agent.clone(),
                member: m.clone(),
                tool: ToolId::parse("guard.output")?,
                args_hash: *hash,
                decision: if reason.is_some() {
                    "withheld"
                } else {
                    "masked"
                }
                .into(),
                reason: reason.map(|r| r.as_str().to_owned()),
                approval_id: None,
                approved_by: None,
            };
            store::audit_in(&mut tx, &entry, SpaceId::parse(&space).ok().as_ref()).await?;
        }
        if let Some(reason) = reason {
            let event = Event::MessageWithheld {
                agent,
                kind: ChannelKind::Slack,
                reason,
                member,
                conversation,
            };
            events::publish(&mut tx, event).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// `GET /private/v1/channels/slack/files/{*path}`: only this team's files on files.slack.com.
    async fn file(&self, path: &str, req: Request) -> Response {
        let inst = match self.authorize(req.extensions(), req.headers()).await {
            Ok(i) => i,
            Err(_) => return StatusCode::UNAUTHORIZED.into_response(),
        };
        let Some(team) = inst.external_id.as_ref() else {
            return StatusCode::FORBIDDEN.into_response();
        };
        let Some(url) = team_file(path, team.as_str()) else {
            return StatusCode::FORBIDDEN.into_response();
        };
        let token = match self.token(&inst).await {
            Ok(t) => t,
            Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        };
        match self.slack.file(&token, &url).await {
            Ok(f) => {
                let mut r = f.bytes.into_response();
                if let Some(ct) = f.content_type.and_then(|c| c.parse().ok()) {
                    r.headers_mut().insert(header::CONTENT_TYPE, ct);
                }
                r
            }
            Err(ChannelError::Refused) => StatusCode::PAYLOAD_TOO_LARGE.into_response(),
            Err(ChannelError::Provider(404)) => StatusCode::NOT_FOUND.into_response(),
            Err(_) => StatusCode::BAD_GATEWAY.into_response(),
        }
    }

    /// `POST /private/v1/channels/slack/uploads/{upload}`: a long reply's bytes, guarded as text.
    async fn upload(&self, id: &str, req: Request) -> Response {
        let inst = match self.authorize(req.extensions(), req.headers()).await {
            Ok(i) => i,
            Err(_) => return StatusCode::UNAUTHORIZED.into_response(),
        };
        let found = {
            let mut uploads = locked(&self.uploads);
            match uploads.get(id) {
                Some(u) if u.installation == inst.id && u.at.elapsed() < UPLOAD_TTL => {
                    uploads.remove(id)
                }
                _ => None,
            }
        };
        let Some(Upload { url, file, .. }) = found else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let content_type = req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let Ok(bytes) = axum::body::to_bytes(req.into_body(), MAX_UPLOAD).await else {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        };
        // eve has no sandbox, so only text is uploaded; anything else is withheld.
        let verdict = match std::str::from_utf8(&bytes) {
            // ponytail: Slack fixed the upload's length with its URL, so a masked snippet is
            // withheld rather than resized.
            Ok(text) => match screen(self.guard.as_ref(), text).await {
                Ok(None) => Ok(()),
                Ok(Some(_)) => Err("guard_blocked"),
                Err(reason) => Err(reason),
            },
            Err(_) => Err("guard_blocked"),
        };
        if let Err(reason) = verdict {
            // Never sent; eve is told it went, so its completion names the channel to audit in.
            let blocked = Blocked {
                reason,
                hash: hash(&String::from_utf8_lossy(&bytes)),
                at: Instant::now(),
            };
            locked(&self.blocked).insert((inst.id, file), blocked);
            return (StatusCode::OK, "OK").into_response();
        }
        let token = match self.token(&inst).await {
            Ok(t) => t,
            Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        };
        match self
            .slack
            .upload(&token, &url, content_type.as_deref(), bytes)
            .await
        {
            Ok((status, body)) => (
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                body,
            )
                .into_response(),
            Err(_) => StatusCode::BAD_GATEWAY.into_response(),
        }
    }
}

/// Puts `shown` in place of everything a message shows: in `markdown_text` if it used that,
/// else in `text`.
// ponytail: a masked message goes out as its plain guarded text; its blocks and layout are dropped.
fn show_only(body: &mut ApiBody, shown: &str) {
    let field = match body.fields.contains_key("markdown_text") {
        true => "markdown_text",
        false => "text",
    };
    strip_shown(body);
    body.fields.insert(field.into(), json!(shown));
}

/// Removes every field the guard read, so nothing it saw goes out beside a masked or notice text.
fn strip_shown(body: &mut ApiBody) {
    for f in VISIBLE_FIELDS {
        body.fields.remove(*f);
    }
}

/// A `chat.update` that replaces a message's whole content with `text`.
fn replacement(channel: &str, ts: &str, text: &str) -> ApiBody {
    let mut f = Map::new();
    f.insert("channel".into(), json!(channel));
    f.insert("ts".into(), json!(ts));
    f.insert("text".into(), json!(text));
    f.insert("blocks".into(), json!([]));
    ApiBody::json(f)
}

/// A Slack message ts (`1700000000.000200`): digits and dots, short.
fn slack_ts(ts: &str) -> bool {
    !ts.is_empty() && ts.len() <= MAX_TS && ts.bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

/// The text hash a withheld message is audited by (the text itself is never stored).
fn hash(text: &str) -> [u8; 32] {
    args_hash(&Value::String(text.to_owned()))
}

/// Every channel a body names across its channel keys, each once; `None` if a key is not a string.
fn targets(body: &ApiBody) -> Option<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for key in CHANNEL_KEYS {
        let Some(v) = body.fields.get(*key) else {
            continue;
        };
        let v = v.as_str()?;
        let names = match *key {
            "channels" => v.split(',').map(str::trim).collect(),
            _ => vec![v],
        };
        for n in names {
            if !out.iter().any(|o| o == n) {
                out.push(n.to_owned());
            }
        }
    }
    Some(out)
}

/// The `files.slack.com` URL of a path to this team's files only: `files-pri/<team>-<file>/...`
/// (or the thumbnail and download forms), with nothing that could leave that origin or directory.
/// The URL returned is both the one checked and the one fetched.
pub fn team_file(path: &str, team: &str) -> Option<Url> {
    let mut parts = path.split('/');
    let (Some(root), Some(owner)) = (parts.next(), parts.next()) else {
        return None;
    };
    let clean = !path.contains("..")
        && !path.contains("//")
        && !path.contains('\\')
        && !path.contains(['?', '#', '@'])
        && path.bytes().all(|b| b.is_ascii_graphic());
    let ours = clean
        && matches!(root, "files-pri" | "files-tmb")
        && owner.strip_prefix(team).is_some_and(|r| r.starts_with('-'))
        && parts.next().is_some_and(|p| !p.is_empty());
    let url = Url::parse(FILES_ORIGIN).ok()?.join(path).ok()?;
    // Parsing resolves `%2e` dot segments: a path it changes in any way is refused.
    let same = url.path().strip_prefix('/') == Some(path)
        && url.query().is_none()
        && url.fragment().is_none()
        && url.host_str() == Some("files.slack.com");
    (ours && same).then_some(url)
}

async fn api(State(p): State<Arc<Proxy>>, Path(method): Path<String>, req: Request) -> Response {
    let span = tracing::info_span!(
        "channel.proxy",
        channel.kind = "slack",
        method = Empty,
        outcome = Empty,
        tenant.id = Empty
    );
    let (name, outcome, res) = p.api(&method, req).instrument(span.clone()).await;
    span.record("method", name);
    span.record("outcome", outcome);
    res
}

async fn file(
    State(p): State<Arc<Proxy>>,
    OriginalUri(uri): OriginalUri,
    req: Request,
) -> Response {
    // The raw (still percent-encoded) path, exactly as files.slack.com serves it.
    let path = uri
        .path()
        .strip_prefix("/private/v1/channels/slack/files/")
        .unwrap_or_default()
        .to_owned();
    let span = tracing::info_span!("channel.proxy", channel.kind = "slack", method = "file");
    p.file(&path, req).instrument(span).await
}

async fn upload(State(p): State<Arc<Proxy>>, Path(id): Path<String>, req: Request) -> Response {
    let span = tracing::info_span!("channel.proxy", channel.kind = "slack", method = "upload");
    p.upload(&id, req).instrument(span).await
}

/// The proxy's private routes; never through the tunnel, and each refuses a loopback peer.
pub fn private_routes(p: Arc<Proxy>) -> Router {
    Router::new()
        .route("/private/v1/channels/slack/api/{method}", post(api))
        .route("/private/v1/channels/slack/files/{*path}", get(file))
        .route("/private/v1/channels/slack/uploads/{upload}", post(upload))
        .with_state(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_masked_message_keeps_none_of_the_fields_the_guard_read() {
        let original = || {
            let mut f = Map::new();
            f.insert("channel".into(), json!("C1"));
            f.insert("thread_ts".into(), json!("1.1"));
            for v in VISIBLE_FIELDS {
                f.insert((*v).into(), json!("ann@example.com"));
            }
            f
        };
        let mut body = ApiBody::json(original());
        strip_shown(&mut body);
        let kept = json!({ "channel": "C1", "thread_ts": "1.1" });
        assert_eq!(Value::Object(body.fields), kept);
        // The masked copy goes in the field the message used, alone.
        let mut body = ApiBody::json(original());
        show_only(&mut body, "{EMAIL}");
        let shown = json!({ "channel": "C1", "thread_ts": "1.1", "markdown_text": "{EMAIL}" });
        assert_eq!(Value::Object(body.fields), shown);
    }

    #[test]
    fn only_this_teams_file_paths_are_fetched() {
        for ok in [
            "files-pri/T1-F1/a.txt",
            "files-pri/T1-F1/download/a.txt",
            "files-tmb/T1-F1-abc/a_64.png",
            "files-pri/T1-F1/a%20b.txt",
        ] {
            assert!(team_file(ok, "T1").is_some(), "{ok}");
        }
        for bad in [
            "files-pri/T2-F1/a.txt",
            "files-pri/T12-F1/a.txt",
            "files-pri/T1-F1/../T2-F2/a.txt",
            "https://evil.example/x",
            "files-pri/T1-F1",
            "files-pri/T1-F1/",
            "other/T1-F1/a.txt",
            "files-pri/T1-F1/a.txt?x=1",
            "files-pri/T1-F1//a",
            "files-pri/T1-F1/a b",
            "files-pri/T1-F1/%2e%2e/%2e%2e/files-pri/T2-F2/a.txt",
            "files-pri/T1-F1/.%2e/.%2e/files-pri/T2-F2/a.txt",
            "files-pri/T1-F1/%2E./%2E./files-pri/T2-F2/a.txt",
            "files-pri/T1-F1/%2e/a.txt",
            "",
        ] {
            assert!(team_file(bad, "T1").is_none(), "{bad}");
        }
    }
}
