//! Composio's REST API (v3.1), behind a trait so tests use a fake. The real client reaches
//! `backend.composio.dev` only, at public addresses only, follows no redirect, and its errors
//! carry status codes, never Composio's text (which can quote arguments).
use super::App;
use crate::channels::slack::is_internal;
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

const HOST: &str = "backend.composio.dev";
const BASE: &str = "https://backend.composio.dev/api/v3.1";
const TIMEOUT: Duration = Duration::from_secs(10);
/// Composio's page limit; an app with more actions is read in several pages.
const PAGE: &str = "1000";
/// Pages read for one app's actions before giving up (well above any toolkit's size).
const MAX_PAGES: usize = 10;

#[derive(Debug, thiserror::Error)]
pub enum ComposioError {
    #[error("composio unreachable")]
    Unreachable,
    #[error("composio answered {0}")]
    Status(u16),
    #[error("composio answered malformed json")]
    Malformed,
}

impl ComposioError {
    /// The HTTP status Composio answered, if it answered.
    pub fn status(&self) -> Option<u16> {
        match self {
            ComposioError::Status(s) => Some(*s),
            _ => None,
        }
    }
}

/// One app in Composio's catalogue.
#[derive(Debug, Clone, PartialEq)]
pub struct Toolkit {
    pub slug: String,
    pub name: String,
    pub logo: Option<String>,
    pub description: Option<String>,
    pub tools_count: u64,
    /// Composio-managed auth or no auth: connectable without an OAuth app of our own.
    pub connectable: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolkitPage {
    pub items: Vec<Toolkit>,
    pub next_cursor: Option<String>,
    pub total: u64,
}

/// One action as Composio lists it.
#[derive(Debug, Clone, PartialEq)]
pub struct RawAction {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub input_parameters: Value,
    pub version: String,
    pub tags: Vec<String>,
    pub deprecated: bool,
}

/// A hosted connect link and the account it will activate.
#[derive(Debug, Clone, PartialEq)]
pub struct Link {
    pub redirect_url: String,
    pub account: String,
}

/// What an executed action answered; `successful == false` is the app's own refusal.
#[derive(Debug, Clone, PartialEq)]
pub struct Executed {
    pub successful: bool,
    pub data: Value,
    pub error: Option<String>,
}

/// One trigger type an app offers (docs/tools.md 18.7).
#[derive(Debug, Clone, PartialEq)]
pub struct TriggerType {
    pub slug: String,
    pub name: String,
    pub description: String,
    /// JSON Schema of the config a trigger of this type takes.
    pub config: Value,
}

/// What a skill search found for one use case; text is Composio's, so it is screened before use.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SkillHit {
    pub difficulty: Option<String>,
    pub steps: Vec<String>,
    pub pitfalls: Vec<String>,
    /// Composio tool slugs (`GMAIL_SEND_EMAIL`), primary first.
    pub tools: Vec<String>,
}

