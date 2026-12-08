use super::{Tool, ToolError};
use crate::assertion::Assertion;
use crate::documents::{Documents, Read};
use crate::ids::ToolId;
use crate::policy::Effect;
use async_trait::async_trait;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::Arc;
use url::Url;

const MAX_TEXT_CHARS: usize = 100_000;

pub struct Page {
    pub title: String,
    pub text: String,
    pub live_view_url: Option<String>,
}

#[async_trait]
/// `hosts` is every host the call may navigate to, redirects included; anything else is refused.
pub trait BrowserBackend: Send + Sync {
    async fn read_page(&self, url: &Url, hosts: &[String]) -> Result<Page, ToolError>;
    async fn fill_and_submit(
        &self,
        url: &Url,
        fields: &BTreeMap<String, String>,
        hosts: &[String],
    ) -> Result<Page, ToolError>;
}

fn v4_blocked(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || (a == 100 && (64..128).contains(&b))
}

fn v6_blocked(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return v4_blocked(v4);
    }
    let s0 = ip.segments()[0];
    ip.is_loopback() || ip.is_unspecified() || s0 & 0xfe00 == 0xfc00 || s0 & 0xffc0 == 0xfe80
}

/// https, no userinfo, and not a local or private-network host. Also applied to the final URL
/// of a page, so a redirect cannot reach somewhere the request itself could not.
pub fn check_url(url: &Url) -> Result<(), ToolError> {
    let bad = |m: &str| Err(ToolError::InvalidArgs(m.into()));
    // Userinfo would smuggle credentials into a request the policy never saw.
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return bad("url must be https without credentials");
    }
    let blocked = match url.host() {
        None => true,
        Some(url::Host::Ipv4(ip)) => v4_blocked(ip),
        Some(url::Host::Ipv6(ip)) => v6_blocked(ip),
        Some(url::Host::Domain(d)) => {
            let d = d.trim_end_matches('.');
            d == "localhost" || d.ends_with(".localhost") || d.ends_with(".internal")
        }
    };
    if blocked {
        return bad("url host is not allowed");
    }
    Ok(())
}

pub(crate) fn parse_url(args: &Value) -> Result<Url, ToolError> {
    let raw = args
        .get("url")
        .and_then(Value::as_str)
        .ok_or_else(|| ToolError::InvalidArgs("url must be a string".into()))?;
    let url = Url::parse(raw).map_err(|e| ToolError::InvalidArgs(format!("bad url: {e}")))?;
    check_url(&url)?;
    Ok(url)
}

fn parse_fields(args: &Value) -> Result<BTreeMap<String, String>, ToolError> {
    let bad = || ToolError::InvalidArgs("fields must be an object of strings".into());
    args.get("fields")
        .and_then(Value::as_object)
        .ok_or_else(bad)?
        .iter()
        .map(|(k, v)| Ok((k.clone(), v.as_str().ok_or_else(bad)?.to_owned())))
        .collect()
}

/// NUL in any key or string would be cut short or rejected by C-string APIs downstream.
pub(crate) fn reject_nul(v: &Value) -> Result<(), ToolError> {
    let bad = || {
        Err(ToolError::InvalidArgs(
            "arguments must not contain NUL".into(),
        ))
    };
    match v {
        Value::String(s) if s.contains('\0') => bad(),
        Value::Array(a) => a.iter().try_for_each(reject_nul),
        Value::Object(o) => o.iter().try_for_each(|(k, v)| {
            if k.contains('\0') {
                return bad();
            }
            reject_nul(v)
        }),
        _ => Ok(()),
    }
}

/// The host of an already checked URL, first, then its `www.` twin, so a site's redirect between
/// `example.com` and `www.example.com` still loads. Never a twin for an IP or a one-label rest.
// ponytail: no public-suffix list, so `www.co.in` would twin `co.in`; add one if that ever matters.
pub(crate) fn own_host(url: &Url) -> Vec<String> {
    let Some(url::Host::Domain(host)) = url.host() else {
        return url.host_str().map(str::to_owned).into_iter().collect();
    };
    // A trailing dot would count as a second label and twin a bare TLD (`ai.` -> `www.ai.`).
    if host.ends_with('.') {
        return vec![host.to_owned()];
    }
    let twin = match host.strip_prefix("www.") {
        Some(bare) => bare.to_owned(),
        None => format!("www.{host}"),
    };
    let bare = twin.strip_prefix("www.").unwrap_or(&twin);
    let mut hosts = vec![host.to_owned()];
    if bare.contains('.') {
        hosts.push(twin);
    }
    hosts
}

fn to_json(mut page: Page) -> Value {
    if let Some((i, _)) = page.text.char_indices().nth(MAX_TEXT_CHARS) {
        page.text.truncate(i);
    }
    json!({ "title": page.title, "text": page.text, "live_view_url": page.live_view_url })
}

