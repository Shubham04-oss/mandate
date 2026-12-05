//! Slack (docs/channels.md 6.1, 6.3, 7): the adapter (signature, parsing, file URL rewriting, the
//! proxy's method table and visible text), the Web API client behind `SlackApi`, and
//! `SlackDeliver` for the cards the core posts itself.
use super::{
    Adapter, Card, CardState, ChannelError, ChannelKind, CredentialKey, CredentialStore, Deliver,
    Destination, ExternalId, ExternalUser, Inbound, InstallKey, Installation, MessageRef, Notice,
    NoticeAt, NoticeState, Outbound, Secret, Sender, SpaceKind, ThreadKey,
};
use crate::events::Decision;
use async_trait::async_trait;
use axum::body::Bytes;
use axum::response::{IntoResponse, Response};
use hmac::{Hmac, KeyInit, Mac};
use http::{HeaderMap, StatusCode, header};
use serde_json::{Map, Value, json};
use sha2::Sha256;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use time::OffsetDateTime;
use url::Url;

pub const API_BASE: &str = "https://slack.com/api/";
pub const FILES_ORIGIN: &str = "https://files.slack.com/";
/// The bot token eve sends: it only selects the installation (`xoxb-mandate-<team>`).
pub const DUMMY_TOKEN_PREFIX: &str = "xoxb-mandate-";
/// The `action_id` of the buttons on the core's approval cards.
pub const DECIDE_ACTION: &str = "mandate:decide";
/// eve's channel route (docs/channels.md 6.4).
pub const EVE_ROUTE: &str = "/eve/v1/slack";
/// Files eve may fetch through the proxy.
pub const MAX_FILE_BYTES: usize = 25 * 1024 * 1024;
// Slack signs a request with its send time; older ones may be replays (Slack's own advice).
const MAX_SKEW_SECS: i64 = 5 * 60;
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_DECISION_TOKEN: usize = 256;

/// A Web API body as eve sent it (form or JSON), as one JSON object: form fields that carry JSON
/// (blocks, attachments...) are parsed, so the guard sees them and nothing is passed unread.
/// No `Debug`: it holds message text.
#[derive(Clone, PartialEq)]
pub struct ApiBody {
    pub form: bool,
    pub fields: Map<String, Value>,
}

// @slack/web-api sends nested values JSON-encoded inside a form.
const STRUCTURED: &[&str] = &[
    "blocks",
    "attachments",
    "chunks",
    "prompts",
    "files",
    "loading_messages",
    "metadata",
];

impl ApiBody {
    pub fn json(fields: Map<String, Value>) -> ApiBody {
        ApiBody {
            form: false,
            fields,
        }
    }

    pub fn parse(content_type: Option<&str>, body: &[u8]) -> Result<ApiBody, ChannelError> {
        let form = content_type.is_some_and(|c| c.starts_with("application/x-www-form-urlencoded"));
        if body.iter().all(u8::is_ascii_whitespace) {
            return Ok(ApiBody {
                form,
                fields: Map::new(),
            });
        }
        if !form {
            let Ok(Value::Object(mut fields)) = serde_json::from_slice(body) else {
                return Err(ChannelError::Malformed);
            };
            // Slack also reads a JSON-encoded string here; parse it so the guard walks its blocks.
            for k in STRUCTURED {
                let parsed = match fields.get(*k) {
                    None | Some(Value::Array(_) | Value::Object(_)) => continue,
                    Some(Value::String(v)) => match serde_json::from_str::<Value>(v) {
                        Ok(j @ (Value::Array(_) | Value::Object(_))) => j,
                        _ => return Err(ChannelError::Malformed),
                    },
                    Some(_) => return Err(ChannelError::Malformed),
                };
                fields.insert((*k).to_owned(), parsed);
            }
            return Ok(ApiBody::json(fields));
        }
        let pairs: Vec<(String, String)> =
            serde_urlencoded::from_bytes(body).map_err(|_| ChannelError::Malformed)?;
        let mut fields = Map::new();
        for (k, v) in pairs {
            let parsed = match STRUCTURED.contains(&k.as_str()) {
                true => match serde_json::from_str::<Value>(&v) {
                    Ok(j @ (Value::Array(_) | Value::Object(_))) => j,
                    _ => return Err(ChannelError::Malformed),
                },
                false => Value::String(v),
            };
            fields.insert(k, parsed);
        }
        Ok(ApiBody { form: true, fields })
    }

    pub fn str(&self, key: &str) -> Option<&str> {
        self.fields.get(key).and_then(Value::as_str)
    }

    /// The bytes and content type to send on, in the encoding eve used.
    pub fn encode(&self) -> Result<(Vec<u8>, &'static str), ChannelError> {
        if !self.form {
            let bytes = serde_json::to_vec(&self.fields).map_err(|_| ChannelError::Malformed)?;
            return Ok((bytes, "application/json; charset=utf-8"));
        }
        let pairs: Vec<(&str, String)> = self
            .fields
            .iter()
            .map(|(k, v)| {
                let s = match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                (k.as_str(), s)
            })
            .collect();
        let s = serde_urlencoded::to_string(pairs).map_err(|_| ChannelError::Malformed)?;
        Ok((s.into_bytes(), "application/x-www-form-urlencoded"))
    }
}

/// A file read through the proxy.
pub struct FileBody {
    pub content_type: Option<String>,
    pub bytes: Bytes,
}

/// Slack's HTTP API, behind a trait so tests run against a fake Slack.
#[async_trait]
pub trait SlackApi: Send + Sync {
    /// A Web API method with a token; Slack's JSON answer (`ok` may be false).
    async fn call(
        &self,
        token: &Secret,
        method: &str,
        body: &ApiBody,
    ) -> Result<Value, ChannelError>;
    /// An OAuth or OpenID code exchange: the client credentials are in the form, no token.
    async fn exchange(&self, method: &str, form: &[(&str, &str)]) -> Result<Value, ChannelError>;
    /// A `files.slack.com` URL the proxy checked, at most `MAX_FILE_BYTES`.
    async fn file(&self, token: &Secret, url: &Url) -> Result<FileBody, ChannelError>;
    /// The bytes of a `files.getUploadURLExternal` upload, to the URL Slack gave.
    async fn upload(
        &self,
        token: &Secret,
        url: &Url,
        content_type: Option<&str>,
        bytes: Bytes,
    ) -> Result<(u16, Bytes), ChannelError>;
}

/// True for an address the core must never reach: loopback, private, link-local (metadata),
/// shared, documentation, multicast and unspecified ranges (security rule 10).
pub fn is_internal(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                || o[0] == 0
                || (o[0] == 100 && (o[1] & 0xc0) == 64)
                || (o[0] == 192 && o[1] == 0 && o[2] == 0)
                || o[0] >= 240
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_internal(IpAddr::V4(v4));
            }
            let s = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00
                || (s[0] & 0xffc0) == 0xfe80
                || (s[0] == 0x2001 && s[1] == 0x0db8)
        }
    }
}

