//! Twilio (docs/channels.md 4, 6, 7, 8, 12): WhatsApp and SMS on the environment's one shared
//! number. The adapter (signature, parsing, media URL rewriting, eve's re-signature), the proxy
//! eve's Twilio channel sends through, `TwilioDeliver` for the core's approval cards, and the
//! phone link routes. Phone numbers and message sids reach only Twilio and eve, never a log, an
//! event or a span.
use super::gateway::Gateway;
use super::identity;
use super::slack::{FileBody, is_internal};
use super::{
    Adapter, Card, CardState, ChannelError, ChannelKind, Deliver, Destination, ExternalId,
    ExternalUser, Inbound, InstallKey, Installation, MessageRef, Outbound, Secret, Sender,
    SpaceKind, ThreadKey, private_peer,
};
use crate::api::session::{Session, hash};
use crate::api::{ApiError, ApiState, Input, ratelimit};
use crate::channels::decision::MAX_TOKEN_LEN;
use crate::events::{self, Decision, Event, WithheldReason};
use crate::gate::args_hash;
use crate::guard::{Guard, NOTICE, screen};
use crate::ids::{AgentId, MemberId, SpaceId, TenantId, ToolId};
use crate::store::{self, AuditEntry, Store, StoreError};
use async_trait::async_trait;
use axum::body::Bytes;
use axum::extract::{OriginalUri, Path, Request, State};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Extension, Json, Router};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, KeyInit, Mac};
use http::{HeaderMap, HeaderValue, StatusCode, header};
use serde::Deserialize;
use serde_json::{Value, json};
use sha1::Sha1;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;
use tracing::Instrument;
use tracing::field::Empty;
use url::Url;
use uuid::Uuid;

pub const API_ORIGIN: &str = "https://api.twilio.com/";
/// The proxy's prefix: eve's Twilio client calls `{core}/private/v1/channels/twilio/api/<path>`.
pub const PROXY_PREFIX: &str = "/private/v1/channels/twilio/api/";
pub const SIGNATURE_HEADER: &str = "x-twilio-signature";
const WHATSAPP: &str = "whatsapp:";
const API_VERSION: &str = "2010-04-01";
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
// WhatsApp's own cap on a media file.
const MAX_MEDIA: usize = 16 * 1024 * 1024;
const MAX_FORM: usize = 64 * 1024;
// A live thread: WhatsApp's customer-service window, and the most a binding is trusted for.
const LIVE_THREAD: &str = "24 hours";
/// A phone code: 6 digits, 10 minutes, 5 tries (docs/channels.md 6.2).
const CODE_TTL: time::Duration = time::Duration::minutes(10);
const CODE_TRIES: i32 = 5;
// Codes cost money to send: per minute per member and per phone, and few in flight per member.
const SENDS_PER_MINUTE: i32 = 2;
const LIVE_CODES: i64 = 3;
const VERIFIES_PER_MINUTE: i32 = 10;
/// Daily code sends, against SMS pumping: per phone, per org, and per Twilio account (every org's
/// codes are paid by the one account).
pub const PHONE_CODES_PER_DAY: i32 = 5;
pub const ORG_CODES_PER_DAY: i32 = 50;
pub const ACCOUNT_CODES_PER_DAY: i32 = 500;
/// Wrong codes a phone may get in a day, across codes, members and orgs, before it is locked until
/// the day ends: slow guessing gets no further.
pub const PHONE_FAILS_PER_DAY: i32 = 10;
// Hosts Twilio's media URLs redirect to (docs/channels.md 17, item 12).
// ponytail: from Twilio's docs, not yet seen live; the spike confirms or extends the list.
const MEDIA_HOSTS: &[&str] = &["media.twiliocdn.com", "mms.twiliocdn.com"];
const MEDIA_S3: (&str, &str) = ("s3-external-1.amazonaws.com", "/media.twiliocdn.com/");

#[derive(Debug, thiserror::Error)]
pub enum TwilioConfigError {
    #[error("{0} is not set")]
    Missing(&'static str),
    #[error("{0} is not valid")]
    Invalid(&'static str),
}

/// What the Twilio pieces share: the account, the shared number and the re-signing setup. No
/// `Debug`: it holds the re-signing key.
pub struct TwilioConfig {
    /// `AC` and 32 hex characters.
    pub account_sid: String,
    /// The environment's one number, E.164; WhatsApp's sender is `whatsapp:<number>`.
    pub number: ExternalId,
    /// The core's key for re-signing what it forwards; eve verifies with it, never Twilio's token.
    pub resign_key: Secret,
    /// The URL eve's Twilio channels verify the re-signature over (`MANDATE_EVE_TWILIO_WEBHOOK_URL`).
    pub eve_webhook_url: String,
    /// The approved WhatsApp card template's content SID (`HX...`), if there is one.
    pub approval_template: Option<String>,
    /// Whether phone link codes go out (`MANDATE_TWILIO_LINK_CODES=on`); off, linking is paused.
    pub link_codes: bool,
}

impl TwilioConfig {
    /// `kind`'s address of the shared number: `whatsapp:+1...` or `+1...`.
    pub fn sender(&self, kind: ChannelKind) -> String {
        address(kind, &self.number)
    }
}

/// A phone's address on `kind`.
pub fn address(kind: ChannelKind, phone: &ExternalId) -> String {
    match kind {
        ChannelKind::Whatsapp => format!("{WHATSAPP}{}", phone.as_str()),
        _ => phone.as_str().to_owned(),
    }
}

/// E.164: `+`, then 7 to 15 digits, the first not 0.
pub fn phone(s: &str) -> Option<ExternalId> {
    let digits = s.strip_prefix('+')?;
    let ok = (7..=15).contains(&digits.len())
        && digits.bytes().all(|b| b.is_ascii_digit())
        && !digits.starts_with('0');
    ok.then(|| ExternalId::parse(s).ok()).flatten()
}

/// A Twilio sid: two capital letters and 32 hex characters.
fn sid(s: &str, prefixes: &[&str]) -> bool {
    s.len() == 34
        && prefixes.iter().any(|p| s.starts_with(p))
        && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// The Twilio kinds that are on: the gateway's adapters, the cards' delivers, phone links and the
/// proxy's sends all follow this list.
// ponytail: SMS halted until the sender-identity decision (Twilio From can be spoofed); see PR 56
// review finding 4. Add `ChannelKind::Sms` back here to turn it on.
const KINDS: &[ChannelKind] = &[ChannelKind::Whatsapp];

/// The kind and phone of a Twilio address (`whatsapp:+1...` or `+1...`).
fn parse_address(s: &str) -> Option<(ChannelKind, ExternalId)> {
    match s.strip_prefix(WHATSAPP) {
        Some(p) => Some((ChannelKind::Whatsapp, phone(p)?)),
        None => Some((ChannelKind::Sms, phone(s)?)),
    }
}

type Params = Vec<(String, String)>;

fn form(body: &[u8]) -> Result<Params, ChannelError> {
    serde_urlencoded::from_bytes(body).map_err(|_| ChannelError::Malformed)
}

fn param<'a>(p: &'a Params, key: &str) -> Option<&'a str> {
    p.iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.as_str())
        .filter(|v| !v.is_empty())
}

/// Twilio's signature: HMAC-SHA1 over the URL and every parameter sorted by name then value,
/// each name followed by its value. Identical pairs count once, as in eve's `twilioSignatureBase`.
fn mac(key: &str, url: &str, params: &Params) -> Result<Hmac<Sha1>, ChannelError> {
    let mut sorted: Vec<(&str, &str)> = params
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    sorted.sort_unstable();
    sorted.dedup();
    let mut m = <Hmac<Sha1> as KeyInit>::new_from_slice(key.as_bytes())
        .map_err(|_| ChannelError::Malformed)?;
    m.update(url.as_bytes());
    for (k, v) in sorted {
        m.update(k.as_bytes());
        m.update(v.as_bytes());
    }
    Ok(m)
}

/// The `X-Twilio-Signature` value for a form posted to `url`.
pub fn signature(key: &str, url: &str, params: &Params) -> Result<String, ChannelError> {
    Ok(STANDARD.encode(mac(key, url, params)?.finalize().into_bytes()))
}

/// The kind a webhook is for, read before it is verified only to pick which adapter verifies it.
pub fn kind_of(body: &[u8]) -> ChannelKind {
    let from = form(body)
        .ok()
        .and_then(|p| param(&p, "From").map(str::to_owned));
    match from.as_deref().is_some_and(|f| f.starts_with(WHATSAPP)) {
        true => ChannelKind::Whatsapp,
        false => ChannelKind::Sms,
    }
}

/// Twilio's REST API, behind a trait so tests run against a fake Twilio.
#[async_trait]
pub trait TwilioApi: Send + Sync {
    /// POSTs a form to `path` (after `https://api.twilio.com/`) with the account's real credentials.
    async fn post(&self, path: &str, form: &Params) -> Result<(u16, Bytes), ChannelError>;
    /// GETs `path` with the real credentials.
    async fn get(&self, path: &str) -> Result<(u16, Bytes), ChannelError>;
    /// A media file at `path`: Twilio's answer, or the one redirect it gives to its media host.
    async fn media(&self, path: &str) -> Result<FileBody, ChannelError>;
}