pub struct ReadPage {
    id: ToolId,
    backend: Arc<dyn BrowserBackend>,
    read_hosts: Vec<String>,
    /// Where a page read in a member's conversation is kept for them to open (ORY-147).
    documents: Option<Arc<Documents>>,
}

impl ReadPage {
    /// A GET can leak data in its URL, so it is `Read` only for these exact hosts; else `External`.
    pub fn new(backend: Arc<dyn BrowserBackend>, read_hosts: Vec<String>) -> Self {
        Self {
            id: tool_id("web.read_page"),
            backend,
            read_hosts,
            documents: None,
        }
    }

    /// Keeps each page read in a member's conversation, for them to open beside the chat.
    pub fn with_documents(mut self, documents: Arc<Documents>) -> Self {
        self.documents = Some(documents);
        self
    }
}

impl ReadPage {
    fn is_read(&self, url: &Url) -> bool {
        url.host_str()
            .is_some_and(|h| self.read_hosts.iter().any(|a| a == h))
    }
}

pub struct SubmitForm {
    id: ToolId,
    backend: Arc<dyn BrowserBackend>,
}

impl SubmitForm {
    pub fn new(backend: Arc<dyn BrowserBackend>) -> Self {
        Self {
            id: tool_id("web.submit_form"),
            backend,
        }
    }
}

pub(crate) fn tool_id(s: &str) -> ToolId {
    // Constant, known-valid ids; a failure here is a programming error caught by every test.
    ToolId::parse(s).unwrap_or_else(|_| unreachable!("static tool id {s}"))
}

#[async_trait]
impl Tool for ReadPage {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Open an https page and return its title and text."
    }
    fn effect(&self, args: &Value) -> Effect {
        match parse_url(args) {
            Ok(u) if self.is_read(&u) => Effect::Read,
            _ => Effect::External,
        }
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "url": { "type": "string", "format": "uri" } },
            "required": ["url"],
            "additionalProperties": false
        })
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        reject_nul(args)?;
        parse_url(args).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let url = parse_url(&args)?;
        // Same split as `effect`: a Read call may only reach the read allowlist.
        let hosts = if self.is_read(&url) {
            self.read_hosts.clone()
        } else {
            own_host(&url)
        };
        let out = to_json(self.backend.read_page(&url, &hosts).await?);
        if let Some(documents) = &self.documents {
            let read = Read {
                title: out["title"].as_str().unwrap_or_default(),
                url: Some(url.as_str()),
                body: out["text"].as_str().unwrap_or_default(),
            };
            documents.record(who, &self.id, &args, &read).await;
        }
        Ok(out)
    }
}

#[async_trait]
impl Tool for SubmitForm {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Fill the named fields of the form on an https page and submit it. `fields` maps each \
         field's name attribute to a string: the text for a text field; the chosen option's \
         value or label for a radio group or a select, e.g. {\"size\": \"small\"}; the value or \
         label of the box to tick for a checkbox, e.g. {\"topping\": \"cheese\"}, or \"true\" or \
         \"false\" for a lone checkbox. A field or option the page lacks fails the call and \
         nothing is submitted."
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::External
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "url": { "type": "string", "format": "uri" },
                "fields": { "type": "object", "additionalProperties": { "type": "string" } }
            },
            "required": ["url", "fields"],
            "additionalProperties": false
        })
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        reject_nul(args)?;
        parse_url(args)?;
        parse_fields(args).map(drop)
    }
    async fn call(&self, _: &Assertion, args: Value) -> Result<Value, ToolError> {
        let url = parse_url(&args)?;
        let fields = parse_fields(&args)?;
        Ok(to_json(
            self.backend
                .fill_and_submit(&url, &fields, &own_host(&url))
                .await?,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::own_host;
    use url::Url;

    fn hosts(u: &str) -> Vec<String> {
        own_host(&Url::parse(u).unwrap())
    }

    #[test]
    fn a_site_and_its_www_twin_and_nothing_else() {
        assert_eq!(
            hosts("https://example.com/a"),
            ["example.com", "www.example.com"]
        );
        assert_eq!(
            hosts("https://www.example.com/"),
            ["www.example.com", "example.com"]
        );
        assert_eq!(
            hosts("https://www.example.co.in/"),
            ["www.example.co.in", "example.co.in"]
        );
        // A subdomain gets only its own www twin, never its parent.
        assert_eq!(
            hosts("https://docs.example.com/"),
            ["docs.example.com", "www.docs.example.com"]
        );
        // A one-label rest would be a public suffix: no twin.
        assert_eq!(hosts("https://www.com/"), ["www.com"]);
        assert_eq!(hosts("https://8.8.8.8/"), ["8.8.8.8"]);
        assert_eq!(hosts("https://ai./"), ["ai."]);
        assert_eq!(hosts("https://www.com./"), ["www.com."]);
    }
}