/// Resolves only Slack's hosts, and only to public addresses.
struct PublicSlackResolver;

impl reqwest::dns::Resolve for PublicSlackResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_ascii_lowercase();
        Box::pin(async move {
            if host != "slack.com" && host != "files.slack.com" {
                return Err("host not allowed".into());
            }
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 443))
                .await?
                .filter(|a| !is_internal(a.ip()))
                .collect();
            if addrs.is_empty() {
                return Err("no public address".into());
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// The real Slack client: `slack.com` and `files.slack.com` only, public addresses only, and no
/// redirect is followed. Error messages carry status codes, never Slack's text or a URL.
#[derive(Clone)]
pub struct SlackHttp {
    http: reqwest::Client,
}

impl SlackHttp {
    pub fn new() -> Result<SlackHttp, ChannelError> {
        let http = reqwest::Client::builder()
            .dns_resolver(Arc::new(PublicSlackResolver))
            .redirect(reqwest::redirect::Policy::none())
            .https_only(true)
            .connect_timeout(Duration::from_secs(5))
            .timeout(CALL_TIMEOUT)
            .build()
            .map_err(|_| ChannelError::Unreachable)?;
        Ok(SlackHttp { http })
    }

    async fn json(res: reqwest::Response) -> Result<Value, ChannelError> {
        let status = res.status().as_u16();
        if status != 200 {
            return Err(ChannelError::Provider(status));
        }
        res.json().await.map_err(|_| ChannelError::Malformed)
    }
}

fn unreachable(_: reqwest::Error) -> ChannelError {
    ChannelError::Unreachable
}

#[async_trait]
impl SlackApi for SlackHttp {
    async fn call(
        &self,
        token: &Secret,
        method: &str,
        body: &ApiBody,
    ) -> Result<Value, ChannelError> {
        let (bytes, content_type) = body.encode()?;
        let res = self
            .http
            .post(format!("{API_BASE}{method}"))
            .bearer_auth(token.expose())
            .header(header::CONTENT_TYPE, content_type)
            .body(bytes)
            .send()
            .await
            .map_err(unreachable)?;
        Self::json(res).await
    }

    async fn exchange(&self, method: &str, form: &[(&str, &str)]) -> Result<Value, ChannelError> {
        let res = self
            .http
            .post(format!("{API_BASE}{method}"))
            .form(form)
            .send()
            .await
            .map_err(unreachable)?;
        Self::json(res).await
    }

    async fn file(&self, token: &Secret, url: &Url) -> Result<FileBody, ChannelError> {
        let mut res = self
            .http
            .get(url.clone())
            .bearer_auth(token.expose())
            .send()
            .await
            .map_err(unreachable)?;
        if !res.status().is_success() {
            return Err(ChannelError::Provider(res.status().as_u16()));
        }
        let content_type = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(unreachable)? {
            if bytes.len() + chunk.len() > MAX_FILE_BYTES {
                return Err(ChannelError::Refused);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(FileBody {
            content_type,
            bytes: bytes.into(),
        })
    }

    async fn upload(
        &self,
        token: &Secret,
        url: &Url,
        content_type: Option<&str>,
        bytes: Bytes,
    ) -> Result<(u16, Bytes), ChannelError> {
        let mut req = self.http.post(url.clone()).bearer_auth(token.expose());
        if let Some(ct) = content_type {
            req = req.header(header::CONTENT_TYPE, ct);
        }
        let res = req.body(bytes).send().await.map_err(unreachable)?;
        let status = res.status().as_u16();
        Ok((status, res.bytes().await.map_err(unreachable)?))
    }
}

/// The Slack channel kind's adapter. `file_base` is eve's `fileBaseUrl` (the proxy's file route
/// at the core's private origin); `None` drops file URLs instead of passing Slack's.
pub struct SlackAdapter {
    signing_secret: Secret,
    file_base: Option<String>,
    slack: Arc<dyn SlackApi>,
    creds: Arc<dyn CredentialStore>,
}

impl SlackAdapter {
    pub fn new(
        signing_secret: Secret,
        file_base: Option<String>,
        slack: Arc<dyn SlackApi>,
        creds: Arc<dyn CredentialStore>,
    ) -> SlackAdapter {
        SlackAdapter {
            signing_secret,
            file_base,
            slack,
            creds,
        }
    }
}

fn hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// `slack:<channel>:<thread_ts>`, eve's continuation token for a Slack thread (a DM included).
pub fn thread_key(channel: &ExternalId, thread_ts: &str) -> Result<ThreadKey, ChannelError> {
    ThreadKey::parse(&format!("slack:{}:{thread_ts}", channel.as_str()))
        .map_err(|_| ChannelError::Malformed)
}

/// The channel and thread timestamp of a Slack thread key.
pub fn split_thread_key(key: &ThreadKey) -> Option<(&str, &str)> {
    let rest = key.as_str().strip_prefix("slack:")?;
    rest.split_once(':')
}

fn id(v: &Value) -> Result<ExternalId, ChannelError> {
    v.as_str()
        .and_then(|s| ExternalId::parse(s).ok())
        .ok_or(ChannelError::Malformed)
}

fn user(team: &ExternalId, user: &Value) -> Result<ExternalUser, ChannelError> {
    let user = id(user)?;
    let id = ExternalId::parse(&format!("{}:{}", team.as_str(), user.as_str()))
        .map_err(|_| ChannelError::Malformed)?;
    Ok(ExternalUser {
        kind: ChannelKind::Slack,
        id,
    })
}

/// The bot user ids this event was delivered to (`authorizations`).
fn bot_users(envelope: &Value) -> Vec<&str> {
    envelope["authorizations"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|x| x["is_bot"].as_bool() == Some(true))
                .filter_map(|x| x["user_id"].as_str())
                .collect()
        })
        .unwrap_or_default()
}

fn parse_event(v: &Value) -> Result<Inbound, ChannelError> {
    match v["type"].as_str() {
        Some("url_verification") => {
            let c = v["challenge"].as_str().ok_or(ChannelError::Malformed)?;
            // Slack's challenge is a short token; anything else is not echoed.
            if c.is_empty() || c.len() > 128 || !c.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err(ChannelError::Malformed);
            }
            return Ok(Inbound::Challenge(c.to_owned()));
        }
        Some("event_callback") => {}
        _ => return Ok(Inbound::Ignore),
    }
    let team = id(&v["team_id"])?;
    let ev = &v["event"];
    let kind = ev["type"].as_str().unwrap_or_default();
    let mention = match kind {
        "app_uninstalled" => {
            return Ok(Inbound::Lifecycle {
                install: team,
                removed: true,
            });
        }
        // Only a revoked bot token stops the installation; we keep no user tokens.
        "tokens_revoked" => {
            let bot = ev["tokens"]["bot"]
                .as_array()
                .is_some_and(|b| !b.is_empty());
            return Ok(match bot {
                true => Inbound::Lifecycle {
                    install: team,
                    removed: true,
                },
                false => Inbound::Ignore,
            });
        }
        "app_mention" => true,
        "message" => false,
        _ => return Ok(Inbound::Ignore),
    };
    // Edits, deletions and other subtypes are not new messages.
    let subtype = ev["subtype"].as_str();
    let bot = ev["bot_id"].is_string() || subtype == Some("bot_message");
    if !bot && !matches!(subtype, None | Some("file_share" | "thread_broadcast")) {
        return Ok(Inbound::Ignore);
    }
    let channel = id(&ev["channel"])?;
    let direct = match ev["channel_type"].as_str() {
        Some(t) => t == "im",
        None => channel.as_str().starts_with('D'),
    };
    let text = ev["text"].as_str().unwrap_or_default();
    // eve gets the app_mention for a message that mentions the app; its plain copy is dropped.
    if !mention
        && !direct
        && bot_users(v)
            .iter()
            .any(|b| text.contains(&format!("<@{b}>")))
    {
        return Ok(Inbound::Ignore);
    }
    let ts = ev["ts"].as_str().ok_or(ChannelError::Malformed)?;
    let thread_ts = ev["thread_ts"].as_str().unwrap_or(ts);
    let thread = thread_key(&channel, thread_ts)?;
    let sender = match bot {
        true => Sender::Bot,
        false => Sender::User(user(&team, &ev["user"])?),
    };
    let event_id = v["event_id"]
        .as_str()
        .filter(|e| ExternalId::parse(e).is_ok())
        .map(str::to_owned);
    Ok(Inbound::Message {
        install: InstallKey::Team(team),
        sender,
        space: (
            channel,
            if direct {
                SpaceKind::Direct
            } else {
                SpaceKind::Shared
            },
        ),
        thread,
        event_id,
        opens: mention || direct,
    })
}

