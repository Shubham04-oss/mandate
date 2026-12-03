//! The core's own model calls (ORY-230), through Cloudflare AI Gateway's OpenAI-compatible
//! endpoint, as eve's are (agents/agent/lib/model.ts). Nothing here names a provider or a model:
//! the gateway, its token and the model id come from the environment. Prompts and answers are
//! customer content: never logged, never in a span, an event or the gateway's own logs.
use crate::ids::{AgentId, TenantId};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::time::Duration;
use url::Url;

// A learning pass runs in a subscriber, not a person's request: a slow model only delays it.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
// Answers past this are refused unread; a pass proposes at most a few short records.
const MAX_ANSWER_BYTES: usize = 64 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    /// A transport failure or timeout; worth another try.
    #[error("model request failed")]
    Request,
    #[error("the model gateway answered {0}")]
    Status(u16),
    /// Not a chat completion with one text answer.
    #[error("the model gateway sent a malformed answer")]
    Malformed,
}

impl ModelError {
    /// Whether a later try can go better: a transport error, 408, 429 or a 5xx.
    pub fn retryable(&self) -> bool {
        match self {
            ModelError::Request => true,
            ModelError::Status(s) => *s == 408 || *s == 429 || *s >= 500,
            ModelError::Malformed => false,
        }
    }
}

/// Whose call this is, for the gateway's logs: ids only.
#[derive(Debug, Clone)]
pub struct CallIds<'a> {
    pub tenant: &'a TenantId,
    pub agent: &'a AgentId,
}

#[async_trait]
pub trait Model: Send + Sync {
    /// One completion: `system` is the core's own text, `user` holds untrusted data. The answer's
    /// text, unparsed.
    async fn complete(
        &self,
        ids: &CallIds<'_>,
        system: &str,
        user: &str,
    ) -> Result<String, ModelError>;
}

/// The gateway: `MANDATE_AI_GATEWAY_URL` (its `/compat` base), `MANDATE_AI_GATEWAY_KEY` and a
/// model id (`MANDATE_MODEL_FAST`, else `MANDATE_MODEL_DEFAULT`).
pub struct Gateway {
    http: reqwest::Client,
    url: Url,
    key: String,
    model: String,
}

impl Gateway {
    /// Fails if the HTTP client cannot be built or the base is not a URL.
    pub fn new(base: &str, key: String, model: String) -> Result<Self, ModelError> {
        // A trailing slash so `join` appends instead of replacing the base's last segment.
        let base = format!("{}/", base.trim_end_matches('/'));
        let url = Url::parse(&base)
            .and_then(|b| b.join("chat/completions"))
            .map_err(|_| ModelError::Malformed)?;
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(CALL_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| ModelError::Request)?;
        Ok(Self {
            http,
            url,
            key,
            model,
        })
    }
}

/// The `cf-aig-metadata` value: ids only, so no text reaches the gateway's logs.
fn metadata(ids: &CallIds<'_>) -> String {
    json!({ "tenant": ids.tenant.as_str(), "agent": ids.agent.as_str(), "job": "memory_learn" })
        .to_string()
}