fn media_host(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https"
        && url.port().is_none()
        && (MEDIA_HOSTS.contains(&host)
            || (host == MEDIA_S3.0 && url.path().starts_with(MEDIA_S3.1)))
}

/// Resolves only Twilio's API and media hosts, and only to public addresses.
struct PublicTwilioResolver;

impl reqwest::dns::Resolve for PublicTwilioResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_ascii_lowercase();
        Box::pin(async move {
            let allowed = host == "api.twilio.com"
                || MEDIA_HOSTS.contains(&host.as_str())
                || host == MEDIA_S3.0;
            if !allowed {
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

/// The real Twilio client: Twilio's hosts only, public addresses only, HTTPS only, and no
/// redirect followed except a media file's one hop to Twilio's media host (without credentials).
pub struct TwilioHttp {
    http: reqwest::Client,
    account_sid: String,
    auth_token: Secret,
}

fn unreachable(_: reqwest::Error) -> ChannelError {
    ChannelError::Unreachable
}

impl TwilioHttp {
    pub fn new(account_sid: String, auth_token: Secret) -> Result<TwilioHttp, ChannelError> {
        let http = reqwest::Client::builder()
            .dns_resolver(Arc::new(PublicTwilioResolver))
            .redirect(reqwest::redirect::Policy::none())
            .https_only(true)
            .connect_timeout(Duration::from_secs(5))
            .timeout(CALL_TIMEOUT)
            .build()
            .map_err(|_| ChannelError::Unreachable)?;
        Ok(TwilioHttp {
            http,
            account_sid,
            auth_token,
        })
    }

    fn url(path: &str) -> String {
        format!("{API_ORIGIN}{path}")
    }

    async fn answer(res: reqwest::Response) -> Result<(u16, Bytes), ChannelError> {
        let status = res.status().as_u16();
        Ok((status, res.bytes().await.map_err(unreachable)?))
    }

    async fn read(mut res: reqwest::Response) -> Result<FileBody, ChannelError> {
        let content_type = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(unreachable)? {
            if bytes.len() + chunk.len() > MAX_MEDIA {
                return Err(ChannelError::Refused);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(FileBody {
            content_type,
            bytes: bytes.into(),
        })
    }
}

#[async_trait]
impl TwilioApi for TwilioHttp {
    async fn post(&self, path: &str, form: &Params) -> Result<(u16, Bytes), ChannelError> {
        let res = self
            .http
            .post(Self::url(path))
            .basic_auth(&self.account_sid, Some(self.auth_token.expose()))
            .form(form)
            .send()
            .await
            .map_err(unreachable)?;
        Self::answer(res).await
    }

    async fn get(&self, path: &str) -> Result<(u16, Bytes), ChannelError> {
        let res = self
            .http
            .get(Self::url(path))
            .basic_auth(&self.account_sid, Some(self.auth_token.expose()))
            .send()
            .await
            .map_err(unreachable)?;
        Self::answer(res).await
    }

    async fn media(&self, path: &str) -> Result<FileBody, ChannelError> {
        let res = self
            .http
            .get(Self::url(path))
            .basic_auth(&self.account_sid, Some(self.auth_token.expose()))
            .send()
            .await
            .map_err(unreachable)?;
        if res.status().is_success() {
            return Self::read(res).await;
        }
        if !res.status().is_redirection() {
            return Err(ChannelError::Provider(res.status().as_u16()));
        }
        let next = res
            .headers()
            .get(header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|l| Url::parse(l).ok())
            .filter(media_host)
            .ok_or(ChannelError::Refused)?;
        // The media host's URL is presigned: Twilio's credentials never go there.
        let res = self.http.get(next).send().await.map_err(unreachable)?;
        if !res.status().is_success() {
            return Err(ChannelError::Provider(res.status().as_u16()));
        }
        Self::read(res).await
    }
}

/// Twilio for the core: its configuration, the real auth token (to verify webhooks) and its API.
pub struct Twilio {
    pub config: Arc<TwilioConfig>,
    auth_token: Secret,
    pub api: Arc<dyn TwilioApi>,
}

impl Twilio {
    pub fn new(config: TwilioConfig, auth_token: Secret, api: Arc<dyn TwilioApi>) -> Arc<Twilio> {
        Arc::new(Twilio {
            config: Arc::new(config),
            auth_token,
            api,
        })
    }

    /// From the environment (docs/channels.md 13); `None` (Twilio off) unless
    /// `MANDATE_TWILIO_ACCOUNT_SID` is set, and then everything else it needs must be.
    pub fn from_env(
        get: impl Fn(&str) -> Option<String>,
    ) -> Result<Option<Arc<Twilio>>, TwilioConfigError> {
        use TwilioConfigError::{Invalid, Missing};
        let Some(account_sid) = get("MANDATE_TWILIO_ACCOUNT_SID") else {
            return Ok(None);
        };
        let need = |k: &'static str| get(k).ok_or(Missing(k));
        if !sid(&account_sid, &["AC"]) {
            return Err(Invalid("MANDATE_TWILIO_ACCOUNT_SID"));
        }
        let auth_token = Secret::new(need("MANDATE_TWILIO_AUTH_TOKEN")?);
        let resign_key = need("MANDATE_TWILIO_RESIGN_KEY")?;
        // 32 random bytes, base64url: anything shorter is not the key deploy.md makes.
        if resign_key.len() < 43 {
            return Err(Invalid("MANDATE_TWILIO_RESIGN_KEY"));
        }
        let number = need("MANDATE_WHATSAPP_FROM")?
            .strip_prefix(WHATSAPP)
            .and_then(phone)
            .ok_or(Invalid("MANDATE_WHATSAPP_FROM"))?;
        let eve_webhook_url = need("MANDATE_EVE_TWILIO_WEBHOOK_URL")?;
        if Url::parse(&eve_webhook_url).is_err() {
            return Err(Invalid("MANDATE_EVE_TWILIO_WEBHOOK_URL"));
        }
        let approval_template = get("MANDATE_TWILIO_APPROVAL_TEMPLATE");
        if approval_template
            .as_deref()
            .is_some_and(|t| !sid(t, &["HX"]))
        {
            return Err(Invalid("MANDATE_TWILIO_APPROVAL_TEMPLATE"));
        }
        let api = TwilioHttp::new(account_sid.clone(), auth_token.clone())
            .map_err(|_| Invalid("MANDATE_TWILIO_ACCOUNT_SID"))?;
        let config = TwilioConfig {
            account_sid,
            number,
            resign_key: Secret::new(resign_key),
            eve_webhook_url,
            approval_template,
            // Off unless asked: link codes go by SMS, which the owner turned off (F18, SMS pumping).
            link_codes: get("MANDATE_TWILIO_LINK_CODES").as_deref() == Some("on"),
        };
        Ok(Some(Twilio::new(config, auth_token, Arc::new(api))))
    }

    /// The gateway's adapters, one per kind. `private_base` is the core's private origin as eve
    /// reaches it; without it media URLs are removed instead of pointed at the proxy.
    pub fn adapters(&self, private_base: Option<&str>) -> Vec<Arc<dyn Adapter>> {
        let media_base = private_base.map(|b| format!("{}{PROXY_PREFIX}", b.trim_end_matches('/')));
        KINDS
            .iter()
            .map(|&kind| {
                Arc::new(TwilioAdapter {
                    kind,
                    auth_token: self.auth_token.clone(),
                    config: self.config.clone(),
                    media_base: media_base.clone(),
                }) as Arc<dyn Adapter>
            })
            .collect()
    }

    /// The approval cards' `Deliver`s, one per kind.
    pub fn delivers(&self) -> Vec<Arc<dyn Deliver>> {
        KINDS
            .iter()
            .map(|&kind| {
                Arc::new(TwilioDeliver {
                    kind,
                    config: self.config.clone(),
                    api: self.api.clone(),
                }) as Arc<dyn Deliver>
            })
            .collect()
    }

    /// The proxy's private routes; never through the tunnel, and each refuses a loopback peer.
    pub fn private_routes(
        self: &Arc<Self>,
        store: Store,
        key: Secret,
        guard: Arc<dyn Guard>,
    ) -> Router {
        let p = Arc::new(TwilioProxy {
            store,
            key,
            twilio: self.clone(),
            guard,
        });
        Router::new()
            .route(
                "/private/v1/channels/twilio/api/{*path}",
                post(proxy_post).get(proxy_get),
            )
            .with_state(p)
    }

    /// The phone link routes of section 6.2, behind the API's session and CSRF checks.
    pub fn web_routes(self: &Arc<Self>) -> Router<Arc<ApiState>> {
        Router::new()
            .route("/v1/channels/{kind}/link", post(link_start))
            .route("/v1/channels/{kind}/link/verify", post(link_verify))
            .layer(Extension(self.clone()))
    }

    /// Sends a plain text from the shared number; the message sid.
    async fn send_text(
        &self,
        kind: ChannelKind,
        to: &ExternalId,
        body: &str,
    ) -> Result<MessageRef, ChannelError> {
        let form = vec![
            ("To".to_owned(), address(kind, to)),
            ("From".to_owned(), self.config.sender(kind)),
            ("Body".to_owned(), body.to_owned()),
        ];
        send(self.api.as_ref(), &self.config, form).await
    }
}

fn messages_path(config: &TwilioConfig) -> String {
    format!(
        "{API_VERSION}/Accounts/{}/Messages.json",
        config.account_sid
    )
}

/// POSTs a message; its sid, or the provider's status.
async fn send(
    api: &dyn TwilioApi,
    config: &TwilioConfig,
    form: Params,
) -> Result<MessageRef, ChannelError> {
    let (status, body) = api.post(&messages_path(config), &form).await?;
    if !(200..300).contains(&status) {
        return Err(ChannelError::Provider(status));
    }
    let v: Value = serde_json::from_slice(&body).map_err(|_| ChannelError::Malformed)?;
    v["sid"]
        .as_str()
        .filter(|s| sid(s, &["SM", "MM"]))
        .and_then(|s| MessageRef::parse(s).ok())
        .ok_or(ChannelError::Malformed)
}

/// The adapter for one of the shared number's kinds.
pub struct TwilioAdapter {
    kind: ChannelKind,
    auth_token: Secret,
    config: Arc<TwilioConfig>,
    /// `{private}/private/v1/channels/twilio/api/`, where eve fetches media through the proxy.
    media_base: Option<String>,
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// A TwiML answer: one reply message, or none.
pub fn twiml(message: Option<&str>) -> Response {
    let inner = message
        .map(|m| format!("<Message>{}</Message>", escape_xml(m)))
        .unwrap_or_default();
    let body = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response>{inner}</Response>");
    ([(header::CONTENT_TYPE, "text/xml; charset=utf-8")], body).into_response()
}

impl TwilioAdapter {
    /// Moves an `api.twilio.com` media URL of this account to the proxy; `None` drops it.
    fn media_url(&self, url: &str) -> Option<String> {
        let base = self.media_base.as_deref()?;
        let rest = url.strip_prefix(API_ORIGIN)?;
        media_path(&self.config, rest).then(|| format!("{base}{rest}"))
    }
}

/// `2010-04-01/Accounts/<ours>/Messages/<MM>/Media/<ME>`, and nothing else.
fn media_path(config: &TwilioConfig, path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    matches!(
        parts.as_slice(),
        [v, "Accounts", acct, "Messages", msg, "Media", media]
            if *v == API_VERSION && *acct == config.account_sid
                && sid(msg, &["MM", "SM"]) && sid(media, &["ME"])
    )
}

#[async_trait]
impl Adapter for TwilioAdapter {
    fn kind(&self) -> ChannelKind {
        self.kind
    }

    fn verify(
        &self,
        headers: &HeaderMap,
        url: &str,
        body: &[u8],
        _now: OffsetDateTime,
    ) -> Result<(), ChannelError> {
        let given = headers
            .get(SIGNATURE_HEADER)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| STANDARD.decode(s).ok())
            .ok_or(ChannelError::BadSignature)?;
        let params = form(body).map_err(|_| ChannelError::BadSignature)?;
        // Constant time. Twilio signs no timestamp: a replay is caught by its MessageSid.
        mac(self.auth_token.expose(), url, &params)?
            .verify_slice(&given)
            .map_err(|_| ChannelError::BadSignature)
    }

    fn parse(&self, _headers: &HeaderMap, body: &[u8]) -> Result<Inbound, ChannelError> {
        let p = form(body)?;
        // Delivery receipts and anything but a message to the shared number are not ours to act on.
        if param(&p, "Body").is_none()
            && param(&p, "NumMedia").is_none_or(|n| n == "0")
            && param(&p, "ButtonPayload").is_none()
        {
            return Ok(Inbound::Ignore);
        }
        let (Some(from), Some(to)) = (param(&p, "From"), param(&p, "To")) else {
            return Err(ChannelError::Malformed);
        };
        if to != self.config.sender(self.kind) {
            return Ok(Inbound::Ignore);
        }
        let (kind, number) = parse_address(from).ok_or(ChannelError::Malformed)?;
        if kind != self.kind {
            return Err(ChannelError::Malformed);
        }
        let sender = ExternalUser {
            kind,
            id: number.clone(),
        };
        if let Some(payload) = param(&p, "ButtonPayload") {
            // Only the core's own decide buttons; any other quick reply is dropped.
            if !payload.starts_with("d1.") || payload.len() > MAX_TOKEN_LEN {
                return Ok(Inbound::Ignore);
            }
            return Ok(Inbound::CoreAction {
                install: InstallKey::Shared,
                sender,
                token: payload.to_owned(),
                card: None,
            });
        }
        let event_id = param(&p, "MessageSid")
            .or_else(|| param(&p, "SmsMessageSid"))
            .filter(|s| ExternalId::parse(s).is_ok())
            .ok_or(ChannelError::Malformed)?;
        // eve's continuation token: the channel file's name, then `<from>:<to>`.
        let thread = ThreadKey::parse(&format!("{}:{from}:{to}", kind.as_str()))
            .map_err(|_| ChannelError::Malformed)?;
        Ok(Inbound::Message {
            install: InstallKey::Shared,
            sender: Sender::User(sender),
            space: (number, SpaceKind::Direct),
            thread,
            event_id: Some(event_id.to_owned()),
            // Every message to the number is a DM, which may start a thread.
            opens: true,
        })
    }

    fn rewrite_inbound(&self, body: &[u8]) -> Result<Vec<u8>, ChannelError> {
        let mut out = Params::new();
        for (k, v) in form(body)? {
            let media = k
                .strip_prefix("MediaUrl")
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
            if media {
                if let Some(moved) = self.media_url(&v) {
                    out.push((k, moved));
                }
            } else if !k.contains("Url") {
                out.push((k, v));
            }
        }
        serde_urlencoded::to_string(&out)
            .map(String::into_bytes)
            .map_err(|_| ChannelError::Malformed)
    }

    fn eve_route(&self) -> &'static str {
        match self.kind {
            ChannelKind::Whatsapp => "/eve/v1/whatsapp/messages",
            _ => "/eve/v1/sms/messages",
        }
    }

    fn forward_headers(&self, body: &[u8]) -> Result<HeaderMap, ChannelError> {
        let sig = signature(
            self.config.resign_key.expose(),
            &self.config.eve_webhook_url,
            &form(body)?,
        )?;
        let mut h = HeaderMap::new();
        h.insert(
            SIGNATURE_HEADER,
            HeaderValue::from_str(&sig).map_err(|_| ChannelError::Malformed)?,
        );
        Ok(h)
    }

    async fn prompt_link(
        &self,
        _inst: Option<&Installation>,
        _to: &ExternalUser,
        link: &Url,
    ) -> Result<Response, ChannelError> {
        // The webhook's own reply: no API call, and nothing to an installation.
        let mut res = twiml(Some(&format!(
            "To talk to your agent here, link this number in Mandate first: {link}"
        )));
        res.extensions_mut().insert(CoreReply);
        Ok(res)
    }

    fn outbound(&self, method: &str) -> Option<Outbound> {
        match method {
            "messages" => Some(Outbound {
                name: "messages",
                write: true,
                guarded: true,
                stream: false,
            }),
            "media" => Some(Outbound {
                name: "media",
                write: false,
                guarded: false,
                stream: false,
            }),
            _ => None,
        }
    }

    fn visible_text(&self, method: &str, body: &Value) -> Result<String, ChannelError> {
        let rule = self.outbound(method).ok_or(ChannelError::Refused)?;
        if !rule.guarded {
            return Ok(String::new());
        }
        body["Body"]
            .as_str()
            .map(str::to_owned)
            .ok_or(ChannelError::Malformed)
    }
}

/// Marks a TwiML answer the core wrote itself (the link prompt), the only one Twilio may get.
#[derive(Clone, Copy)]
struct CoreReply;

/// `POST /v1/channels/twilio/messages`: picks the kind from the sender's address, then runs the
/// gateway. A success is answered with an empty `<Response/>` unless the core wrote the TwiML:
/// eve's answer is never relayed, since its `<Message>` or `<Redirect>` would skip the proxy's
/// guard, live-thread check and audit.
pub async fn inbound(
    State(gw): State<Arc<Gateway>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let kind = kind_of(&body);
    let res = gw.inbound(kind, uri.path(), &headers, body).await;
    if res.status().is_success() && res.extensions().get::<CoreReply>().is_none() {
        return twiml(None);
    }
    res
}

/// Strips control characters and runs of spaces (WhatsApp template variables refuse both) and
/// cuts to `max` characters.
fn plain(s: &str, max: usize) -> String {
    let words: Vec<&str> = s
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|w| !w.is_empty())
        .collect();
    let joined = words.join(" ");
    match joined.chars().count() > max {
        true => joined.chars().take(max).chain(['…']).collect(),
        false => joined,
    }
}

fn via_name(k: ChannelKind) -> &'static str {
    match k {
        ChannelKind::Web => "the web",
        ChannelKind::Slack => "Slack",
        ChannelKind::Whatsapp => "WhatsApp",
        ChannelKind::Sms => "SMS",
    }
}

fn state_line(card: &Card) -> String {
    match &card.state {
        CardState::Pending => "Waiting for an OK.".to_owned(),
        CardState::Approved { by, via } => {
            format!("Approved by {} on {}.", plain(by, 80), via_name(*via))
        }
        CardState::Denied { by, via } => {
            format!("Denied by {} on {}.", plain(by, 80), via_name(*via))
        }
        CardState::Expired => "Expired.".to_owned(),
    }
}

fn headline(card: &Card) -> String {
    // The first line is the notification preview: who asked and which agent, nothing more.
    format!(
        "{} asked {} for an OK.",
        plain(&card.requester, 80),
        plain(&card.agent, 80)
    )
}

fn detail_line(card: &Card) -> String {
    const OPEN: &str = "Open in Mandate to see this request.";
    match &card.detail {
        // A masked summary hides what the decider approves: say where the full request is.
        Some(d) if d.masked => format!(
            "{}: {} {OPEN}",
            plain(&d.tool, 100),
            plain(&d.args_summary, 400)
        ),
        Some(d) => format!("{}: {}", plain(&d.tool, 100), plain(&d.args_summary, 400)),
        None => OPEN.to_owned(),
    }
}

/// A card as text: SMS, and WhatsApp without a template. Decisions go through the web link.
pub fn card_text(card: &Card) -> String {
    let mut lines = vec![headline(card), detail_line(card), state_line(card)];
    if card.state == CardState::Pending {
        lines.push(format!("Decide in Mandate: {}", card.open_url));
    }
    lines.join("\n")
}

/// Posts the core's approval cards from the shared number. WhatsApp cards with buttons use the
/// approved template, whose quick replies carry the decision tokens back as `ButtonPayload`.
pub struct TwilioDeliver {
    kind: ChannelKind,
    config: Arc<TwilioConfig>,
    api: Arc<dyn TwilioApi>,
}

impl TwilioDeliver {
    /// The member's phone a card goes to: a linked account, or the phone of a thread on the number.
    fn recipient(&self, to: &Destination) -> Result<ExternalId, ChannelError> {
        match to {
            Destination::Direct { to } if to.kind == self.kind => phone(to.id.as_str()),
            Destination::Direct { .. } => None,
            Destination::Thread { thread, .. } => thread
                .as_str()
                .strip_prefix(self.kind.as_str())
                .and_then(|r| r.strip_prefix(':'))
                .and_then(|r| r.strip_suffix(&format!(":{}", self.config.sender(self.kind))))
                .and_then(parse_address)
                .filter(|(k, _)| *k == self.kind)
                .map(|(_, p)| p),
        }
        .ok_or(ChannelError::Malformed)
    }
}

#[async_trait]
impl Deliver for TwilioDeliver {
    fn kind(&self) -> ChannelKind {
        self.kind
    }

    async fn post(
        &self,
        _inst: &Installation,
        to: &Destination,
        card: &Card,
    ) -> Result<MessageRef, ChannelError> {
        let phone = self.recipient(to)?;
        let mut form = vec![
            ("To".to_owned(), address(self.kind, &phone)),
            ("From".to_owned(), self.config.sender(self.kind)),
        ];
        let token = |d: Decision| card.buttons.iter().find(|b| b.decision == d);
        match (
            self.kind,
            &self.config.approval_template,
            token(Decision::Approved),
            token(Decision::Denied),
        ) {
            (ChannelKind::Whatsapp, Some(template), Some(yes), Some(no)) => {
                // Works in and outside WhatsApp's 24-hour window.
                let vars = json!({
                    "1": plain(&card.requester, 80),
                    "2": plain(&card.agent, 80),
                    "3": detail_line(card),
                    "4": yes.token,
                    "5": no.token,
                });
                form.push(("ContentSid".to_owned(), template.clone()));
                form.push(("ContentVariables".to_owned(), vars.to_string()));
            }
            _ => form.push(("Body".to_owned(), card_text(card))),
        }
        send(self.api.as_ref(), &self.config, form).await
    }

    /// A text message cannot be edited: the decision or expiry follows as a short message to the
    /// same phone.
    async fn update(
        &self,
        _inst: &Installation,
        msg: &MessageRef,
        card: &Card,
    ) -> Result<(), ChannelError> {
        if !sid(msg.as_str(), &["SM", "MM"]) {
            return Err(ChannelError::Malformed);
        }
        let path = format!(
            "{API_VERSION}/Accounts/{}/Messages/{}.json",
            self.config.account_sid,
            msg.as_str()
        );
        let (status, body) = self.api.get(&path).await?;
        if status != 200 {
            return Err(ChannelError::Provider(status));
        }
        let v: Value = serde_json::from_slice(&body).map_err(|_| ChannelError::Malformed)?;
        let to = v["to"]
            .as_str()
            .and_then(parse_address)
            .filter(|(k, _)| *k == self.kind)
            .map(|(_, p)| p)
            .ok_or(ChannelError::Malformed)?;
        let text = format!(
            "{}'s request to {}: {}",
            plain(&card.requester, 80),
            plain(&card.agent, 80),
            state_line(card)
        );
        let form = vec![
            ("To".to_owned(), address(self.kind, &to)),
            ("From".to_owned(), self.config.sender(self.kind)),
            ("Body".to_owned(), text),
        ];
        send(self.api.as_ref(), &self.config, form).await.map(drop)
    }
}

/// The proxy eve's Twilio channels send through: the proxy key, Twilio's two endpoints eve uses,
/// a live thread for every message, the shared sender, the output guard, then the real token.
struct TwilioProxy {
    store: Store,
    key: Secret,
    twilio: Arc<Twilio>,
    guard: Arc<dyn Guard>,
}

/// A Twilio-shaped refusal: eve's client reads a non-2xx status as a failed call.
fn refused(status: StatusCode, reason: &str) -> Response {
    let body =
        json!({ "code": 0, "message": format!("mandate_{reason}"), "status": status.as_u16() });
    (status, Json(body)).into_response()
}

/// Where a message may go: the tenant and agent of the phone's live thread on the number.
struct LiveThread {
    tenant: TenantId,
    member: MemberId,
    agent: AgentId,
    space: SpaceId,
    conversation: Option<Uuid>,
}

impl TwilioProxy {
    fn authorized(&self, req: &Request) -> bool {
        let given = req
            .headers()
            .get(super::proxy::PROXY_KEY_HEADER)
            .map(|v| v.as_bytes())
            .unwrap_or_default();
        private_peer(req.extensions()) && bool::from(given.ct_eq(self.key.expose().as_bytes()))
    }

    /// The phone's linked member, and their thread on this kind that heard from them in the last
    /// 24 hours (the only place eve may write). The thread's conversation must be that member's,
    /// so a phone linked to someone else since never gets the last owner's (ORY-287).
    async fn live_thread(
        &self,
        kind: ChannelKind,
        phone: &ExternalId,
    ) -> Result<Option<LiveThread>, StoreError> {
        let user = ExternalUser {
            kind,
            id: phone.clone(),
        };
        let Some(inst) =
            identity::resolve(&self.store, kind, &InstallKey::Shared, Some(&user)).await?
        else {
            return Ok(None);
        };
        let mut tx = self.store.begin(&inst.tenant).await?;
        let Some(member) = identity::member_for(&mut tx, &user).await? else {
            return Ok(None);
        };
        let row: Option<(String, String, Option<Uuid>)> = sqlx::query_as(sqlx::AssertSqlSafe(
            format!(
                "select t.agent, t.space, t.conversation from channel_spaces s join channel_threads t \
                   on t.tenant_id = s.tenant_id and t.space = s.id \
                 join conversations c on c.tenant_id = t.tenant_id and c.id = t.conversation \
                 where s.tenant_id = current_setting('mandate.tenant', true) and s.installation = $1 \
                   and s.external_id = $2 and t.last_inbound_at > now() - interval '{LIVE_THREAD}' \
                   and c.member = $3 \
                 order by t.last_inbound_at desc limit 1"
            ),
        ))
        .bind(inst.id)
        .bind(phone.as_str())
        .bind(member.as_str())
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        let Some((agent, space, conversation)) = row else {
            return Ok(None);
        };
        Ok(Some(LiveThread {
            tenant: inst.tenant,
            member,
            agent: AgentId::parse(&agent)?,
            space: SpaceId::parse(&space)?,
            conversation,
        }))
    }

    /// `POST .../Accounts/<ours>/Messages.json`: To, From and Body only.
    async fn message(
        &self,
        kind_and_body: Params,
    ) -> Result<(&'static str, Response), ChannelError> {
        let bad = || Ok(("refused", refused(StatusCode::BAD_REQUEST, "invalid")));
        let mut to = None;
        let mut from = None;
        let mut text = None;
        for (k, v) in kind_and_body {
            match k.as_str() {
                "To" => to = Some(v),
                "From" => from = Some(v),
                "Body" => text = Some(v),
                // eve's own delivery callback setting; Twilio would call a URL with it.
                "StatusCallback" => {}
                // Media, templates and other senders are never eve's to choose.
                _ => return bad(),
            }
        }
        let (Some(to), Some(text)) = (to, text) else {
            return bad();
        };
        let Some((kind, phone)) = parse_address(&to).filter(|(k, _)| KINDS.contains(k)) else {
            return bad();
        };
        let sender = self.twilio.config.sender(kind);
        if from.is_some_and(|f| f != sender) {
            return bad();
        }
        let Some(live) = self.live_thread(kind, &phone).await? else {
            return Ok((
                "refused",
                refused(StatusCode::FORBIDDEN, "channel_not_bound"),
            ));
        };
        crate::telemetry::record_tenant(live.tenant.as_str());
        let mut form = vec![
            ("To".to_owned(), to),
            ("From".to_owned(), sender),
            ("Body".to_owned(), text.clone()),
        ];
        let mut outcome = "sent";
        if !text.trim().is_empty() {
            match screen(self.guard.as_ref(), &text).await {
                Ok(None) => {}
                Ok(Some(masked)) => {
                    self.audit(kind, &live, None, &text).await?;
                    form[2].1 = masked;
                    outcome = "masked";
                }
                Err(reason) => {
                    self.withhold(kind, &live, reason, &text).await?;
                    form[2].1 = NOTICE.to_owned();
                    outcome = "withheld";
                }
            }
        }
        let path = messages_path(&self.twilio.config);
        let (status, answer) = self.twilio.api.post(&path, &form).await?;
        if outcome == "withheld" {
            return Ok((outcome, refused(StatusCode::FORBIDDEN, "withheld")));
        }
        let mut res = (
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            answer,
        )
            .into_response();
        res.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        Ok((outcome, res))
    }

    /// The audit row and `message.withheld.v1` of a withheld message, in one transaction.
    async fn withhold(
        &self,
        kind: ChannelKind,
        live: &LiveThread,
        reason: &'static str,
        text: &str,
    ) -> Result<(), StoreError> {
        let reason = match reason {
            "guard_blocked" => WithheldReason::GuardBlocked,
            _ => WithheldReason::GuardError,
        };
        self.audit(kind, live, Some(reason), text).await
    }

    /// The guard's audit row, by the text's hash only: withheld with `reason` (and
    /// `message.withheld.v1` in the same transaction), or masked if `None`.
    async fn audit(
        &self,
        kind: ChannelKind,
        live: &LiveThread,
        reason: Option<WithheldReason>,
        text: &str,
    ) -> Result<(), StoreError> {
        let mut tx = self.store.begin(&live.tenant).await?;
        let entry = AuditEntry {
            agent: live.agent.clone(),
            member: live.member.clone(),
            tool: ToolId::parse("guard.output")?,
            args_hash: args_hash(&Value::String(text.to_owned())),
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
        store::audit_in(&mut tx, &entry, Some(&live.space)).await?;
        if let Some(reason) = reason {
            let event = Event::MessageWithheld {
                agent: live.agent.clone(),
                kind,
                reason,
                member: Some(live.member.clone()),
                conversation: live.conversation,
            };
            events::publish(&mut tx, event).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn post(&self, path: &str, req: Request) -> (&'static str, &'static str, Response) {
        if !self.authorized(&req) {
            let r = refused(StatusCode::UNAUTHORIZED, "unauthorized");
            return ("other", "refused", r);
        }
        if path != messages_path(&self.twilio.config) {
            let r = refused(StatusCode::FORBIDDEN, "method_not_allowed");
            return ("other", "refused", r);
        }
        let Ok(bytes) = axum::body::to_bytes(req.into_body(), MAX_FORM).await else {
            return (
                "messages",
                "refused",
                refused(StatusCode::BAD_REQUEST, "invalid"),
            );
        };
        let Ok(params) = form(&bytes) else {
            return (
                "messages",
                "refused",
                refused(StatusCode::BAD_REQUEST, "invalid"),
            );
        };
        match self.message(params).await {
            Ok((outcome, res)) => ("messages", outcome, res),
            Err(e) => {
                tracing::warn!(error = %e, "twilio proxy call failed");
                let r = refused(StatusCode::BAD_GATEWAY, "unavailable");
                ("messages", "error", r)
            }
        }
    }

    /// `GET .../Messages/<MM>/Media/<ME>`: the file, never Twilio's or its media host's URL.
    // ponytail: any media of the account is fetched by its sids, which eve only sees in forwards.
    async fn get(&self, path: &str, req: Request) -> (&'static str, &'static str, Response) {
        if !self.authorized(&req) {
            let r = refused(StatusCode::UNAUTHORIZED, "unauthorized");
            return ("other", "refused", r);
        }
        if !media_path(&self.twilio.config, path) {
            let r = refused(StatusCode::FORBIDDEN, "method_not_allowed");
            return ("other", "refused", r);
        }
        match self.twilio.api.media(path).await {
            Ok(f) => {
                let mut r = f.bytes.into_response();
                if let Some(ct) = f.content_type.and_then(|c| c.parse().ok()) {
                    r.headers_mut().insert(header::CONTENT_TYPE, ct);
                }
                ("media", "sent", r)
            }
            Err(ChannelError::Refused) => (
                "media",
                "refused",
                StatusCode::PAYLOAD_TOO_LARGE.into_response(),
            ),
            Err(ChannelError::Provider(404)) => {
                ("media", "error", StatusCode::NOT_FOUND.into_response())
            }
            Err(_) => ("media", "error", StatusCode::BAD_GATEWAY.into_response()),
        }
    }
}

fn proxy_span() -> tracing::Span {
    tracing::info_span!(
        "channel.proxy",
        channel.kind = "twilio",
        method = Empty,
        outcome = Empty,
        tenant.id = Empty
    )
}

async fn proxy_post(
    State(p): State<Arc<TwilioProxy>>,
    Path(path): Path<String>,
    req: Request,
) -> Response {
    let span = proxy_span();
    let (method, outcome, res) = p.post(&path, req).instrument(span.clone()).await;
    span.record("method", method);
    span.record("outcome", outcome);
    res
}

async fn proxy_get(
    State(p): State<Arc<TwilioProxy>>,
    Path(path): Path<String>,
    req: Request,
) -> Response {
    let span = proxy_span();
    let (method, outcome, res) = p.get(&path, req).instrument(span.clone()).await;
    span.record("method", method);
    span.record("outcome", outcome);
    res
}

const NOT_INSTALLED: ApiError = ApiError::new(
    StatusCode::CONFLICT,
    "not_installed",
    "Your organization has not turned this channel on.",
);
const LINKING_PAUSED: ApiError = ApiError::new(
    StatusCode::SERVICE_UNAVAILABLE,
    "linking_paused",
    "Linking a phone is paused for now. Please try again later.",
);
const BAD_PHONE: ApiError = ApiError::new(
    StatusCode::UNPROCESSABLE_ENTITY,
    "invalid_input",
    "Enter the number in international format, like +15551234567.",
);
const WRONG_CODE: ApiError = ApiError::new(
    StatusCode::BAD_REQUEST,
    "wrong_code",
    "That code is wrong or has expired.",
);
const TAKEN: ApiError = ApiError::new(
    StatusCode::CONFLICT,
    "taken",
    "This number is already linked to someone else.",
);
const DAILY_LIMIT: ApiError = ApiError::new(
    StatusCode::TOO_MANY_REQUESTS,
    "daily_limit",
    "Too many codes were sent today. Please try again tomorrow.",
);
const PHONE_LOCKED: ApiError = ApiError::new(
    StatusCode::TOO_MANY_REQUESTS,
    "phone_locked",
    "Too many wrong codes for this number today. Please try again tomorrow.",
);
const UNAVAILABLE: ApiError = ApiError::new(
    StatusCode::SERVICE_UNAVAILABLE,
    "unavailable",
    "We could not send the code. Please try again.",
);

fn phone_kind(kind: &str) -> Result<ChannelKind, ApiError> {
    match kind {
        "whatsapp" => Ok(ChannelKind::Whatsapp),
        "sms" => Ok(ChannelKind::Sms),
        _ => Err(ApiError::not_found()),
    }
    .and_then(|k| KINDS.contains(&k).then_some(k).ok_or(ApiError::not_found()))
}

/// The stored form of a code: bound to its pending link and phone, never kept in the clear.
fn code_hash(pending: Uuid, phone: &ExternalId, code: &str) -> [u8; 32] {
    hash(&format!("phone-code:{pending}:{}:{code}", phone.as_str()))
}

fn new_code() -> Result<String, ApiError> {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).map_err(|_| {
        tracing::error!("system random source failed");
        ApiError::internal()
    })?;
    Ok(format!("{:06}", u64::from_le_bytes(b) % 1_000_000))
}

async fn limit(api: &ApiState, key: &str, max: i32) -> Result<(), ApiError> {
    match ratelimit::hit(&api.store, key, max, OffsetDateTime::now_utc()).await? {
        Some(secs) => Err(ApiError::rate_limited(secs)),
        None => Ok(()),
    }
}

/// Today's count of `key` after adding `add` (0 only reads, -1 gives one back), never below 0.
// ponytail: kept in `rate_limits` under the end of the UTC day, so `ratelimit::hit`'s sweep of past
// windows keeps it until then (no migration); a fixed day, so a cap can be met twice across midnight.
async fn day_count(store: &Store, key: &str, add: i32) -> Result<i32, StoreError> {
    let end = OffsetDateTime::now_utc()
        .date()
        .next_day()
        .ok_or_else(|| sqlx::Error::Protocol("clock out of range".into()))?
        .midnight()
        .assume_utc();
    let mut tx = store.begin_untenanted().await?;
    let count: i32 = if add == 0 {
        sqlx::query_scalar(
            "select coalesce(max(count), 0) from rate_limits where key = $1 and window_start = $2",
        )
        .bind(hash(key).as_slice())
        .bind(end)
        .fetch_one(&mut *tx)
        .await?
    } else {
        sqlx::query_scalar(
            "insert into rate_limits (key, window_start, count) values ($1, $2, greatest($3, 0)) \
             on conflict (key, window_start) do update set count = greatest(rate_limits.count + $3, 0) \
             returning count",
        )
        .bind(hash(key).as_slice())
        .bind(end)
        .bind(add)
        .fetch_one(&mut *tx)
        .await?
    };
    tx.commit().await?;
    Ok(count)
}

fn fails_key(phone: &ExternalId) -> String {
    format!("phone-fails:{}", phone.as_str())
}

async fn locked(store: &Store, phone: &ExternalId) -> Result<bool, StoreError> {
    Ok(day_count(store, &fails_key(phone), 0).await? >= PHONE_FAILS_PER_DAY)
}

/// Counts a code about to be sent against each daily cap, the phone's first, so a refused phone
/// spends nothing of its org's or the account's. The org's and the account's charges, returned,
/// are given back if the send is refused, so only codes Twilio accepts use up those shared caps.
async fn charge_send(
    store: &Store,
    tenant: &TenantId,
    account: &str,
    phone: &ExternalId,
) -> Result<Vec<String>, ApiError> {
    if day_count(store, &format!("phone-codes:{}", phone.as_str()), 1).await? > PHONE_CODES_PER_DAY
    {
        tracing::warn!(cap = "phone", "daily phone code cap reached");
        return Err(DAILY_LIMIT);
    }
    let shared = [
        (
            "org",
            format!("phone-codes-org:{}", tenant.as_str()),
            ORG_CODES_PER_DAY,
        ),
        (
            "account",
            format!("phone-codes-account:{account}"),
            ACCOUNT_CODES_PER_DAY,
        ),
    ];
    let mut charged = Vec::new();
    for (cap, key, max) in shared {
        let over = day_count(store, &key, 1).await? > max;
        charged.push(key);
        if over {
            refund(store, &charged).await;
            tracing::warn!(cap, "daily phone code cap reached");
            return Err(DAILY_LIMIT);
        }
    }
    Ok(charged)
}

/// Gives back today's charge of each of `keys`, for a code that was not sent.
async fn refund(store: &Store, keys: &[String]) {
    for key in keys {
        if let Err(e) = day_count(store, key, -1).await {
            tracing::warn!(error = %e, "a daily phone code charge was not given back");
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkBody {
    phone: String,
}

/// `POST /v1/channels/{kind}/link`: sends a 6-digit code to the phone (by SMS, for both kinds).
// ponytail: a WhatsApp-only number gets no SMS; an approved WhatsApp authentication template fixes it.
async fn link_start(
    State(api): State<Arc<ApiState>>,
    Extension(twilio): Extension<Arc<Twilio>>,
    s: Session,
    Path(kind): Path<String>,
    Input(body): Input<LinkBody>,
) -> Result<Response, ApiError> {
    let kind = phone_kind(&kind)?;
    if !twilio.config.link_codes {
        return Err(LINKING_PAUSED);
    }
    let phone = phone(body.phone.trim()).ok_or(BAD_PHONE)?;
    if locked(&api.store, &phone).await? {
        return Err(PHONE_LOCKED);
    }
    limit(
        &api,
        &format!("phone-link:{}:{}", s.tenant, s.member),
        SENDS_PER_MINUTE,
    )
    .await?;
    limit(
        &api,
        &format!("phone-link-to:{}", phone.as_str()),
        SENDS_PER_MINUTE,
    )
    .await?;
    let mut tx = api.store.begin(&s.tenant).await?;
    if identity::live_of_kind(&mut tx, &s.tenant, kind)
        .await?
        .is_none()
    {
        return Err(NOT_INSTALLED);
    }
    sqlx::query(
        "delete from channel_links where tenant_id = current_setting('mandate.tenant', true) \
         and member = $1 and expires_at <= now()",
    )
    .bind(s.member.as_str())
    .execute(&mut *tx)
    .await?;
    let live: i64 = sqlx::query_scalar(
        "select count(*) from channel_links where tenant_id = current_setting('mandate.tenant', true) \
         and member = $1 and external_id is not null",
    )
    .bind(s.member.as_str())
    .fetch_one(&mut *tx)
    .await?;
    if live >= LIVE_CODES {
        return Err(ApiError::rate_limited(CODE_TTL.whole_seconds()));
    }
    let id = Uuid::new_v4();
    let code = new_code()?;
    sqlx::query(
        "insert into channel_links (tenant_id, id, member, kind, external_id, secret_hash, expires_at) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(s.member.as_str())
    .bind(kind.as_str())
    .bind(phone.as_str())
    .bind(code_hash(id, &phone, &code).as_slice())
    .bind(OffsetDateTime::now_utc() + CODE_TTL)
    .execute(&mut *tx)
    .await?;
    let charged = charge_send(&api.store, &s.tenant, &twilio.config.account_sid, &phone).await?;
    let text = format!("Your Mandate code is {code}. It expires in 10 minutes.");
    let sent = twilio
        .send_text(ChannelKind::Sms, &phone, &text)
        .instrument(tracing::info_span!("channel.link_code"))
        .await;
    if let Err(e) = sent {
        // Rolled back: no code is pending that never arrived, and none is counted.
        tracing::warn!(error = %e, "link code not sent");
        refund(&api.store, &charged).await;
        return Err(UNAVAILABLE);
    }
    tx.commit().await?;
    Ok((StatusCode::ACCEPTED, Json(json!({ "pending": id }))).into_response())
}

/// Deletes a pending link: a code is single use.
async fn spend(tx: &mut store::Tx, pending: Uuid) -> Result<(), StoreError> {
    sqlx::query(
        "delete from channel_links where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(pending)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VerifyBody {
    pending: Uuid,
    code: String,
}

/// `POST /v1/channels/{kind}/link/verify`: the code proves the phone, then it is linked. Five
/// wrong tries spend the code; "taken" is said only once the code is proven.
async fn link_verify(
    State(api): State<Arc<ApiState>>,
    s: Session,
    Path(kind): Path<String>,
    Input(body): Input<VerifyBody>,
) -> Result<StatusCode, ApiError> {
    let kind = phone_kind(&kind)?;
    limit(
        &api,
        &format!("phone-verify:{}:{}", s.tenant, s.member),
        VERIFIES_PER_MINUTE,
    )
    .await?;
    let mut tx = api.store.begin(&s.tenant).await?;
    let row: Option<(String, Vec<u8>, i32)> = sqlx::query_as(
        "select external_id, secret_hash, attempts from channel_links \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and member = $2 \
           and kind = $3 and external_id is not null and expires_at > now() for update",
    )
    .bind(body.pending)
    .bind(s.member.as_str())
    .bind(kind.as_str())
    .fetch_optional(&mut *tx)
    .await?;
    let Some((external, stored, attempts)) = row else {
        return Err(WRONG_CODE);
    };
    let phone = ExternalId::parse(&external).map_err(|_| WRONG_CODE)?;
    if locked(&api.store, &phone).await? {
        spend(&mut tx, body.pending).await?;
        tx.commit().await?;
        return Err(PHONE_LOCKED);
    }
    let code = body.code.trim();
    let right = code.len() == 6
        && bool::from(code_hash(body.pending, &phone, code).ct_eq(stored.as_slice()));
    if !right {
        day_count(&api.store, &fails_key(&phone), 1).await?;
        if attempts + 1 >= CODE_TRIES {
            spend(&mut tx, body.pending).await?;
        } else {
            sqlx::query(
                "update channel_links set attempts = attempts + 1 \
                 where tenant_id = current_setting('mandate.tenant', true) and id = $1",
            )
            .bind(body.pending)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        return Err(WRONG_CODE);
    }
    spend(&mut tx, body.pending).await?;
    let user = ExternalUser { kind, id: phone };
    let linked = match identity::link(&mut tx, &s.member, &user, "code").await {
        Ok(l) => l,
        Err(StoreError::Db(sqlx::Error::Database(e))) if e.is_unique_violation() => false,
        Err(e) => return Err(e.into()),
    };
    if !linked {
        // The code is spent either way.
        drop(tx);
        let mut tx = api.store.begin(&s.tenant).await?;
        spend(&mut tx, body.pending).await?;
        tx.commit().await?;
        return Err(TAKEN);
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::channels::{Button, CardDetail};

    // Built from parts so secret scanners do not take the fake SID for a real one.
    const SID: &str = concat!("AC", "0123456789abcdef", "0123456789abcdef");

    fn config(template: Option<&str>) -> TwilioConfig {
        TwilioConfig {
            account_sid: SID.into(),
            number: ExternalId::parse("+15550001111").unwrap(),
            resign_key: Secret::new("resign-key".into()),
            eve_webhook_url: "http://eve.internal:3000/eve/v1/whatsapp/messages".into(),
            approval_template: template.map(str::to_owned),
            link_codes: true,
        }
    }

    fn adapter(kind: ChannelKind) -> TwilioAdapter {
        TwilioAdapter {
            kind,
            auth_token: Secret::new("auth-token".into()),
            config: Arc::new(config(None)),
            media_base: Some("http://core.internal:8080/private/v1/channels/twilio/api/".into()),
        }
    }

    fn params(pairs: &[(&str, &str)]) -> Params {
        pairs
            .iter()
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect()
    }

    fn body(pairs: &[(&str, &str)]) -> Vec<u8> {
        serde_urlencoded::to_string(params(pairs))
            .unwrap()
            .into_bytes()
    }

    fn signed(key: &str, url: &str, b: &[u8]) -> HeaderMap {
        let sig = signature(key, url, &form(b).unwrap()).unwrap();
        let mut h = HeaderMap::new();
        h.insert(SIGNATURE_HEADER, sig.parse().unwrap());
        h
    }

    const URL: &str = "https://api.example/v1/channels/twilio/messages";

    fn now() -> OffsetDateTime {
        OffsetDateTime::now_utc()
    }

    #[test]
    fn the_signature_is_twilios_documented_one() {
        // Twilio's own example (its "Webhooks security" page): token, URL, params and signature.
        let p = params(&[
            ("CallSid", "CA1234567890ABCDE"),
            ("Caller", "+12349013030"),
            ("Digits", "1234"),
            ("From", "+12349013030"),
            ("To", "+18005551212"),
        ]);
        let url = "https://mycompany.com/myapp.php?foo=1&bar=2";
        assert_eq!(
            signature("12345", url, &p).unwrap(),
            "0/KCTR6DLpKmkAf8muzZqo1nDgQ="
        );
    }

    #[test]
    fn the_resignature_matches_eves_algorithm() {
        // eve 1.5's `signTwilioRequest` over the same input (computed with it, pinned here and in
        // agents/test/whatsapp.test.ts): repeated names and values sort and identical pairs count once.
        let p = params(&[
            ("To", "whatsapp:+15550001111"),
            ("From", "whatsapp:+15552223333"),
            ("Body", "hi & bye"),
            ("MediaUrl0", "x"),
            ("A", "2"),
            ("A", "1"),
            ("A", "1"),
        ]);
        let url = "http://eve.internal:3000/eve/v1/whatsapp/messages";
        assert_eq!(
            signature("resign-key", url, &p).unwrap(),
            "d7ABywTXJEQKuVn6XFaoZGe2K3Q="
        );
    }

    #[test]
    fn a_bad_or_missing_signature_does_not_verify() {
        let a = adapter(ChannelKind::Sms);
        let b = body(&[
            ("From", "+15552223333"),
            ("To", "+15550001111"),
            ("Body", "hi"),
        ]);
        assert!(
            a.verify(&signed("auth-token", URL, &b), URL, &b, now())
                .is_ok()
        );
        for (key, url, sent) in [
            ("other", URL, b.clone()),
            (
                "auth-token",
                "https://evil.example/v1/channels/twilio/messages",
                b.clone(),
            ),
            (
                "auth-token",
                URL,
                body(&[("From", "+15552223333"), ("Body", "changed")]),
            ),
        ] {
            let h = signed(key, url, &b);
            assert!(matches!(
                a.verify(&h, URL, &sent, now()),
                Err(ChannelError::BadSignature)
            ));
        }
        assert!(a.verify(&HeaderMap::new(), URL, &b, now()).is_err());
        let mut h = HeaderMap::new();
        h.insert(SIGNATURE_HEADER, "not base64!".parse().unwrap());
        assert!(a.verify(&h, URL, &b, now()).is_err());
    }

    #[test]
    fn messages_parse_into_eves_continuation_token() {
        let wa = adapter(ChannelKind::Whatsapp);
        let b = body(&[
            ("From", "whatsapp:+15552223333"),
            ("To", "whatsapp:+15550001111"),
            ("Body", "hi"),
            ("MessageSid", "SM0123456789abcdef0123456789abcdef"),
        ]);
        let Inbound::Message {
            install,
            sender: Sender::User(u),
            space,
            thread,
            event_id,
            opens,
        } = wa.parse(&HeaderMap::new(), &b).unwrap()
        else {
            panic!("not a message");
        };
        assert_eq!(install, InstallKey::Shared);
        assert_eq!(u.kind, ChannelKind::Whatsapp);
        assert_eq!(u.id.as_str(), "+15552223333");
        assert_eq!(space.0.as_str(), "+15552223333");
        assert_eq!(space.1, SpaceKind::Direct);
        assert_eq!(
            thread.as_str(),
            "whatsapp:whatsapp:+15552223333:whatsapp:+15550001111"
        );
        assert_eq!(
            event_id.as_deref(),
            Some("SM0123456789abcdef0123456789abcdef")
        );
        assert!(opens);
        let sms = adapter(ChannelKind::Sms);
        let b = body(&[
            ("From", "+15552223333"),
            ("To", "+15550001111"),
            ("Body", "hi"),
            ("MessageSid", "SM0123456789abcdef0123456789abcdef"),
        ]);
        let Inbound::Message { thread, .. } = sms.parse(&HeaderMap::new(), &b).unwrap() else {
            panic!("not a message");
        };
        assert_eq!(thread.as_str(), "sms:+15552223333:+15550001111");
    }

    #[test]
    fn other_numbers_receipts_and_foreign_buttons_are_not_messages() {
        let wa = adapter(ChannelKind::Whatsapp);
        let parse = |pairs: &[(&str, &str)]| wa.parse(&HeaderMap::new(), &body(pairs));
        let from = ("From", "whatsapp:+15552223333");
        let sid = ("MessageSid", "SM0123456789abcdef0123456789abcdef");
        for ignored in [
            vec![from, ("To", "whatsapp:+15559999999"), ("Body", "hi"), sid],
            vec![
                from,
                ("To", "whatsapp:+15550001111"),
                ("MessageStatus", "delivered"),
                sid,
            ],
            vec![
                from,
                ("To", "whatsapp:+15550001111"),
                ("ButtonPayload", "eve_input:1"),
                sid,
            ],
        ] {
            assert!(matches!(parse(&ignored), Ok(Inbound::Ignore)));
        }
        // An SMS sender on the WhatsApp adapter, or a number that is not E.164, is malformed.
        for bad in [
            vec![
                ("From", "+15552223333"),
                ("To", "whatsapp:+15550001111"),
                ("Body", "hi"),
                sid,
            ],
            vec![
                ("From", "whatsapp:15552223333"),
                ("To", "whatsapp:+15550001111"),
                ("Body", "x"),
                sid,
            ],
            vec![from, ("To", "whatsapp:+15550001111"), ("Body", "no sid")],
        ] {
            assert!(parse(&bad).is_err());
        }
    }

    #[test]
    fn only_a_button_payload_is_a_core_action_never_typed_text() {
        let wa = adapter(ChannelKind::Whatsapp);
        let tap = body(&[
            ("From", "whatsapp:+15552223333"),
            ("To", "whatsapp:+15550001111"),
            ("Body", "Approve"),
            ("ButtonPayload", "d1.abc.def"),
            ("MessageSid", "SM0123456789abcdef0123456789abcdef"),
        ]);
        let Ok(Inbound::CoreAction { sender, token, .. }) = wa.parse(&HeaderMap::new(), &tap)
        else {
            panic!("not a core action");
        };
        assert_eq!(sender.id.as_str(), "+15552223333");
        assert_eq!(token, "d1.abc.def");
        for typed in ["yes", "approve", "1", "d1.abc.def"] {
            let b = body(&[
                ("From", "whatsapp:+15552223333"),
                ("To", "whatsapp:+15550001111"),
                ("Body", typed),
                ("MessageSid", "SM0123456789abcdef0123456789abcdef"),
            ]);
            assert!(matches!(
                wa.parse(&HeaderMap::new(), &b),
                Ok(Inbound::Message { .. })
            ));
        }
    }

    #[test]
    fn media_urls_point_at_the_proxy_and_no_other_url_reaches_eve() {
        let a = adapter(ChannelKind::Whatsapp);
        let media = format!(
            "https://api.twilio.com/2010-04-01/Accounts/{SID}/Messages/MM0123456789abcdef0123456789abcdef/Media/ME0123456789abcdef0123456789abcdef"
        );
        let foreign = media.replace(SID, "AC99999999999999999999999999999999");
        let b = body(&[
            ("From", "whatsapp:+15552223333"),
            ("NumMedia", "3"),
            ("MediaUrl0", &media),
            ("MediaUrl1", &foreign),
            ("MediaUrl2", "https://evil.example/x.png"),
            ("ReferralMediaUrl", "https://evil.example/ad.png"),
            ("Body", "see https://example.com"),
        ]);
        let out = String::from_utf8(a.rewrite_inbound(&b).unwrap()).unwrap();
        let p = form(out.as_bytes()).unwrap();
        assert_eq!(
            param(&p, "MediaUrl0").unwrap(),
            format!(
                "http://core.internal:8080/private/v1/channels/twilio/api/2010-04-01/Accounts/{SID}/Messages/MM0123456789abcdef0123456789abcdef/Media/ME0123456789abcdef0123456789abcdef"
            )
        );
        assert!(param(&p, "MediaUrl1").is_none());
        assert!(param(&p, "MediaUrl2").is_none());
        assert!(param(&p, "ReferralMediaUrl").is_none());
        assert_eq!(param(&p, "Body"), Some("see https://example.com"));
        assert!(!out.contains("api.twilio.com") && !out.contains("evil.example"));
        // Without the core's private origin, no media URL survives at all.
        let bare = TwilioAdapter {
            media_base: None,
            ..adapter(ChannelKind::Whatsapp)
        };
        let out = String::from_utf8(bare.rewrite_inbound(&b).unwrap()).unwrap();
        assert!(!out.contains("MediaUrl0"));
    }

    #[test]
    fn the_forward_carries_a_resignature_over_eves_url_and_the_rewritten_body() {
        let a = adapter(ChannelKind::Whatsapp);
        let b = body(&[("From", "whatsapp:+15552223333"), ("Body", "hi")]);
        let h = a.forward_headers(&b).unwrap();
        let expected = signature(
            "resign-key",
            "http://eve.internal:3000/eve/v1/whatsapp/messages",
            &form(&b).unwrap(),
        )
        .unwrap();
        assert_eq!(h[SIGNATURE_HEADER], expected.as_str());
        assert_ne!(
            expected,
            signature(
                "auth-token",
                "http://eve.internal:3000/eve/v1/whatsapp/messages",
                &form(&b).unwrap()
            )
            .unwrap()
        );
        assert_eq!(a.eve_route(), "/eve/v1/whatsapp/messages");
        assert_eq!(
            adapter(ChannelKind::Sms).eve_route(),
            "/eve/v1/sms/messages"
        );
    }

    #[test]
    fn phones_and_sids_are_checked() {
        for ok in ["+15551234567", "+447700900123", "+9112345"] {
            assert!(phone(ok).is_some(), "{ok}");
        }
        for bad in [
            "15551234567",
            "+0555123456",
            "+1555",
            "+1 555 123 4567",
            "+1234567890123456",
            "",
        ] {
            assert!(phone(bad).is_none(), "{bad}");
        }
        assert!(sid(SID, &["AC"]));
        assert!(!sid("AC0123", &["AC"]));
        assert!(!sid("SM0123456789abcdef0123456789abcdef", &["AC"]));
        assert!(media_path(
            &config(None),
            &format!(
                "2010-04-01/Accounts/{SID}/Messages/MM0123456789abcdef0123456789abcdef/Media/ME0123456789abcdef0123456789abcdef"
            )
        ));
        for bad in [
            format!("2010-04-01/Accounts/{SID}/Messages.json"),
            format!("2010-04-01/Accounts/{SID}/Calls/CA0123456789abcdef0123456789abcdef/Media/ME0123456789abcdef0123456789abcdef"),
            format!("2010-04-01/Accounts/{SID}/Messages/MM0123456789abcdef0123456789abcdef/Media/../x"),
            "2010-04-01/Accounts/AC99999999999999999999999999999999/Messages/MM0123456789abcdef0123456789abcdef/Media/ME0123456789abcdef0123456789abcdef".to_owned(),
        ] {
            assert!(!media_path(&config(None), &bad), "{bad}");
        }
    }

    #[test]
    fn media_redirects_go_only_to_twilios_media_hosts() {
        for ok in [
            "https://media.twiliocdn.com/AC1/abc",
            "https://mms.twiliocdn.com/AC1/abc?sig=1",
            "https://s3-external-1.amazonaws.com/media.twiliocdn.com/AC1/abc",
        ] {
            assert!(media_host(&Url::parse(ok).unwrap()), "{ok}");
        }
        for bad in [
            "http://media.twiliocdn.com/AC1/abc",
            "https://media.twiliocdn.com:8443/x",
            "https://s3-external-1.amazonaws.com/evil-bucket/x",
            "https://evil.example/media.twiliocdn.com/x",
            "https://169.254.169.254/latest/meta-data",
        ] {
            assert!(!media_host(&Url::parse(bad).unwrap()), "{bad}");
        }
    }

    #[tokio::test]
    async fn the_link_prompt_is_an_escaped_twiml_reply() {
        let r = twiml(Some("link: https://app.example/settings?a=1&b=<2>"));
        assert_eq!(r.headers()[header::CONTENT_TYPE], "text/xml; charset=utf-8");
        let body = axum::body::to_bytes(r.into_body(), 4096).await.unwrap();
        assert_eq!(
            String::from_utf8(body.to_vec()).unwrap(),
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response><Message>link: \
             https://app.example/settings?a=1&amp;b=&lt;2&gt;</Message></Response>"
        );
    }

    fn card(detail: Option<CardDetail>, buttons: bool) -> Card {
        Card {
            approval: Uuid::nil(),
            state: CardState::Pending,
            requester: "Ana\n\n  Lopez".into(),
            agent: "Ops".into(),
            detail,
            expires_at: OffsetDateTime::UNIX_EPOCH,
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

    #[test]
    fn cards_lead_with_a_neutral_line_and_flatten_names() {
        let detail = Some(CardDetail {
            tool: "web.read_page".into(),
            args_summary: "{\"url\":\"x\"}".into(),
            masked: false,
        });
        let t = card_text(&card(detail.clone(), false));
        let first = t.lines().next().unwrap();
        assert_eq!(first, "Ana Lopez asked Ops for an OK.");
        assert!(t.contains("web.read_page"));
        assert!(t.contains("https://app.example/approvals/1"));
        assert!(!detail_line(&card(detail, true)).contains("Open in Mandate"));
        // A masked summary (a WhatsApp template's only line) says where to see the rest.
        let masked = Some(CardDetail {
            tool: "web.send".into(),
            args_summary: "{\"to\":\"{EMAIL}\"}".into(),
            masked: true,
        });
        let line = detail_line(&card(masked, true));
        assert!(line.starts_with("web.send: {\"to\":\"{EMAIL}\"}"), "{line}");
        assert!(
            line.ends_with("Open in Mandate to see this request."),
            "{line}"
        );
        let shared = card_text(&card(None, false));
        assert!(shared.contains("Open in Mandate to see this request."));
        assert_eq!(plain(&"x".repeat(10), 4), "xxxx…");
    }

    #[test]
    fn eves_whatsapp_text_is_its_only_visible_text() {
        let a = adapter(ChannelKind::Whatsapp);
        assert_eq!(
            a.visible_text("messages", &json!({ "Body": "hello" }))
                .unwrap(),
            "hello"
        );
        assert!(a.visible_text("calls", &json!({})).is_err());
        assert!(a.outbound("Calls.json").is_none());
    }

    #[test]
    fn the_environment_turns_twilio_on_only_with_all_it_needs() {
        let key = "k".repeat(43);
        let full = |k: &str| -> Option<String> {
            match k {
                "MANDATE_TWILIO_ACCOUNT_SID" => Some(SID.into()),
                "MANDATE_TWILIO_AUTH_TOKEN" => Some("token".into()),
                "MANDATE_TWILIO_RESIGN_KEY" => Some(key.clone()),
                "MANDATE_WHATSAPP_FROM" => Some("whatsapp:+15550001111".into()),
                "MANDATE_EVE_TWILIO_WEBHOOK_URL" => {
                    Some("http://eve.internal:3000/eve/v1/whatsapp/messages".into())
                }
                _ => None,
            }
        };
        let t = Twilio::from_env(full).unwrap().unwrap();
        assert_eq!(
            t.config.sender(ChannelKind::Whatsapp),
            "whatsapp:+15550001111"
        );
        assert_eq!(t.config.sender(ChannelKind::Sms), "+15550001111");
        assert!(Twilio::from_env(|_| None).unwrap().is_none());
        for (name, value) in [
            ("MANDATE_TWILIO_AUTH_TOKEN", None),
            ("MANDATE_TWILIO_RESIGN_KEY", Some("short")),
            ("MANDATE_WHATSAPP_FROM", Some("+15550001111")),
            ("MANDATE_TWILIO_APPROVAL_TEMPLATE", Some("nope")),
            ("MANDATE_TWILIO_ACCOUNT_SID", Some("AC1")),
        ] {
            let err = Twilio::from_env(|k| match k == name {
                true => value.map(str::to_owned),
                false => full(k),
            });
            let Err(e) = err else {
                panic!("{name} accepted");
            };
            assert!(e.to_string().starts_with(name), "{e}");
        }
    }
}