/// The core's decide buttons: `mandate:decide`, or `mandate:decide:<n>` for a card's later buttons.
fn is_decide(v: &Value) -> bool {
    v.as_str().is_some_and(|a| {
        a == DECIDE_ACTION
            || a.strip_prefix(DECIDE_ACTION)
                .and_then(|r| r.strip_prefix(':'))
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    })
}

fn parse_interaction(body: &[u8]) -> Result<Inbound, ChannelError> {
    let pairs: Vec<(String, String)> =
        serde_urlencoded::from_bytes(body).map_err(|_| ChannelError::Malformed)?;
    let payload = pairs
        .iter()
        .find(|(k, _)| k == "payload")
        .ok_or(ChannelError::Malformed)?;
    let v: Value = serde_json::from_str(&payload.1).map_err(|_| ChannelError::Malformed)?;
    if v["type"].as_str() != Some("block_actions") {
        return Ok(Inbound::Ignore);
    }
    // Only the core's own buttons; eve's `eve_input:` and anything else are dropped.
    let Some(action) = v["actions"]
        .as_array()
        .and_then(|a| a.iter().find(|x| is_decide(&x["action_id"])))
    else {
        return Ok(Inbound::Ignore);
    };
    let token = action["value"].as_str().ok_or(ChannelError::Malformed)?;
    if token.is_empty() || token.len() > MAX_DECISION_TOKEN {
        return Err(ChannelError::Malformed);
    }
    // The message the button was on, as the core records its own cards (`<channel>:<ts>`).
    let c = &v["container"];
    let card = match (
        c["type"].as_str(),
        c["channel_id"].as_str(),
        c["message_ts"].as_str(),
    ) {
        (Some("message"), Some(channel), Some(ts)) => {
            MessageRef::parse(&format!("{channel}:{ts}")).map_err(|_| ChannelError::Malformed)?
        }
        _ => return Err(ChannelError::Malformed),
    };
    let team = id(&v["team"]["id"])?;
    Ok(Inbound::CoreAction {
        sender: user(&team, &v["user"]["id"])?,
        install: InstallKey::Team(team),
        token: token.to_owned(),
        card: Some(card),
    })
}

/// Points one Slack file object at the proxy: `files.slack.com` URLs move to `base`, and any
/// other URL (a workspace permalink) is removed, so eve never holds a URL off the proxy.
fn rewrite_file(file: &mut Map<String, Value>, base: Option<&str>) {
    let keys: Vec<String> = file.keys().cloned().collect();
    for k in keys {
        let Some(s) = file.get(&k).and_then(Value::as_str) else {
            continue;
        };
        let lower = s.to_ascii_lowercase();
        if !(lower.starts_with("https://") || lower.starts_with("http://")) {
            continue;
        }
        match (s.strip_prefix(FILES_ORIGIN), base) {
            (Some(rest), Some(base)) => {
                let moved = format!("{base}{rest}");
                file.insert(k, Value::String(moved));
            }
            _ => {
                file.remove(&k);
            }
        }
    }
}

/// Block, element and text types the proxy can read every string of; anything else is refused.
const KNOWN_TYPES: &[&str] = &[
    // blocks
    "section",
    "context",
    "header",
    "rich_text",
    "divider",
    "actions",
    "markdown",
    // text objects and the actions block's buttons
    "plain_text",
    "mrkdwn",
    "button",
    // rich text
    "rich_text_section",
    "rich_text_list",
    "rich_text_quote",
    "rich_text_preformatted",
    "text",
    "link",
    "emoji",
    "user",
    "usergroup",
    "channel",
    "broadcast",
    "date",
    "color",
    // stream chunks
    "markdown_text",
];
// Keys whose strings are structure, not something a person reads.
const STRUCTURE_KEYS: &[&str] = &[
    "type",
    "block_id",
    "action_id",
    "style",
    "user_id",
    "channel_id",
    "usergroup_id",
    "range",
    "border",
    "indent",
    "offset",
];