/// The body, read chunk by chunk and refused once past `max`, so an oversized answer is never
/// buffered whole.
async fn capped(mut res: reqwest::Response, max: usize) -> Result<Vec<u8>, ModelError> {
    if res.content_length().is_some_and(|n| n > max as u64) {
        return Err(ModelError::Malformed);
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| ModelError::Request)? {
        if body.len() + chunk.len() > max {
            return Err(ModelError::Malformed);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// The one text answer of a chat completion.
fn answer(v: &Value) -> Result<String, ModelError> {
    let choices = v["choices"].as_array().ok_or(ModelError::Malformed)?;
    let [only] = choices.as_slice() else {
        return Err(ModelError::Malformed);
    };
    only["message"]["content"]
        .as_str()
        .map(str::to_owned)
        .ok_or(ModelError::Malformed)
}

#[async_trait]
impl Model for Gateway {
    #[tracing::instrument(name = "model.complete", skip_all)]
    async fn complete(
        &self,
        ids: &CallIds<'_>,
        system: &str,
        user: &str,
    ) -> Result<String, ModelError> {
        let body = json!({
            "model": self.model,
            "messages": [
                { "role": "system", "content": system },
                { "role": "user", "content": user },
            ],
            "temperature": 0,
        });
        let res = self
            .http
            .post(self.url.clone())
            .header("cf-aig-authorization", format!("Bearer {}", self.key))
            .header("cf-aig-metadata", metadata(ids))
            // The gateway logs metadata only, never prompts or answers (as eve's calls).
            .header("cf-aig-collect-log-payload", "false")
            .header("cf-aig-skip-cache", "true")
            .json(&body)
            .send()
            .await
            // reqwest's error can name the URL; the kind is enough.
            .map_err(|_| ModelError::Request)?;
        let status = res.status();
        if !status.is_success() {
            return Err(ModelError::Status(status.as_u16()));
        }
        let bytes = capped(res, MAX_ANSWER_BYTES).await?;
        let v: Value = serde_json::from_slice(&bytes).map_err(|_| ModelError::Malformed)?;
        answer(&v)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Json;
    use axum::http::HeaderMap;
    use axum::routing::post;
    use std::sync::{Arc, Mutex};

    type Seen = Arc<Mutex<Vec<(HeaderMap, Value)>>>;

    async fn serve(answer: Value) -> (String, Seen) {
        let seen: Seen = Arc::default();
        let s = seen.clone();
        let app = axum::Router::new().route(
            "/v1/acct/gw/compat/chat/completions",
            post(move |h: HeaderMap, Json(b): Json<Value>| {
                let answer = answer.clone();
                s.lock().unwrap().push((h, b));
                async move { Json(answer) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        (format!("http://{addr}/v1/acct/gw/compat"), seen)
    }

    #[tokio::test]
    async fn calls_the_gateway_with_ids_only_metadata_and_no_payload_logging() {
        let reply = json!({ "choices": [{ "message": { "role": "assistant", "content": "{}" } }] });
        let (base, seen) = serve(reply).await;
        let gw = Gateway::new(&base, "tok".into(), "dynamic/fast".into()).unwrap();
        let tenant = TenantId::parse("acme").unwrap();
        let agent = AgentId::parse("ann-bot").unwrap();
        let ids = CallIds {
            tenant: &tenant,
            agent: &agent,
        };
        assert_eq!(gw.complete(&ids, "sys", "data").await.unwrap(), "{}");
        let seen = seen.lock().unwrap();
        let (h, body) = &seen[0];
        assert_eq!(h["cf-aig-authorization"], "Bearer tok");
        assert_eq!(h["cf-aig-collect-log-payload"], "false");
        assert!(
            h.get("authorization").is_none(),
            "the gateway holds the provider keys"
        );
        let meta: Value = serde_json::from_str(h["cf-aig-metadata"].to_str().unwrap()).unwrap();
        assert_eq!(
            meta,
            json!({ "tenant": "acme", "agent": "ann-bot", "job": "memory_learn" })
        );
        assert_eq!(body["model"], "dynamic/fast");
        assert_eq!(body["messages"][0]["content"], "sys");
        assert_eq!(body["messages"][1]["content"], "data");
    }

    #[tokio::test]
    async fn an_answer_past_the_cap_is_refused() {
        let big = "x".repeat(MAX_ANSWER_BYTES);
        let reply = json!({ "choices": [{ "message": { "content": big } }] });
        let (base, _) = serve(reply).await;
        let gw = Gateway::new(&base, "tok".into(), "m".into()).unwrap();
        let tenant = TenantId::parse("acme").unwrap();
        let agent = AgentId::parse("ann-bot").unwrap();
        let ids = CallIds {
            tenant: &tenant,
            agent: &agent,
        };
        assert!(matches!(
            gw.complete(&ids, "s", "u").await,
            Err(ModelError::Malformed)
        ));
    }

    #[test]
    fn only_one_text_answer_is_an_answer() {
        let ok = json!({ "choices": [{ "message": { "content": "x" } }] });
        assert_eq!(answer(&ok).unwrap(), "x");
        for bad in [
            json!({}),
            json!({ "choices": [] }),
            json!({ "choices": [{ "message": { "content": null } }] }),
            json!({ "choices": [{ "message": { "content": "a" } }, { "message": { "content": "b" } }] }),
        ] {
            assert!(answer(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn only_transient_failures_are_retried() {
        assert!(ModelError::Request.retryable());
        assert!(ModelError::Status(429).retryable());
        assert!(ModelError::Status(503).retryable());
        assert!(!ModelError::Status(400).retryable());
        assert!(!ModelError::Status(401).retryable());
        assert!(!ModelError::Malformed.retryable());
    }
}