#[async_trait]
pub trait ComposioApi: Send + Sync {
    async fn toolkits(
        &self,
        search: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<ToolkitPage, ComposioError>;
    /// `None` when Composio has no such app.
    async fn toolkit(&self, app: &App) -> Result<Option<Toolkit>, ComposioError>;
    async fn actions(&self, app: &App) -> Result<Vec<RawAction>, ComposioError>;
    /// The project's Composio-managed auth config for the app, created if there is none.
    async fn auth_config(&self, app: &App) -> Result<String, ComposioError>;
    async fn link(
        &self,
        auth_config: &str,
        user_id: &str,
        callback_url: &str,
    ) -> Result<Link, ComposioError>;
    /// True only when this account is this user's, for this app, active and not disabled.
    async fn active(&self, account: &str, user_id: &str, app: &App) -> Result<bool, ComposioError>;
    async fn delete_account(&self, account: &str) -> Result<(), ComposioError>;
    async fn execute(
        &self,
        slug: &str,
        version: &str,
        account: &str,
        user_id: &str,
        arguments: Value,
    ) -> Result<Executed, ComposioError>;
    async fn trigger_types(&self, app: &App) -> Result<Vec<TriggerType>, ComposioError>;
    /// Creates (or re-enables) a trigger instance on this account; Composio's `ti_…` id.
    async fn upsert_trigger(
        &self,
        slug: &str,
        account: &str,
        user_id: &str,
        config: &Value,
    ) -> Result<String, ComposioError>;
    async fn set_trigger_enabled(&self, trigger: &str, enabled: bool) -> Result<(), ComposioError>;
    async fn delete_trigger(&self, trigger: &str) -> Result<(), ComposioError>;
    /// The secret of the project's webhook subscription for `url`, creating it when the project
    /// has none; `None` when its one subscription points elsewhere (left untouched).
    async fn webhook_secret(&self, url: &str) -> Result<Option<String>, ComposioError>;
    /// Searches Composio's skills for one use case, within these apps only.
    async fn skills(
        &self,
        user_id: &str,
        apps: &[App],
        use_case: &str,
    ) -> Result<Option<SkillHit>, ComposioError>;
}

/// The events the webhook subscription asks for (docs/tools.md 18.8).
pub const WEBHOOK_EVENTS: [&str; 3] = [
    "composio.trigger.message",
    "composio.trigger.disabled",
    "composio.connected_account.expired",
];

/// Plan steps and pitfalls arrive as strings or small objects; either becomes one line.
fn lines(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|x| match x {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The first result of a skills search, if it found anything.
pub fn skill_hit(v: &Value) -> Option<SkillHit> {
    let r = v.get("results")?.as_array()?.first()?;
    if r.get("error")
        .and_then(Value::as_str)
        .is_some_and(|e| !e.is_empty())
    {
        return None;
    }
    let mut tools: Vec<String> = Vec::new();
    for t in lines(r.get("primary_tool_slugs"))
        .into_iter()
        .chain(lines(r.get("related_tool_slugs")))
    {
        if !tools.contains(&t) {
            tools.push(t);
        }
    }
    let hit = SkillHit {
        difficulty: r
            .get("difficulty")
            .and_then(Value::as_str)
            .map(str::to_owned),
        steps: lines(r.get("recommended_plan_steps")),
        pitfalls: lines(r.get("known_pitfalls")),
        tools,
    };
    (hit != SkillHit::default()).then_some(hit)
}

/// Resolves only Composio's API host, and only to public addresses (security rule 10).
struct PublicComposioResolver;

impl reqwest::dns::Resolve for PublicComposioResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_ascii_lowercase();
        Box::pin(async move {
            if host != HOST {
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

pub struct ComposioHttp {
    http: reqwest::Client,
    key: String,
}

impl ComposioHttp {
    pub fn new(key: String) -> Result<Arc<ComposioHttp>, ComposioError> {
        let http = reqwest::Client::builder()
            .dns_resolver(Arc::new(PublicComposioResolver))
            .redirect(reqwest::redirect::Policy::none())
            .https_only(true)
            .connect_timeout(Duration::from_secs(5))
            .timeout(TIMEOUT)
            .build()
            .map_err(|_| ComposioError::Unreachable)?;
        Ok(Arc::new(ComposioHttp { http, key }))
    }

    async fn send(&self, req: reqwest::RequestBuilder) -> Result<Value, ComposioError> {
        let res = req
            .header("x-api-key", &self.key)
            .send()
            .await
            .map_err(|_| ComposioError::Unreachable)?;
        let status = res.status().as_u16();
        if !(200..300).contains(&status) {
            return Err(ComposioError::Status(status));
        }
        res.json().await.map_err(|_| ComposioError::Malformed)
    }

    async fn get(&self, path: &str, query: &[(&str, &str)]) -> Result<Value, ComposioError> {
        self.send(self.http.get(format!("{BASE}{path}")).query(query))
            .await
    }

    async fn post(&self, path: &str, body: &Value) -> Result<Value, ComposioError> {
        self.send(self.http.post(format!("{BASE}{path}")).json(body))
            .await
    }
}

#[derive(Deserialize)]
struct Page<T> {
    items: Vec<T>,
    #[serde(default)]
    next_cursor: Option<String>,
    #[serde(default)]
    total_items: f64,
}

#[derive(Deserialize)]
struct ToolkitWire {
    slug: String,
    name: String,
    #[serde(default)]
    composio_managed_auth_schemes: Option<Vec<String>>,
    #[serde(default)]
    no_auth: Option<bool>,
    #[serde(default)]
    meta: MetaWire,
}

#[derive(Deserialize, Default)]
struct MetaWire {
    #[serde(default)]
    logo: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    tools_count: Option<f64>,
}

impl From<ToolkitWire> for Toolkit {
    fn from(w: ToolkitWire) -> Self {
        let managed = w
            .composio_managed_auth_schemes
            .is_some_and(|s| !s.is_empty());
        Toolkit {
            slug: w.slug,
            name: w.name,
            logo: w.meta.logo,
            description: w.meta.description,
            tools_count: w.meta.tools_count.unwrap_or(0.0).max(0.0) as u64,
            connectable: managed || w.no_auth.unwrap_or(false),
        }
    }
}

#[derive(Deserialize)]
struct ActionWire {
    slug: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    input_parameters: Value,
    version: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    is_deprecated: bool,
}

#[derive(Deserialize)]
struct AuthConfigWire {
    id: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    is_composio_managed: Option<bool>,
}

#[derive(Deserialize)]
struct AccountWire {
    id: String,
    status: String,
    #[serde(default)]
    is_disabled: bool,
}

fn parse<T: serde::de::DeserializeOwned>(v: Value) -> Result<T, ComposioError> {
    serde_json::from_value(v).map_err(|_| ComposioError::Malformed)
}

#[derive(Deserialize)]
struct TriggerTypeWire {
    slug: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    config: Value,
}

#[derive(Deserialize)]
struct SubscriptionWire {
    id: String,
    webhook_url: String,
}

/// What to do with the project's webhook subscriptions.
#[derive(Debug, PartialEq, Eq)]
enum Pick {
    Create,
    Ours(String),
    /// Only others' subscriptions: their hosts, so the log says what to repoint.
    Elsewhere(Vec<String>),
}

/// Ours is the one whose URL is ours, trailing slash aside, among however many there are.
fn pick_subscription(items: &[SubscriptionWire], url: &str) -> Pick {
    let ours = url.trim_end_matches('/');
    if let Some(s) = items
        .iter()
        .find(|s| s.webhook_url.trim_end_matches('/') == ours)
    {
        return Pick::Ours(s.id.clone());
    }
    if items.is_empty() {
        return Pick::Create;
    }
    Pick::Elsewhere(
        items
            .iter()
            .map(|s| {
                url::Url::parse(&s.webhook_url)
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_owned))
                    .unwrap_or_else(|| "unparsable".into())
            })
            .collect(),
    )
}

#[async_trait]
impl ComposioApi for ComposioHttp {
    async fn trigger_types(&self, app: &App) -> Result<Vec<TriggerType>, ComposioError> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut q = vec![("toolkit_slugs", app.as_str()), ("limit", "50")];
            if let Some(c) = cursor.as_deref() {
                q.push(("cursor", c));
            }
            let page: Page<TriggerTypeWire> = parse(self.get("/triggers_types", &q).await?)?;
            out.extend(page.items.into_iter().map(|t| TriggerType {
                slug: t.slug,
                name: t.name,
                description: t.description,
                config: t.config,
            }));
            match page.next_cursor.filter(|c| !c.is_empty()) {
                Some(c) => cursor = Some(c),
                None => break,
            }
        }
        Ok(out)
    }

    async fn upsert_trigger(
        &self,
        slug: &str,
        account: &str,
        user_id: &str,
        config: &Value,
    ) -> Result<String, ComposioError> {
        let body = json!({
            "connected_account_id": account,
            "user_id": user_id,
            "trigger_config": config,
        });
        let v = self
            .post(&format!("/trigger_instances/{slug}/upsert"), &body)
            .await?;
        v.get("trigger_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(ComposioError::Malformed)
    }

    async fn set_trigger_enabled(&self, trigger: &str, enabled: bool) -> Result<(), ComposioError> {
        let status = if enabled { "enable" } else { "disable" };
        let req = self
            .http
            .patch(format!("{BASE}/trigger_instances/manage/{trigger}"))
            .json(&json!({ "status": status }));
        self.send(req).await.map(|_| ())
    }

    async fn delete_trigger(&self, trigger: &str) -> Result<(), ComposioError> {
        let req = self
            .http
            .delete(format!("{BASE}/trigger_instances/manage/{trigger}"));
        match self.send(req).await {
            Ok(_) | Err(ComposioError::Status(404 | 409 | 410)) => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn webhook_secret(&self, url: &str) -> Result<Option<String>, ComposioError> {
        let page: Page<SubscriptionWire> = parse(
            self.get("/webhook_subscriptions", &[("limit", "10")])
                .await?,
        )?;
        let id = match pick_subscription(&page.items, url) {
            Pick::Create => {
                let body = json!({
                    "webhook_url": url,
                    "enabled_events": WEBHOOK_EVENTS,
                    "version": "V3",
                });
                let v = self.post("/webhook_subscriptions", &body).await?;
                return Ok(v.get("secret").and_then(Value::as_str).map(str::to_owned));
            }
            Pick::Ours(id) => id,
            // Someone else's subscription: never repoint it, but say where it points.
            Pick::Elsewhere(hosts) => {
                tracing::info!(hosts = %hosts.join(","), "composio webhook subscriptions found");
                return Ok(None);
            }
        };
        let v = self
            .get(&format!("/webhook_subscriptions/{id}"), &[])
            .await?;
        v.get("secret")
            .and_then(Value::as_str)
            .map(|s| Some(s.to_owned()))
            .ok_or(ComposioError::Malformed)
    }

    async fn skills(
        &self,
        user_id: &str,
        apps: &[App],
        use_case: &str,
    ) -> Result<Option<SkillHit>, ComposioError> {
        let enable: Vec<&str> = apps.iter().map(App::as_str).collect();
        let session = self
            .post(
                "/tool_router/session",
                &json!({ "user_id": user_id, "toolkits": { "enable": enable } }),
            )
            .await?;
        let id = session
            .get("session_id")
            .and_then(Value::as_str)
            .ok_or(ComposioError::Malformed)?;
        let found = self
            .post(
                &format!("/tool_router/session/{id}/search"),
                &json!({ "queries": [{ "use_case": use_case }] }),
            )
            .await?;
        Ok(skill_hit(&found))
    }

    async fn toolkits(
        &self,
        search: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<ToolkitPage, ComposioError> {
        let mut q = vec![("limit", "48"), ("sort_by", "usage")];
        if let Some(s) = search {
            q.push(("search", s));
        }
        if let Some(c) = cursor {
            q.push(("cursor", c));
        }
        let page: Page<ToolkitWire> = parse(self.get("/toolkits", &q).await?)?;
        Ok(ToolkitPage {
            items: page.items.into_iter().map(Toolkit::from).collect(),
            next_cursor: page.next_cursor.filter(|c| !c.is_empty()),
            total: page.total_items.max(0.0) as u64,
        })
    }

    async fn toolkit(&self, app: &App) -> Result<Option<Toolkit>, ComposioError> {
        match self.get(&format!("/toolkits/{app}"), &[]).await {
            Ok(v) => Ok(Some(parse::<ToolkitWire>(v)?.into())),
            Err(ComposioError::Status(404)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn actions(&self, app: &App) -> Result<Vec<RawAction>, ComposioError> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut q = vec![
                ("toolkit_slug", app.as_str()),
                ("include_deprecated", "false"),
                ("limit", PAGE),
            ];
            if let Some(c) = cursor.as_deref() {
                q.push(("cursor", c));
            }
            let page: Page<ActionWire> = parse(self.get("/tools", &q).await?)?;
            out.extend(page.items.into_iter().map(|a| RawAction {
                slug: a.slug,
                name: a.name,
                description: a.description,
                input_parameters: a.input_parameters,
                version: a.version,
                tags: a.tags,
                deprecated: a.is_deprecated,
            }));
            match page.next_cursor.filter(|c| !c.is_empty()) {
                Some(c) => cursor = Some(c),
                None => return Ok(out),
            }
        }
        // ponytail: an app with over 10 000 actions is served its first 10 000.
        Ok(out)
    }

    async fn auth_config(&self, app: &App) -> Result<String, ComposioError> {
        let q = [
            ("toolkit_slug", app.as_str()),
            ("is_composio_managed", "true"),
            ("limit", "50"),
        ];
        let page: Page<AuthConfigWire> = parse(self.get("/auth_configs", &q).await?)?;
        if let Some(c) = page.items.into_iter().find(|c| {
            c.is_composio_managed.unwrap_or(true)
                && c.status.as_deref().is_none_or(|s| s == "ENABLED")
        }) {
            return Ok(c.id);
        }
        let body = json!({
            "toolkit": { "slug": app.as_str() },
            "auth_config": { "type": "use_composio_managed_auth", "name": format!("mandate-{app}") },
        });
        let v = self.post("/auth_configs", &body).await?;
        v.get("auth_config")
            .and_then(|c| c.get("id"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(ComposioError::Malformed)
    }

    async fn link(
        &self,
        auth_config: &str,
        user_id: &str,
        callback_url: &str,
    ) -> Result<Link, ComposioError> {
        let body = json!({
            "auth_config_id": auth_config,
            "user_id": user_id,
            "callback_url": callback_url,
        });
        let v = self.post("/connected_accounts/link", &body).await?;
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
        match (s("redirect_url"), s("connected_account_id")) {
            (Some(redirect_url), Some(account)) => Ok(Link {
                redirect_url,
                account,
            }),
            _ => Err(ComposioError::Malformed),
        }
    }

    async fn active(&self, account: &str, user_id: &str, app: &App) -> Result<bool, ComposioError> {
        // Composio's recommended check: every filter at once, so another user's account never matches.
        let q = [
            ("connected_account_ids", account),
            ("user_ids", user_id),
            ("toolkit_slugs", app.as_str()),
            ("statuses", "ACTIVE"),
        ];
        let page: Page<AccountWire> = parse(self.get("/connected_accounts", &q).await?)?;
        Ok(page
            .items
            .iter()
            .any(|a| a.id == account && a.status == "ACTIVE" && !a.is_disabled))
    }

    async fn delete_account(&self, account: &str) -> Result<(), ComposioError> {
        let req = self
            .http
            .delete(format!("{BASE}/connected_accounts/{account}"))
            .query(&[("revoke_on_delete", "true")]);
        match self.send(req).await {
            Ok(_) | Err(ComposioError::Status(404)) => Ok(()),
            Err(e) => Err(e),
        }
    }

    async fn execute(
        &self,
        slug: &str,
        version: &str,
        account: &str,
        user_id: &str,
        arguments: Value,
    ) -> Result<Executed, ComposioError> {
        let body = json!({
            "connected_account_id": account,
            "user_id": user_id,
            "version": version,
            "arguments": arguments,
        });
        let v = self.post(&format!("/tools/execute/{slug}"), &body).await?;
        Ok(Executed {
            successful: v.get("successful").and_then(Value::as_bool) == Some(true),
            data: v.get("data").cloned().unwrap_or(Value::Null),
            error: v
                .get("error")
                .and_then(Value::as_str)
                .filter(|e| !e.is_empty())
                .map(str::to_owned),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_toolkit_is_connectable_with_managed_auth_or_none() {
        let w = |managed: Option<Vec<String>>, no_auth| ToolkitWire {
            slug: "x".into(),
            name: "X".into(),
            composio_managed_auth_schemes: managed,
            no_auth,
            meta: MetaWire::default(),
        };
        assert!(Toolkit::from(w(Some(vec!["OAUTH2".into()]), None)).connectable);
        assert!(Toolkit::from(w(None, Some(true))).connectable);
        assert!(!Toolkit::from(w(Some(vec![]), Some(false))).connectable);
        assert!(!Toolkit::from(w(None, None)).connectable);
    }

    #[test]
    fn a_toolkit_page_parses_from_composio_json() {
        let v = json!({
            "items": [{
                "slug": "gmail", "name": "Gmail", "type": "native", "app": "gmail",
                "toolkit_type": "api", "is_local_toolkit": false, "deprecated": {"toolkitId": "x"},
                "composio_managed_auth_schemes": ["OAUTH2"],
                "meta": {"logo": "https://logos.composio.dev/api/gmail", "description": "Mail", "tools_count": 42}
            }],
            "next_cursor": "abc", "total_pages": 3, "current_page": 1, "total_items": 120
        });
        let p: Page<ToolkitWire> = parse(v).unwrap();
        let t = Toolkit::from(p.items.into_iter().next().unwrap());
        assert_eq!(t.slug, "gmail");
        assert_eq!(t.tools_count, 42);
        assert!(t.connectable);
        assert_eq!(p.next_cursor.as_deref(), Some("abc"));
    }

    #[test]
    fn a_skill_hit_reads_steps_pitfalls_and_tools_once() {
        let v = json!({ "results": [{
            "difficulty": "easy",
            "recommended_plan_steps": ["Find the thread", {"step": 2}],
            "known_pitfalls": ["Mind the quota"],
            "primary_tool_slugs": ["GMAIL_FETCH_EMAILS"],
            "related_tool_slugs": ["GMAIL_FETCH_EMAILS", "GMAIL_SEND_EMAIL"],
        }]});
        let h = skill_hit(&v).unwrap();
        assert_eq!(
            h.steps,
            vec!["Find the thread".to_owned(), "{\"step\":2}".to_owned()]
        );
        assert_eq!(h.tools, vec!["GMAIL_FETCH_EMAILS", "GMAIL_SEND_EMAIL"]);
        assert_eq!(h.difficulty.as_deref(), Some("easy"));
    }

    #[test]
    fn an_empty_or_failed_search_finds_no_skill() {
        assert_eq!(skill_hit(&json!({ "results": [] })), None);
        assert_eq!(
            skill_hit(&json!({ "results": [{ "error": "nope" }] })),
            None
        );
        assert_eq!(skill_hit(&json!({ "results": [{}] })), None);
    }

    #[test]
    fn a_status_error_never_carries_composio_text() {
        assert_eq!(
            ComposioError::Status(403).to_string(),
            "composio answered 403"
        );
        assert_eq!(ComposioError::Status(403).status(), Some(403));
    }

    fn sub(id: &str, url: &str) -> SubscriptionWire {
        SubscriptionWire {
            id: id.into(),
            webhook_url: url.into(),
        }
    }

    #[test]
    fn ours_is_found_among_several_subscriptions_and_a_trailing_slash_is_ignored() {
        let url = "https://api.oryxa.in/v1/hooks/composio";
        assert_eq!(pick_subscription(&[], url), Pick::Create);
        let items = [
            sub("a", "https://hooks.example.com/x?token=t"),
            sub("b", "https://api.oryxa.in/v1/hooks/composio/"),
        ];
        assert_eq!(pick_subscription(&items, url), Pick::Ours("b".into()));
    }

    #[test]
    fn only_others_subscriptions_name_their_hosts_and_nothing_else() {
        let items = [
            sub("a", "https://hooks.example.com/x?token=t"),
            sub("b", "not a url"),
        ];
        assert_eq!(
            pick_subscription(&items, "https://api.oryxa.in/v1/hooks/composio"),
            Pick::Elsewhere(vec!["hooks.example.com".into(), "unparsable".into()])
        );
    }
}
