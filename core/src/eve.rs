//! The core's client for eve's private session API. eve is untrusted: every answer is parsed
//! into checked types, and nothing it says decides access.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fmt;
use std::time::Duration;
use url::Url;

// Well below the web API's 30 s timeout, so a slow eve fails a request instead of the API cutting it.
const CALL_TIMEOUT: Duration = Duration::from_secs(10);
// eve sends heartbeats while a stream is quiet, so a silent read this long means it is gone.
const READ_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
// eve's answers to calls are small receipts; eve is untrusted, so a bigger body is refused unread.
const MAX_ANSWER_BYTES: usize = 64 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum EveError {
    #[error("eve request failed: {0}")]
    Request(#[source] reqwest::Error),
    #[error("eve answered {0}")]
    Status(u16),
    /// The session is over for good: 404 or 410, or 409 `session_not_active` / `session_stranded`
    /// (eve docs/channels/eve.mdx). A busy turn's 409 is a plain `Status`.
    #[error("the eve session has ended")]
    Gone,
    #[error("eve sent a malformed answer")]
    Malformed,
}

/// Opaque eve session id; never shown to the browser.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EveSessionId(String);

/// An id eve chose (session or interaction): 1 to 128 of ascii letters, digits, `_`, `-`.
fn eve_id(s: &str) -> Result<(), EveError> {
    let ok = !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then_some(()).ok_or(EveError::Malformed)
}

impl EveSessionId {
    pub fn parse(s: &str) -> Result<Self, EveError> {
        eve_id(s)?;
        Ok(Self(s.to_owned()))
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for EveSessionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Where `POST /mandate/v1/sessions` starts a session (docs/channels.md 6.4). No `Debug`: it
/// holds provider ids.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum StartTarget {
    Web,
    Slack {
        #[serde(rename = "teamId")]
        team_id: String,
        #[serde(rename = "channelId")]
        channel_id: String,
        #[serde(rename = "threadTs", skip_serializing_if = "Option::is_none")]
        thread_ts: Option<String>,
    },
    Whatsapp {
        #[serde(rename = "phoneNumber")]
        phone_number: String,
    },
    Sms {
        #[serde(rename = "phoneNumber")]
        phone_number: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

/// One entry of the history a started session carries, from the core's own guarded record.
#[derive(Clone, Serialize)]
pub struct HistoryEntry {
    pub role: Role,
    pub text: String,
}

/// One event of a stored stream line.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Fact {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub data: Value,
    /// The turn, run or call it belongs to (`turnId` on every event of a turn).
    #[serde(default)]
    pub scope: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Record {
    /// A stored line at `index`; a progress record is a line with no facts.
    Line { index: u64, facts: Vec<Fact> },
    /// The session ended and its stream is closed: do not reconnect.
    Ended,
}

/// A failed answer: `Gone` when eve says the session is over, else its status.
async fn failure(res: reqwest::Response) -> EveError {
    let status = res.status().as_u16();
    let gone = match status {
        // Not 404: eve's client retries it (a proxy or deploy blip), so it must not end anything.
        410 => true,
        // A busy or waiting turn's 409 names another code, or none.
        409 => {
            let body = capped_json(res).await.ok();
            let code = body.as_ref().and_then(|v| v["code"].as_str());
            matches!(code, Some("session_not_active" | "session_stranded"))
        }
        _ => false,
    };
    if gone {
        EveError::Gone
    } else {
        EveError::Status(status)
    }
}

/// An answer's JSON body, read chunk by chunk and refused past MAX_ANSWER_BYTES.
async fn capped_json(mut res: reqwest::Response) -> Result<Value, EveError> {
    if res
        .content_length()
        .is_some_and(|n| n > MAX_ANSWER_BYTES as u64)
    {
        return Err(EveError::Malformed);
    }
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(EveError::Request)? {
        if buf.len() + chunk.len() > MAX_ANSWER_BYTES {
            return Err(EveError::Malformed);
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).map_err(|_| EveError::Malformed)
}

/// The current span's `traceparent`, so eve's spans join this request's trace.
fn trace_headers() -> reqwest::header::HeaderMap {
    let mut h = reqwest::header::HeaderMap::new();
    crate::telemetry::inject(&mut h);
    h
}

#[derive(Clone)]
pub struct EveClient {
    http: reqwest::Client,
    base: Url,
}

impl EveClient {
    /// Fails if the HTTP client cannot be built (no TLS backend): startup stops rather than run a
    /// client without these timeouts and redirect rules.
    pub fn new(base: Url) -> Result<Self, EveError> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .read_timeout(READ_TIMEOUT)
            // eve is private: a redirect is never expected and never followed.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(EveError::Request)?;
        Ok(Self { http, base })
    }

    fn url(&self, path: &str) -> Result<Url, EveError> {
        self.base.join(path).map_err(|_| EveError::Malformed)
    }

    async fn post(&self, assertion: &str, path: &str, body: Value) -> Result<Value, EveError> {
        let res = self
            .http
            .post(self.url(path)?)
            .headers(trace_headers())
            .bearer_auth(assertion)
            .timeout(CALL_TIMEOUT)
            .json(&body)
            .send()
            .await
            .map_err(EveError::Request)?;
        if !res.status().is_success() {
            return Err(failure(res).await);
        }
        capped_json(res).await
    }

    // eve 1.5.0, docs/channels/eve.mdx "Start and continue a session": a create without a message
    // starts no turn and, with an operationId, is made once per caller; a follow-up's idempotencyKey
    // makes a repeat return the first receipt without running the input again.

    /// Creates a session with no turn yet, once per caller and `operation`.
    #[tracing::instrument(name = "eve.create", skip_all)]
    pub async fn create(&self, assertion: &str, operation: &str) -> Result<EveSessionId, EveError> {
        let body = json!({ "operationId": operation });
        let v = self.post(assertion, "/eve/v1/session", body).await?;
        EveSessionId::parse(v["sessionId"].as_str().ok_or(EveError::Malformed)?)
    }

    /// Sends a message; a repeat with the same `key` runs it only once. `context` is the core's
    /// for this turn only (eve's `clientContext`): the memory recalled at its start (ORY-230),
    /// which eve hands the model as information.
    #[tracing::instrument(name = "eve.send", skip_all)]
    pub async fn send(
        &self,
        assertion: &str,
        session: &EveSessionId,
        message: &str,
        key: &str,
        context: Option<&Value>,
    ) -> Result<(), EveError> {
        let path = format!("/eve/v1/session/{session}");
        let mut body = json!({ "message": message, "idempotencyKey": key });
        if let Some(c) = context {
            body["clientContext"] = c.clone();
        }
        self.post(assertion, &path, body).await.map(drop)
    }

    /// Answers an approval eve is waiting on.
    #[tracing::instrument(name = "eve.answer", skip_all)]
    pub async fn answer(
        &self,
        assertion: &str,
        session: &EveSessionId,
        interaction: &str,
        approve: bool,
    ) -> Result<(), EveError> {
        eve_id(interaction)?;
        let option = if approve { "approve" } else { "deny" };
        let path = format!("/eve/v1/session/{session}");
        let body = json!({ "answers": [{ "interactionId": interaction, "optionId": option }] });
        self.post(assertion, &path, body).await.map(drop)
    }

    /// Starts a session on a channel (a handoff, later schedules) with a `forward` token naming
    /// its thread; a repeat with the same `key` starts it once. eve answers the session id when
    /// it has one.
    #[tracing::instrument(name = "eve.start", skip_all)]
    pub async fn start(
        &self,
        assertion: &str,
        target: &StartTarget,
        message: Option<&str>,
        history: &[HistoryEntry],
        key: &str,
    ) -> Result<Option<EveSessionId>, EveError> {
        let mut body = json!({ "target": target, "history": history, "idempotencyKey": key });
        if let Some(m) = message {
            body["message"] = json!(m);
        }
        let v = self.post(assertion, "/mandate/v1/sessions", body).await?;
        v["sessionId"].as_str().map(EveSessionId::parse).transpose()
    }

    #[tracing::instrument(name = "eve.cancel", skip_all)]
    pub async fn cancel(&self, assertion: &str, session: &EveSessionId) -> Result<(), EveError> {
        let path = format!("/eve/v1/session/{session}/cancel");
        self.post(assertion, &path, json!({})).await.map(drop)
    }

    /// Asks eve to raise and report a test error; eve answers 5xx once it has.
    #[tracing::instrument(name = "eve.debug_error", skip_all)]
    pub async fn debug_error(&self, assertion: &str) -> Result<(), EveError> {
        self.post(assertion, "/mandate/v1/debug/error", json!({}))
            .await
            .map(drop)
    }

    /// Reads stored lines from `start` until eve ends the lease (the caller reconnects from its
    /// cursor) or the session ends.
    #[tracing::instrument(name = "eve.stream", skip_all)]
    pub async fn stream(
        &self,
        assertion: &str,
        session: &EveSessionId,
        start: u64,
    ) -> Result<EveStream, EveError> {
        let mut url = self.url(&format!("/eve/v1/session/{session}/stream"))?;
        url.query_pairs_mut()
            .append_pair("startIndex", &start.to_string());
        let res = self
            .http
            .get(url)
            .headers(trace_headers())
            .bearer_auth(assertion)
            .send()
            .await
            .map_err(EveError::Request)?;
        if !res.status().is_success() {
            return Err(failure(res).await);
        }
        Ok(EveStream {
            res,
            buf: Vec::new(),
            next: start,
            done: false,
        })
    }
}

/// An NDJSON stream of stored lines; transport records (heartbeats, lease ends) are not lines.
pub struct EveStream {
    res: reqwest::Response,
    buf: Vec<u8>,
    next: u64,
    done: bool,
}

#[derive(Deserialize)]
struct RawLine {
    #[serde(rename = "$eve")]
    transport: Option<String>,
    facts: Option<Vec<Fact>>,
    progress: Option<Value>,
}

impl EveStream {
    /// The next record, or `None` when this read ends.
    pub async fn next(&mut self) -> Result<Option<Record>, EveError> {
        while !self.done {
            if let Some(pos) = self.buf.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = self.buf.drain(..=pos).collect();
                if let Some(r) = self.parse(&line[..line.len() - 1])? {
                    return Ok(Some(r));
                }
                continue;
            }
            match self.res.chunk().await.map_err(EveError::Request)? {
                Some(c) => {
                    self.buf.extend_from_slice(&c);
                    if self.buf.len() > MAX_LINE_BYTES {
                        return Err(EveError::Malformed);
                    }
                }
                None => self.done = true,
            }
        }
        Ok(None)
    }

    fn parse(&mut self, line: &[u8]) -> Result<Option<Record>, EveError> {
        if line.iter().all(u8::is_ascii_whitespace) {
            return Ok(None);
        }
        let raw: RawLine = serde_json::from_slice(line).map_err(|_| EveError::Malformed)?;
        match (raw.transport.as_deref(), raw.facts, raw.progress) {
            (Some("stream.ended"), ..) => {
                self.done = true;
                Ok(Some(Record::Ended))
            }
            (Some("stream.lease-ended"), ..) => {
                self.done = true;
                Ok(None)
            }
            // Heartbeats and transport records a later eve adds are not stored lines.
            (Some(_), ..) => Ok(None),
            (None, Some(facts), _) => Ok(Some(self.line(facts))),
            (None, None, Some(_)) => Ok(Some(self.line(vec![]))),
            (None, None, None) => Err(EveError::Malformed),
        }
    }

    fn line(&mut self, facts: Vec<Fact>) -> Record {
        let index = self.next;
        self.next += 1;
        Record::Line { index, facts }
    }
}