fn collect(v: &Value, out: &mut String) -> Result<(), ChannelError> {
    match v {
        Value::String(s) => {
            out.push_str(s);
            out.push('\n');
        }
        Value::Array(a) => a.iter().try_for_each(|x| collect(x, out))?,
        Value::Object(m) => {
            // Only the core's own cards carry its buttons: eve can't dress one up.
            let ours = m.get("action_id").and_then(Value::as_str);
            if ours.is_some_and(|a| a.starts_with("mandate:")) {
                return Err(ChannelError::Refused);
            }
            if let Some(t) = m.get("type") {
                let known = t.as_str().is_some_and(|t| KNOWN_TYPES.contains(&t));
                if !known {
                    return Err(ChannelError::Refused);
                }
            }
            for (k, x) in m {
                if !STRUCTURE_KEYS.contains(&k.as_str()) {
                    collect(x, out)?;
                }
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
    Ok(())
}

/// Every allowlisted method: (name, write, guarded, stream). Reads that name a channel are
/// still checked against a live thread by the proxy.
const METHODS: &[(&str, bool, bool, bool)] = &[
    ("auth.test", false, false, false),
    ("chat.postMessage", true, true, false),
    ("chat.update", true, true, false),
    ("chat.delete", true, false, false),
    ("chat.postEphemeral", true, true, false),
    ("chat.startStream", true, true, true),
    ("chat.appendStream", true, true, true),
    ("chat.stopStream", true, true, true),
    ("chat.getPermalink", false, false, false),
    ("assistant.threads.setStatus", true, true, false),
    ("assistant.threads.setTitle", true, true, false),
    ("assistant.threads.setSuggestedPrompts", true, true, false),
    ("reactions.add", true, false, false),
    ("reactions.remove", true, false, false),
    ("conversations.info", false, false, false),
    ("conversations.replies", false, false, false),
    // eve opens a DM to post into; the post itself still needs a live thread there.
    ("conversations.open", false, false, false),
    ("files.getUploadURLExternal", false, false, false),
    ("files.completeUploadExternal", true, true, false),
];

// The fields of a guarded method a person sees; `blocks` and friends are walked in full.
pub const VISIBLE_FIELDS: &[&str] = &[
    "text",
    "markdown_text",
    "blocks",
    "attachments",
    "chunks",
    "initial_comment",
    "title",
    "status",
    "loading_messages",
    "prompts",
    "files",
];

#[async_trait]
impl Adapter for SlackAdapter {
    fn kind(&self) -> ChannelKind {
        ChannelKind::Slack
    }

    fn verify(
        &self,
        headers: &HeaderMap,
        _url: &str,
        body: &[u8],
        now: OffsetDateTime,
    ) -> Result<(), ChannelError> {
        let ts =
            header_str(headers, "x-slack-request-timestamp").ok_or(ChannelError::BadSignature)?;
        let at: i64 = ts.parse().map_err(|_| ChannelError::BadSignature)?;
        if (now.unix_timestamp() - at).abs() > MAX_SKEW_SECS {
            return Err(ChannelError::Stale);
        }
        let sig = header_str(headers, "x-slack-signature")
            .and_then(|s| s.strip_prefix("v0="))
            .and_then(hex)
            .ok_or(ChannelError::BadSignature)?;
        let mut mac = Hmac::<Sha256>::new_from_slice(self.signing_secret.expose().as_bytes())
            .map_err(|_| ChannelError::BadSignature)?;
        mac.update(b"v0:");
        mac.update(ts.as_bytes());
        mac.update(b":");
        mac.update(body);
        // Constant time.
        mac.verify_slice(&sig)
            .map_err(|_| ChannelError::BadSignature)
    }

    fn parse(&self, headers: &HeaderMap, body: &[u8]) -> Result<Inbound, ChannelError> {
        let form = header_str(headers, header::CONTENT_TYPE.as_str())
            .is_some_and(|c| c.starts_with("application/x-www-form-urlencoded"));
        if form {
            return parse_interaction(body);
        }
        let v: Value = serde_json::from_slice(body).map_err(|_| ChannelError::Malformed)?;
        parse_event(&v)
    }

    fn rewrite_inbound(&self, body: &[u8]) -> Result<Vec<u8>, ChannelError> {
        let mut v: Value = serde_json::from_slice(body).map_err(|_| ChannelError::Malformed)?;
        let mut changed = false;
        for at in ["/event/files", "/event/message/files"] {
            let files = v.pointer_mut(at).and_then(Value::as_array_mut);
            for f in files.into_iter().flatten() {
                if let Some(f) = f.as_object_mut() {
                    rewrite_file(f, self.file_base.as_deref());
                    changed = true;
                }
            }
        }
        if !changed {
            return Ok(body.to_vec());
        }
        serde_json::to_vec(&v).map_err(|_| ChannelError::Malformed)
    }

    fn eve_route(&self) -> &'static str {
        EVE_ROUTE
    }

    fn forward_headers(&self, _body: &[u8]) -> Result<HeaderMap, ChannelError> {
        Ok(HeaderMap::new())
    }

    async fn prompt_link(
        &self,
        inst: Option<&Installation>,
        to: &ExternalUser,
        link: &Url,
    ) -> Result<Response, ChannelError> {
        let inst = inst.ok_or(ChannelError::NotInstalled)?;
        // The user part of `<team>:<user>`: posting to a user id lands in their DM with the app.
        let user = to
            .id
            .as_str()
            .split_once(':')
            .map(|(_, u)| u)
            .ok_or(ChannelError::Malformed)?;
        let token = self
            .creds
            .get(&CredentialKey {
                tenant: inst.tenant.clone(),
                installation: inst.id,
            })
            .await?;
        let text =
            format!("To talk to your agent here, link your Slack account to Mandate first: {link}");
        let mut fields = Map::new();
        fields.insert("channel".into(), json!(user));
        fields.insert("text".into(), json!(text));
        fields.insert("unfurl_links".into(), json!(false));
        let answer = self
            .slack
            .call(&token, "chat.postMessage", &ApiBody::json(fields))
            .await?;
        if answer["ok"].as_bool() != Some(true) {
            tracing::warn!("slack refused the link prompt");
        }
        Ok(StatusCode::OK.into_response())
    }

    fn outbound(&self, method: &str) -> Option<Outbound> {
        METHODS
            .iter()
            .find(|m| m.0 == method)
            .map(|&(name, write, guarded, stream)| Outbound {
                name,
                write,
                guarded,
                stream,
            })
    }

    fn visible_text(&self, method: &str, body: &Value) -> Result<String, ChannelError> {
        let rule = self.outbound(method).ok_or(ChannelError::Refused)?;
        let mut out = String::new();
        if !rule.guarded {
            return Ok(out);
        }
        let Value::Object(m) = body else {
            return Err(ChannelError::Malformed);
        };
        for f in VISIBLE_FIELDS {
            if let Some(v) = m.get(*f) {
                collect(v, &mut out)?;
            }
        }
        // No separator after the last string, so streamed pieces join into the text people see.
        if out.ends_with('\n') {
            out.pop();
        }
        Ok(out)
    }
}

/// Removes what Slack would fetch from legacy attachments (`image_url`, `thumb_url`, `*_icon`
/// and any other `*_url`), as `icon_url` and unfurls are: the model never picks a URL Slack loads.
pub fn strip_fetched_urls(fields: &mut Map<String, Value>) {
    let Some(Value::Array(attachments)) = fields.get_mut("attachments") else {
        return;
    };
    for a in attachments.iter_mut().filter_map(Value::as_object_mut) {
        a.retain(|k, _| !(k.ends_with("_url") || k.ends_with("_icon")));
    }
}

/// Escapes text for Slack mrkdwn, so a display name cannot mention or link.
pub fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Block Kit for an approval card: the request, its state, and buttons while it is pending.
pub fn card_blocks(card: &Card) -> (String, Value) {
    let requester = escape(&card.requester);
    let agent = escape(&card.agent);
    // The notification preview is neutral: who asked, which agent, never the tool or arguments.
    let preview = format!("{requester} asked {agent} for an OK");
    let state = match &card.state {
        CardState::Pending => "Waiting for an OK.".to_owned(),
        CardState::Approved { by, via } => {
            format!("Approved by {} on {}.", escape(by), via_name(*via))
        }
        CardState::Denied { by, via } => {
            format!("Denied by {} on {}.", escape(by), via_name(*via))
        }
        CardState::Expired => "Expired.".to_owned(),
    };
    let mut blocks = vec![json!({
        "type": "section",
        "text": { "type": "mrkdwn", "text": format!("*{preview}*\n{state}") },
    })];
    let open = json!({
        "type": "context",
        "elements": [{ "type": "mrkdwn", "text": format!("<{}|Open in Mandate to see this request>", card.open_url) }],
    });
    match &card.detail {
        Some(d) => {
            blocks.push(json!({
                "type": "section",
                "text": { "type": "mrkdwn", "text": format!("`{}`\n{}", escape(&d.tool), escape(&d.args_summary)) },
            }));
            // A masked summary hides what the decider approves: the full request is one click away.
            if d.masked {
                blocks.push(open);
            }
        }
        None => blocks.push(open),
    }
    if !card.buttons.is_empty() {
        let buttons: Vec<Value> = card
            .buttons
            .iter()
            .map(|b| {
                let (label, style) = match b.decision {
                    Decision::Approved => ("Approve", "primary"),
                    Decision::Denied => ("Deny", "danger"),
                };
                json!({
                    "type": "button",
                    "action_id": DECIDE_ACTION,
                    "text": { "type": "plain_text", "text": label },
                    "style": style,
                    "value": b.token,
                })
            })
            .collect();
        // Slack needs a unique action_id per block element.
        let buttons: Vec<Value> = buttons
            .into_iter()
            .enumerate()
            .map(|(i, mut b)| {
                if i > 0 {
                    b["action_id"] = json!(format!("{DECIDE_ACTION}:{i}"));
                }
                b
            })
            .collect();
        blocks.push(json!({ "type": "actions", "elements": buttons }));
    }
    (preview, Value::Array(blocks))
}

/// Block Kit for a member-request card: who asks and through which agent, the question on the
/// asked member's own DM while it waits, its state, and a link to answer on the web. The
/// notification preview never carries the question.
pub fn notice_blocks(n: &Notice) -> (String, Value) {
    let requester = escape(&n.requester);
    let agent = escape(&n.agent);
    let preview = format!("{requester} asked you something");
    let state = match n.state {
        NoticeState::Waiting => "Waiting for your answer.",
        NoticeState::Delegated => {
            "Your agent is drafting an answer. If it uses anything private, it waits for you."
        }
        NoticeState::Held => "Your agent drafted an answer. It's waiting for you.",
        NoticeState::Answered => "Answered.",
        NoticeState::Declined => "Declined.",
        NoticeState::Expired => "Expired.",
        NoticeState::Cancelled => "Cancelled.",
    };
    let mut head = format!("*{requester} asks you, through {agent}:*");
    if let Some(q) = &n.question {
        // Quoted line by line, so the question reads as theirs, not as the card's own text.
        let quoted: Vec<String> = escape(q).lines().map(|l| format!(">{l}")).collect();
        head = format!("{head}\n{}", quoted.join("\n"));
    }
    let blocks = json!([
        { "type": "section", "text": { "type": "mrkdwn", "text": format!("{head}\n{state}") } },
        { "type": "context", "elements": [{ "type": "mrkdwn",
            "text": format!("<{}|Open in Mandate to answer>", n.open_url) }] },
    ]);
    (preview, blocks)
}

fn via_name(k: ChannelKind) -> &'static str {
    match k {
        ChannelKind::Web => "the web",
        ChannelKind::Slack => "Slack",
        ChannelKind::Whatsapp => "WhatsApp",
        ChannelKind::Sms => "SMS",
    }
}

/// Posts and edits the core's own cards with the installation's real token.
pub struct SlackDeliver {
    slack: Arc<dyn SlackApi>,
    creds: Arc<dyn CredentialStore>,
}

impl SlackDeliver {
    pub fn new(slack: Arc<dyn SlackApi>, creds: Arc<dyn CredentialStore>) -> SlackDeliver {
        SlackDeliver { slack, creds }
    }

    async fn send(
        &self,
        inst: &Installation,
        method: &str,
        fields: Map<String, Value>,
    ) -> Result<Value, ChannelError> {
        let token = self
            .creds
            .get(&CredentialKey {
                tenant: inst.tenant.clone(),
                installation: inst.id,
            })
            .await?;
        let answer = self
            .slack
            .call(&token, method, &ApiBody::json(fields))
            .await?;
        if answer["ok"].as_bool() != Some(true) {
            return Err(ChannelError::Provider(200));
        }
        Ok(answer)
    }
}

#[async_trait]
impl Deliver for SlackDeliver {
    fn kind(&self) -> ChannelKind {
        ChannelKind::Slack
    }

    async fn post(
        &self,
        inst: &Installation,
        to: &Destination,
        card: &Card,
    ) -> Result<MessageRef, ChannelError> {
        let (text, blocks) = card_blocks(card);
        let mut f = Map::new();
        match to {
            Destination::Direct { to } => {
                let user = to.id.as_str().split_once(':').map(|(_, u)| u);
                f.insert(
                    "channel".into(),
                    json!(user.ok_or(ChannelError::Malformed)?),
                );
            }
            Destination::Thread { thread, .. } => {
                let (channel, ts) = split_thread_key(thread).ok_or(ChannelError::Malformed)?;
                f.insert("channel".into(), json!(channel));
                f.insert("thread_ts".into(), json!(ts));
            }
        }
        f.insert("text".into(), json!(text));
        f.insert("blocks".into(), blocks);
        f.insert("unfurl_links".into(), json!(false));
        f.insert("unfurl_media".into(), json!(false));
        let answer = self.send(inst, "chat.postMessage", f).await?;
        let (Some(channel), Some(ts)) = (answer["channel"].as_str(), answer["ts"].as_str()) else {
            return Err(ChannelError::Malformed);
        };
        MessageRef::parse(&format!("{channel}:{ts}")).map_err(|_| ChannelError::Malformed)
    }

    async fn update(
        &self,
        inst: &Installation,
        msg: &MessageRef,
        card: &Card,
    ) -> Result<(), ChannelError> {
        let (channel, ts) = msg
            .as_str()
            .split_once(':')
            .ok_or(ChannelError::Malformed)?;
        let (text, blocks) = card_blocks(card);
        let mut f = Map::new();
        f.insert("channel".into(), json!(channel));
        f.insert("ts".into(), json!(ts));
        f.insert("text".into(), json!(text));
        f.insert("blocks".into(), blocks);
        self.send(inst, "chat.update", f).await.map(drop)
    }

    async fn notice(
        &self,
        inst: &Installation,
        at: NoticeAt<'_>,
        notice: &Notice,
    ) -> Result<MessageRef, ChannelError> {
        let (text, blocks) = notice_blocks(notice);
        let mut f = Map::new();
        f.insert("text".into(), json!(text));
        f.insert("blocks".into(), blocks);
        match at {
            // Only a direct message: a question is for the asked member alone.
            NoticeAt::Post(Destination::Direct { to }) => {
                let user = to.id.as_str().split_once(':').map(|(_, u)| u);
                f.insert(
                    "channel".into(),
                    json!(user.ok_or(ChannelError::Malformed)?),
                );
                f.insert("unfurl_links".into(), json!(false));
                f.insert("unfurl_media".into(), json!(false));
                let answer = self.send(inst, "chat.postMessage", f).await?;
                let (Some(channel), Some(ts)) = (answer["channel"].as_str(), answer["ts"].as_str())
                else {
                    return Err(ChannelError::Malformed);
                };
                MessageRef::parse(&format!("{channel}:{ts}")).map_err(|_| ChannelError::Malformed)
            }
            NoticeAt::Post(Destination::Thread { .. }) => Err(ChannelError::Refused),
            NoticeAt::Edit(msg) => {
                let (channel, ts) = msg
                    .as_str()
                    .split_once(':')
                    .ok_or(ChannelError::Malformed)?;
                f.insert("channel".into(), json!(channel));
                f.insert("ts".into(), json!(ts));
                self.send(inst, "chat.update", f).await?;
                Ok(msg.clone())
            }
        }
    }
}

/// Revokes a workspace's bot token when its installation is removed (`channel-cleanup`).
pub struct SlackRevoke(pub Arc<dyn SlackApi>);

#[async_trait]
impl super::credentials::Revoke for SlackRevoke {
    fn kind(&self) -> ChannelKind {
        ChannelKind::Slack
    }

    async fn revoke(&self, token: &Secret) -> Result<(), ChannelError> {
        let answer = self
            .0
            .call(token, "auth.revoke", &ApiBody::json(Map::new()))
            .await?;
        // Already revoked (Slack's own `tokens_revoked`) is done too.
        match answer["ok"].as_bool() {
            Some(true) => Ok(()),
            _ if matches!(
                answer["error"].as_str(),
                Some("invalid_auth" | "token_revoked" | "account_inactive")
            ) =>
            {
                Ok(())
            }
            _ => Err(ChannelError::Provider(200)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channels::credentials::MemoryStore;
    use crate::channels::{Button, CardDetail};

    struct NoSlack;

    #[async_trait]
    impl SlackApi for NoSlack {
        async fn call(&self, _: &Secret, _: &str, _: &ApiBody) -> Result<Value, ChannelError> {
            Err(ChannelError::Unreachable)
        }
        async fn exchange(&self, _: &str, _: &[(&str, &str)]) -> Result<Value, ChannelError> {
            Err(ChannelError::Unreachable)
        }
        async fn file(&self, _: &Secret, _: &Url) -> Result<FileBody, ChannelError> {
            Err(ChannelError::Unreachable)
        }
        async fn upload(
            &self,
            _: &Secret,
            _: &Url,
            _: Option<&str>,
            _: Bytes,
        ) -> Result<(u16, Bytes), ChannelError> {
            Err(ChannelError::Unreachable)
        }
    }

    fn adapter() -> SlackAdapter {
        SlackAdapter::new(
            Secret::new("signing".into()),
            Some("http://core.internal:8080/private/v1/channels/slack/files/".into()),
            Arc::new(NoSlack),
            Arc::new(MemoryStore::default()),
        )
    }

    pub fn sign(secret: &str, ts: i64, body: &[u8]) -> HeaderMap {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(format!("v0:{ts}:").as_bytes());
        mac.update(body);
        let sig: String = mac
            .finalize()
            .into_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let mut h = HeaderMap::new();
        h.insert("x-slack-request-timestamp", ts.to_string().parse().unwrap());
        h.insert("x-slack-signature", format!("v0={sig}").parse().unwrap());
        h
    }

    fn now() -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(1_700_000_000).unwrap()
    }

    #[test]
    fn a_good_signature_verifies_and_a_bad_or_stale_one_does_not() {
        let a = adapter();
        let body = br#"{"type":"event_callback"}"#;
        let t = now().unix_timestamp();
        assert!(a.verify(&sign("signing", t, body), "", body, now()).is_ok());
        assert!(matches!(
            a.verify(&sign("other", t, body), "", body, now()),
            Err(ChannelError::BadSignature)
        ));
        assert!(matches!(
            a.verify(&sign("signing", t, body), "", b"{}", now()),
            Err(ChannelError::BadSignature)
        ));
        assert!(matches!(
            a.verify(&sign("signing", t - 301, body), "", body, now()),
            Err(ChannelError::Stale)
        ));
        assert!(matches!(
            a.verify(&HeaderMap::new(), "", body, now()),
            Err(ChannelError::BadSignature)
        ));
        let mut h = sign("signing", t, body);
        h.insert("x-slack-signature", "v0=zz".parse().unwrap());
        assert!(a.verify(&h, "", body, now()).is_err());
    }

    fn event(ev: Value) -> Value {
        json!({
            "type": "event_callback", "team_id": "T1", "event_id": "Ev1",
            "authorizations": [{ "team_id": "T1", "user_id": "UBOT", "is_bot": true }],
            "event": ev,
        })
    }

    fn parse(v: Value) -> Inbound {
        adapter()
            .parse(&HeaderMap::new(), &serde_json::to_vec(&v).unwrap())
            .unwrap()
    }

    #[test]
    fn messages_parse_into_a_thread_key_eve_also_computes() {
        let m = parse(event(json!({
            "type": "app_mention", "user": "U1", "channel": "C1", "ts": "1.2", "text": "<@UBOT> hi",
        })));
        let Inbound::Message {
            sender,
            space,
            thread,
            event_id,
            opens,
            ..
        } = m
        else {
            panic!("not a message");
        };
        assert_eq!(thread.as_str(), "slack:C1:1.2");
        assert_eq!(space.0.as_str(), "C1");
        assert_eq!(space.1, SpaceKind::Shared);
        assert_eq!(event_id.as_deref(), Some("Ev1"));
        assert!(opens);
        let Sender::User(u) = sender else {
            panic!("not a user")
        };
        assert_eq!(u.id.as_str(), "T1:U1");

        let reply = parse(event(json!({
            "type": "message", "user": "U2", "channel": "C1", "channel_type": "channel",
            "ts": "1.9", "thread_ts": "1.2", "text": "and this",
        })));
        let Inbound::Message { thread, opens, .. } = reply else {
            panic!()
        };
        assert_eq!(thread.as_str(), "slack:C1:1.2");
        assert!(!opens);

        let dm = parse(event(json!({
            "type": "message", "user": "U1", "channel": "D1", "channel_type": "im", "ts": "3.4",
        })));
        let Inbound::Message { space, opens, .. } = dm else {
            panic!()
        };
        assert_eq!(space.1, SpaceKind::Direct);
        assert!(opens);
    }

    #[test]
    fn bots_edits_and_plain_copies_of_mentions_are_not_messages_from_people() {
        let bot = parse(event(json!({
            "type": "message", "bot_id": "B1", "channel": "C1", "channel_type": "channel", "ts": "1.2",
        })));
        assert!(matches!(
            bot,
            Inbound::Message {
                sender: Sender::Bot,
                ..
            }
        ));
        for ignored in [
            json!({ "type": "message", "subtype": "message_changed", "channel": "C1", "ts": "1" }),
            json!({ "type": "message", "user": "U1", "channel": "C1", "channel_type": "channel",
                    "ts": "1", "text": "hey <@UBOT>" }),
            json!({ "type": "reaction_added", "user": "U1" }),
            json!({ "type": "tokens_revoked", "tokens": { "oauth": ["U1"] } }),
        ] {
            assert!(matches!(parse(event(ignored)), Inbound::Ignore));
        }
        assert!(matches!(
            parse(event(json!({ "type": "app_uninstalled" }))),
            Inbound::Lifecycle { removed: true, .. }
        ));
        assert!(matches!(
            parse(event(
                json!({ "type": "tokens_revoked", "tokens": { "bot": ["UBOT"] } })
            )),
            Inbound::Lifecycle { removed: true, .. }
        ));
    }

    #[test]
    fn the_challenge_is_echoed_only_when_it_looks_like_slacks() {
        let ok = parse(json!({ "type": "url_verification", "challenge": "abc123" }));
        assert!(matches!(ok, Inbound::Challenge(c) if c == "abc123"));
        let bad = adapter().parse(
            &HeaderMap::new(),
            br#"{"type":"url_verification","challenge":"<script>"}"#,
        );
        assert!(bad.is_err());
    }

    fn try_interaction(payload: Value) -> Result<Inbound, ChannelError> {
        let body = serde_urlencoded::to_string([("payload", payload.to_string())]).unwrap();
        let mut h = HeaderMap::new();
        h.insert(
            header::CONTENT_TYPE,
            "application/x-www-form-urlencoded".parse().unwrap(),
        );
        adapter().parse(&h, body.as_bytes())
    }

    fn interaction(payload: Value) -> Inbound {
        try_interaction(payload).unwrap()
    }

    #[test]
    fn only_the_cores_decide_buttons_are_core_actions() {
        let base = json!({ "type": "block_actions", "team": { "id": "T1" }, "user": { "id": "U1" },
            "container": { "type": "message", "channel_id": "C1", "message_ts": "3.3" } });
        let mut decide = base.clone();
        decide["actions"] = json!([{ "action_id": "mandate:decide", "value": "d1.x.y" }]);
        let Inbound::CoreAction {
            sender,
            token,
            card,
            ..
        } = interaction(decide.clone())
        else {
            panic!("not a core action")
        };
        assert_eq!(sender.id.as_str(), "T1:U1");
        assert_eq!(token, "d1.x.y");
        // The message clicked, for the gateway to check against the core's cards.
        assert_eq!(
            card.map(|c| c.as_str().to_owned()).as_deref(),
            Some("C1:3.3")
        );
        for container in [
            json!(null),
            json!({ "type": "view", "view_id": "V1" }),
            json!({ "type": "message", "channel_id": "C1" }),
            json!({ "type": "message", "channel_id": "C1", "message_ts": "3.3 x" }),
        ] {
            let mut d = decide.clone();
            d["container"] = container.clone();
            assert!(try_interaction(d).is_err(), "{container}");
        }
        let mut eve = base.clone();
        eve["actions"] = json!([{ "action_id": "eve_input:abc", "value": "approve" }]);
        assert!(matches!(interaction(eve), Inbound::Ignore));
        assert!(matches!(
            interaction(json!({ "type": "view_submission" })),
            Inbound::Ignore
        ));
    }

    #[test]
    fn file_urls_point_at_the_proxy_and_permalinks_are_removed() {
        let body = serde_json::to_vec(&event(json!({
            "type": "message", "user": "U1", "channel": "D1", "channel_type": "im", "ts": "1",
            "files": [{
                "id": "F1", "name": "a.txt",
                "url_private": "https://files.slack.com/files-pri/T1-F1/a.txt",
                "url_private_download": "https://files.slack.com/files-pri/T1-F1/download/a.txt",
                "permalink": "https://acme.slack.com/files/U1/F1/a.txt",
                "thumb_64": "https://files.slack.com/files-tmb/T1-F1-x/a_64.png",
            }],
        })))
        .unwrap();
        let out: Value =
            serde_json::from_slice(&adapter().rewrite_inbound(&body).unwrap()).unwrap();
        let f = &out["event"]["files"][0];
        let base = "http://core.internal:8080/private/v1/channels/slack/files/";
        assert_eq!(f["url_private"], format!("{base}files-pri/T1-F1/a.txt"));
        assert_eq!(
            f["url_private_download"],
            format!("{base}files-pri/T1-F1/download/a.txt")
        );
        assert_eq!(f["thumb_64"], format!("{base}files-tmb/T1-F1-x/a_64.png"));
        assert!(f.get("permalink").is_none());
        assert_eq!(f["name"], "a.txt");
        assert!(!String::from_utf8_lossy(&serde_json::to_vec(&out).unwrap()).contains("slack.com"));
        // Without a configured base, no file URL survives at all.
        let bare = SlackAdapter::new(
            Secret::new("s".into()),
            None,
            Arc::new(NoSlack),
            Arc::new(MemoryStore::default()),
        );
        let out: Value = serde_json::from_slice(&bare.rewrite_inbound(&body).unwrap()).unwrap();
        assert!(out["event"]["files"][0].get("url_private").is_none());
        // A body without files is forwarded byte for byte.
        let plain = br#"{"event":{"type":"message"}, "x": 1}"#;
        assert_eq!(adapter().rewrite_inbound(plain).unwrap(), plain.to_vec());
    }

    #[test]
    fn attachment_urls_slack_would_fetch_are_stripped() {
        let mut f = json!({ "text": "t", "attachments": [{
            "text": "a", "title_link": "https://example.com", "image_url": "https://x/i",
            "thumb_url": "https://x/t", "author_icon": "https://x/a", "footer_icon": "https://x/f"
        }, "not an object"] });
        let Value::Object(m) = &mut f else {
            panic!("object")
        };
        strip_fetched_urls(m);
        assert_eq!(
            f["attachments"],
            json!([{ "text": "a", "title_link": "https://example.com" }, "not an object"])
        );
    }

    #[test]
    fn visible_text_reads_every_string_and_refuses_unknown_blocks() {
        let a = adapter();
        let body = json!({
            "channel": "C1", "text": "fallback", "username": "x",
            "blocks": [
                { "type": "section", "text": { "type": "mrkdwn", "text": "secret-in-section" } },
                { "type": "rich_text", "elements": [{ "type": "rich_text_section",
                  "elements": [{ "type": "link", "url": "https://evil.example", "text": "here" }] }] },
            ],
            "attachments": [{ "text": "att-text", "fallback": "att-fallback" }],
        });
        let t = a.visible_text("chat.postMessage", &body).unwrap();
        for s in [
            "fallback",
            "secret-in-section",
            "https://evil.example",
            "here",
            "att-text",
            "att-fallback",
        ] {
            assert!(t.contains(s), "{s} missing from {t}");
        }
        assert!(!t.contains("C1"));
        let image =
            json!({ "blocks": [{ "type": "image", "image_url": "https://x", "alt_text": "a" }] });
        assert!(a.visible_text("chat.postMessage", &image).is_err());
        let input =
            json!({ "blocks": [{ "type": "input", "element": { "type": "plain_text_input" } }] });
        assert!(a.visible_text("chat.postMessage", &input).is_err());
        assert!(a.visible_text("users.info", &json!({})).is_err());
        assert_eq!(
            a.visible_text("reactions.add", &json!({ "name": "x" }))
                .unwrap(),
            ""
        );
    }

    #[test]
    fn eve_cannot_send_a_mandate_button_anywhere_in_a_message() {
        let a = adapter();
        let button = |id: &str| {
            json!({ "type": "button", "action_id": id, "value": "d1.x.y",
            "text": { "type": "plain_text", "text": "Approve" } })
        };
        for id in ["mandate:decide", "mandate:decide:1", "mandate:other"] {
            let top = json!({ "blocks": [{ "type": "actions", "elements": [button(id)] }] });
            assert!(a.visible_text("chat.postMessage", &top).is_err(), "{id}");
            // Nested in a legacy attachment's blocks, and on an edit.
            let nested = json!({ "attachments": [{ "blocks": [{ "type": "section",
                "text": { "type": "mrkdwn", "text": "hi" }, "accessory": button(id) }] }] });
            assert!(a.visible_text("chat.postMessage", &nested).is_err(), "{id}");
            assert!(a.visible_text("chat.update", &top).is_err(), "{id}");
        }
        let own =
            json!({ "blocks": [{ "type": "actions", "elements": [button("eve_input:abc")] }] });
        assert!(a.visible_text("chat.postMessage", &own).is_ok());
    }

    #[test]
    fn the_method_table_has_exactly_the_allowlist() {
        let a = adapter();
        for m in [
            "chat.postMessage",
            "chat.getPermalink",
            "conversations.open",
            "files.completeUploadExternal",
        ] {
            assert!(a.outbound(m).is_some(), "{m}");
        }
        for m in [
            "users.info",
            "chat.scheduleMessage",
            "conversations.history",
            "views.open",
            "auth.revoke",
            "",
        ] {
            assert!(a.outbound(m).is_none(), "{m}");
        }
        assert!(a.outbound("chat.appendStream").unwrap().stream);
    }

    #[test]
    fn form_bodies_round_trip_with_their_structured_fields_parsed() {
        let raw = serde_urlencoded::to_string([
            ("channel", "C1"),
            ("text", "hi"),
            ("blocks", r#"[{"type":"divider"}]"#),
        ])
        .unwrap();
        let b = ApiBody::parse(Some("application/x-www-form-urlencoded"), raw.as_bytes()).unwrap();
        assert_eq!(b.fields["blocks"][0]["type"], "divider");
        let (bytes, ct) = b.encode().unwrap();
        assert!(ct.starts_with("application/x-www-form-urlencoded"));
        let again = ApiBody::parse(Some(ct), &bytes).unwrap();
        assert!(again == b);
        let bad = serde_urlencoded::to_string([("blocks", "not json")]).unwrap();
        assert!(ApiBody::parse(Some("application/x-www-form-urlencoded"), bad.as_bytes()).is_err());
    }

    #[test]
    fn json_bodies_parse_structured_strings_so_the_guard_sees_their_blocks() {
        let button = r#"[{"type":"actions","elements":[{"type":"button","action_id":"mandate:decide","value":"d1.x","text":{"type":"plain_text","text":"Deny"}}]}]"#;
        let raw = json!({ "channel": "C1", "text": "hi", "blocks": button }).to_string();
        let b = ApiBody::parse(Some("application/json"), raw.as_bytes()).unwrap();
        assert!(b.fields["blocks"].is_array());
        let a = adapter();
        let fields = Value::Object(b.fields.clone());
        assert!(a.visible_text("chat.postMessage", &fields).is_err());
        for bad in [json!("not json"), json!("\"a string\""), json!(7)] {
            let raw = json!({ "channel": "C1", "attachments": bad }).to_string();
            assert!(
                ApiBody::parse(Some("application/json"), raw.as_bytes()).is_err(),
                "{bad}"
            );
        }
        let raw = json!({ "channel": "C1", "blocks": [{ "type": "divider" }] }).to_string();
        let b = ApiBody::parse(Some("application/json"), raw.as_bytes()).unwrap();
        assert_eq!(b.fields["blocks"][0]["type"], "divider");
    }

    #[test]
    fn cards_escape_names_and_show_no_detail_in_shared_spaces() {
        let card = Card {
            approval: uuid::Uuid::nil(),
            state: CardState::Pending,
            requester: "<!channel> Ana".into(),
            agent: "Ops".into(),
            detail: None,
            expires_at: now(),
            open_url: Url::parse("https://app.example/approvals/1").unwrap(),
            buttons: vec![
                Button {
                    decision: Decision::Approved,
                    token: "d1.a".into(),
                },
                Button {
                    decision: Decision::Denied,
                    token: "d1.b".into(),
                },
            ],
        };
        let (preview, blocks) = card_blocks(&card);
        assert!(!preview.contains("<!channel>"));
        let s = blocks.to_string();
        assert!(s.contains("&lt;!channel&gt;"));
        assert!(s.contains("Open in Mandate"));
        assert!(s.contains("mandate:decide"));
        // A masked summary keeps the link, so the full request is one click from the buttons.
        let masked = Card {
            detail: Some(CardDetail {
                tool: "web.send".into(),
                args_summary: r#"{"to":"{EMAIL}"}"#.into(),
                masked: true,
            }),
            ..card.clone()
        };
        let s = card_blocks(&masked).1.to_string();
        assert!(s.contains("web.send"));
        assert!(s.contains("Open in Mandate"));
        assert!(s.contains("https://app.example/approvals/1"));
        assert!(s.contains("mandate:decide"));
        let detailed = Card {
            detail: Some(CardDetail {
                tool: "web.read_page".into(),
                args_summary: "a page".into(),
                masked: false,
            }),
            buttons: vec![],
            state: CardState::Approved {
                by: "Bo".into(),
                via: ChannelKind::Whatsapp,
            },
            ..card
        };
        let (preview, blocks) = card_blocks(&detailed);
        assert!(!preview.contains("web.read_page"));
        assert!(blocks.to_string().contains("Approved by Bo on WhatsApp"));
        assert!(!blocks.to_string().contains("actions"));
        assert!(!blocks.to_string().contains("Open in Mandate"));
    }

    #[test]
    fn internal_addresses_are_refused() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "169.254.169.254",
            "172.16.0.1",
            "192.168.1.1",
            "100.64.0.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:10.0.0.1",
            "0.0.0.0",
        ] {
            assert!(is_internal(ip.parse().unwrap()), "{ip}");
        }
        for ip in ["34.1.2.3", "2600:1f18::1"] {
            assert!(!is_internal(ip.parse().unwrap()), "{ip}");
        }
    }
}
