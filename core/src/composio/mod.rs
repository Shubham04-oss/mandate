//! Composio app tools (docs/tools.md 18): the whole Composio catalogue as core tools, each call
//! decided by the gate. Composio holds the app credentials; the core holds only account ids.
use crate::assertion::Assertion;
use crate::guard::{Guard, Screen};
use crate::ids::{IdError, MemberId, TenantId, ToolId};
use crate::store::{self, Store, StoreError};
use crate::tools::Tool;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use time::OffsetDateTime;

pub mod access;
pub mod client;
pub mod skills;
pub mod tools;
pub mod triggers;

pub use access::{Access, Mode};
pub use client::{ComposioApi, ComposioError, ComposioHttp};

/// Every Composio tool id starts with this, and an app's grant id is `composio.<app>`.
pub const PREFIX: &str = "composio.";
/// How long the catalogue of an app's actions is kept before it is fetched again.
const CACHE_TTL: Duration = Duration::from_secs(3600);

/// A Composio toolkit slug (`gmail`, `googlecalendar`): lowercase ascii, digits, `-` and `_`,
/// at most 40 bytes so its tool ids leave room for the action.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(transparent)]
pub struct App(String);

impl App {
    pub fn parse(s: &str) -> Result<Self, IdError> {
        if s.is_empty() || s.len() > 40 {
            return Err(IdError::Length(s.len()));
        }
        match s
            .chars()
            .find(|c| !(c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_')))
        {
            Some(c) => Err(IdError::Char(c)),
            None => Ok(Self(s.to_owned())),
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The id a grant names to cover every action of this app.
    pub fn grant_id(&self) -> Result<ToolId, IdError> {
        ToolId::parse(&format!("{PREFIX}{}", self.0))
    }
}

impl fmt::Display for App {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for App {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        Self::parse(&s).map_err(serde::de::Error::custom)
    }
}

/// The tool id of one Composio action: `composio.<app>.<action>`, the slug lower-cased without
/// its `<APP>_` prefix; an id over 64 bytes is cut and ends in 8 hex of the slug's SHA-256.
pub fn tool_id(app: &App, slug: &str) -> Option<ToolId> {
    let lower = slug.to_ascii_lowercase();
    let action = lower
        .strip_prefix(&format!("{}_", app.as_str()))
        .unwrap_or(&lower);
    let action: String = action
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if action.is_empty() {
        return None;
    }
    let id = format!("{PREFIX}{app}.{action}");
    if id.len() <= 64 {
        return ToolId::parse(&id).ok();
    }
    let digest = Sha256::digest(slug.as_bytes());
    let hex: String = digest[..4].iter().map(|b| format!("{b:02x}")).collect();
    // ascii only, so any byte index is a char boundary.
    ToolId::parse(&format!("{}_{hex}", &id[..64 - 9])).ok()
}

/// The app of a Composio action id (`composio.<app>.<action>`); `None` for anything else,
/// including an app's grant id.
pub fn app_of(tool: &ToolId) -> Option<App> {
    split(tool).map(|(app, _)| app)
}

/// The app and action of a Composio action id (`gmail`, `fetch_emails`); `None` as for `app_of`.
pub fn split(tool: &ToolId) -> Option<(App, &str)> {
    let rest = tool.as_str().strip_prefix(PREFIX)?;
    let (app, action) = rest.split_once('.')?;
    if action.is_empty() || action.contains('.') {
        return None;
    }
    Some((App::parse(app).ok()?, action))
}

/// The app an id a grant may name stands for: an action's, or the app itself (`composio.<app>`).
pub fn grant_app(tool: &ToolId) -> Option<App> {
    let rest = tool.as_str().strip_prefix(PREFIX)?;
    match rest.split_once('.') {
        None => App::parse(rest).ok(),
        Some(_) => app_of(tool),
    }
}

/// Where an action sits on the allow list; only ever stricter than Composio's tags say.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Column {
    Read,
    Write,
    /// `destructiveHint`: a `Delete`, which always asks.
    Destructive,
}

impl Column {
    /// From Composio's best-effort hint tags (docs/tools.md 18.2).
    pub fn from_tags(tags: &[String]) -> Column {
        let has = |t: &str| tags.iter().any(|x| x == t);
        if has("destructiveHint") {
            Column::Destructive
        } else if has("readOnlyHint") {
            Column::Read
        } else {
            Column::Write
        }
    }

    /// Never `Read`: a granted `Read` runs unasked, and a tag must not decide that.
    pub fn effect(self) -> crate::policy::Effect {
        match self {
            Column::Destructive => crate::policy::Effect::Delete,
            Column::Read | Column::Write => crate::policy::Effect::Write,
        }
    }
}

/// Whether an action's slug names a delete, so a bulk preset never ticks it even untagged
/// (ORY-233). Only ever stricter than the tags: a match keeps an action asking.
pub fn named_destructive(slug: &str) -> bool {
    const WORDS: [&str; 6] = ["DELETE", "REMOVE", "TRASH", "DESTROY", "PURGE", "ERASE"];
    slug.split('_')
        .any(|w| WORDS.iter().any(|d| w.eq_ignore_ascii_case(d)))
}

/// One Composio action as the core serves it.
#[derive(Debug, Clone)]
pub struct Action {
    pub id: ToolId,
    pub app: App,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub schema: serde_json::Map<String, Value>,
    /// The version it was listed at, and is executed at.
    pub version: String,
    pub column: Column,
}

/// An app's actions, by tool id.
pub type Actions = BTreeMap<String, Action>;

/// Composio's `user_id` for a connection: ids only, never an email.
pub fn user_id(tenant: &TenantId, owner: Option<&MemberId>) -> String {
    match owner {
        Some(m) => format!("mandate:{tenant}:{m}"),
        None => format!("mandate:{tenant}:org"),
    }
}

/// The Composio integration: its API, the cached catalogue, and the store for connections.
pub struct Composio {
    pub api: Arc<dyn ComposioApi>,
    pub store: Store,
    cache: Mutex<HashMap<App, (Instant, Arc<Actions>)>>,
    /// The injection screen and output guard `skills.find` needs; without them it is not served.
    screens: Option<(Arc<dyn Screen>, Arc<dyn Guard>)>,
}

impl Composio {
    pub fn new(api: Arc<dyn ComposioApi>, store: Store) -> Self {
        Self {
            api,
            store,
            cache: Mutex::new(HashMap::new()),
            screens: None,
        }
    }

    pub fn with_screens(mut self, screen: Arc<dyn Screen>, guard: Arc<dyn Guard>) -> Self {
        self.screens = Some((screen, guard));
        self
    }

    pub fn screens(&self) -> Option<(Arc<dyn Screen>, Arc<dyn Guard>)> {
        self.screens.clone()
    }

    /// The app's actions, from the cache while fresh. Deprecated actions are left out.
    pub async fn actions(&self, app: &App) -> Result<Arc<Actions>, ComposioError> {
        if let Ok(c) = self.cache.lock()
            && let Some((at, a)) = c.get(app)
            && at.elapsed() < CACHE_TTL
        {
            return Ok(a.clone());
        }
        let raw = self.api.actions(app).await?;
        let mut out = Actions::new();
        for r in raw.into_iter().filter(|r| !r.deprecated) {
            let Some(id) = tool_id(app, &r.slug) else {
                continue;
            };
            let schema = match r.input_parameters {
                Value::Object(m) => m,
                _ => serde_json::Map::new(),
            };
            let column = Column::from_tags(&r.tags);
            out.insert(
                id.as_str().to_owned(),
                Action {
                    id,
                    app: app.clone(),
                    slug: r.slug,
                    name: r.name,
                    description: r.description,
                    schema,
                    version: r.version,
                    column,
                },
            );
        }
        let out = Arc::new(out);
        if let Ok(mut c) = self.cache.lock() {
            c.insert(app.clone(), (Instant::now(), out.clone()));
        }
        Ok(out)
    }

    /// One action from the cache only, fresh or not; never fetches.
    pub fn cached(&self, tool: &ToolId) -> Option<Action> {
        let app = app_of(tool)?;
        let c = self.cache.lock().ok()?;
        c.get(&app)?.1.get(tool.as_str()).cloned()
    }

    /// Whether a grant may name this id: an enabled app (`composio.<app>`), or an action its
    /// catalogue has.
    pub async fn grantable(&self, tx: &mut store::Tx, tool: &ToolId) -> Result<bool, StoreError> {
        let Some(app) = grant_app(tool) else {
            return Ok(false);
        };
        if access::app_mode(tx, &app).await?.is_none() {
            return Ok(false);
        }
        if app_of(tool).is_none() {
            return Ok(true);
        }
        Ok(self.action(tool).await.is_some())
    }

    /// One action, if its app's catalogue has it.
    pub async fn action(&self, tool: &ToolId) -> Option<Action> {
        let app = app_of(tool)?;
        self.actions(&app).await.ok()?.get(tool.as_str()).cloned()
    }

    /// The actions of every enabled app a connection applies to for this agent; the gate still
    /// decides each one. An app whose catalogue cannot be read is left out, not failed.
    pub async fn listing(self: &Arc<Self>, who: &Assertion) -> Vec<Arc<dyn Tool>> {
        let apps = async {
            let mut tx = self.store.begin(&who.tenant).await?;
            let parents = store::agent_parents(&mut tx, &who.agent)
                .await?
                .unwrap_or_default();
            let access =
                Access::load(&mut tx, &who.agent, &parents, OffsetDateTime::now_utc()).await?;
            tx.commit().await?;
            Ok::<_, StoreError>(access.connected_apps())
        }
        .await
        .unwrap_or_default();
        let mut out: Vec<Arc<dyn Tool>> = Vec::new();
        // Skills are for connected apps only, and need the screens their text passes.
        if !apps.is_empty()
            && self.screens.is_some()
            && let Ok(t) = skills::FindSkill::new(self.clone())
        {
            out.push(Arc::new(t));
        }
        for app in apps {
            match self.actions(&app).await {
                Ok(actions) => out.extend(actions.values().map(|a| {
                    Arc::new(tools::ComposioTool::new(self.clone(), a.clone())) as Arc<dyn Tool>
                })),
                Err(e) => tracing::warn!(app = %app, error = %e, "composio catalogue unavailable"),
            }
        }
        out
    }

    /// The tool for `id` if its app is enabled in this tenant; the gate still decides each call.
    pub async fn tool(self: &Arc<Self>, tenant: &TenantId, id: &ToolId) -> Option<Arc<dyn Tool>> {
        if id.as_str() == skills::ID {
            self.screens.as_ref()?;
            return Some(Arc::new(skills::FindSkill::new(self.clone()).ok()?));
        }
        let app = app_of(id)?;
        // Checked first, so an agent cannot make the core fetch any app's catalogue.
        let mut tx = self.store.begin(tenant).await.ok()?;
        let enabled = access::app_mode(&mut tx, &app).await.ok()?.is_some();
        tx.commit().await.ok()?;
        if !enabled {
            return None;
        }
        let action = self.action(id).await?;
        Some(Arc::new(tools::ComposioTool::new(self.clone(), action)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(s: &str) -> App {
        App::parse(s).unwrap()
    }

    #[test]
    fn an_app_slug_is_validated() {
        assert!(App::parse("googlecalendar").is_ok());
        assert!(App::parse("one_drive").is_ok());
        for bad in ["", "Gmail", "gm.ail", "gm/ail", &"a".repeat(41)] {
            assert!(App::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_tool_id_drops_the_app_prefix_and_lowercases() {
        let id = tool_id(&app("gmail"), "GMAIL_SEND_EMAIL").unwrap();
        assert_eq!(id.as_str(), "composio.gmail.send_email");
        // No prefix to drop: kept whole.
        let id = tool_id(&app("github"), "LIST_REPOS").unwrap();
        assert_eq!(id.as_str(), "composio.github.list_repos");
    }

    #[test]
    fn a_tool_id_replaces_odd_characters() {
        let id = tool_id(&app("notion"), "NOTION_ADD.PAGE/CONTENT").unwrap();
        assert_eq!(id.as_str(), "composio.notion.add_page_content");
    }

    #[test]
    fn a_long_tool_id_is_cut_with_a_stable_suffix() {
        let slug = "GITHUB_LIST_REPOSITORY_COLLABORATORS_WITH_THEIR_PERMISSIONS_AND_INVITES";
        let a = tool_id(&app("github"), slug).unwrap();
        assert_eq!(a.as_str().len(), 64);
        assert_eq!(a, tool_id(&app("github"), slug).unwrap());
        let other = tool_id(&app("github"), &format!("{slug}_X")).unwrap();
        assert_ne!(a, other);
    }

    #[test]
    fn an_empty_action_has_no_id() {
        assert!(tool_id(&app("gmail"), "GMAIL_").is_none());
    }

    #[test]
    fn app_of_reads_only_action_ids() {
        let id = ToolId::parse("composio.gmail.send_email").unwrap();
        assert_eq!(app_of(&id), Some(app("gmail")));
        assert_eq!(split(&id), Some((app("gmail"), "send_email")));
        for not in [
            "composio.gmail",
            "web.read_page",
            "composio.gmail.a.b",
            "composio..x",
        ] {
            assert_eq!(app_of(&ToolId::parse(not).unwrap()), None, "{not}");
            assert_eq!(split(&ToolId::parse(not).unwrap()), None, "{not}");
        }
    }

    #[test]
    fn grant_app_reads_an_app_or_an_action() {
        let whole = ToolId::parse("composio.gmail").unwrap();
        assert_eq!(grant_app(&whole), Some(app("gmail")));
        let one = ToolId::parse("composio.gmail.send_email").unwrap();
        assert_eq!(grant_app(&one), Some(app("gmail")));
        assert_eq!(grant_app(&ToolId::parse("web.read_page").unwrap()), None);
        assert_eq!(app("gmail").grant_id().unwrap(), whole);
    }

    #[test]
    fn tags_only_ever_make_an_action_stricter() {
        let t = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        use crate::policy::Effect;
        assert_eq!(Column::from_tags(&t(&["readOnlyHint"])), Column::Read);
        assert_eq!(
            Column::from_tags(&t(&["readOnlyHint", "destructiveHint"])),
            Column::Destructive
        );
        assert_eq!(Column::from_tags(&t(&[])), Column::Write);
        // A read is still a Write to the gate, so it asks until ticked or granted standing.
        assert_eq!(Column::Read.effect(), Effect::Write);
        assert_eq!(Column::Write.effect(), Effect::Write);
        assert_eq!(Column::Destructive.effect(), Effect::Delete);
    }

    #[test]
    fn a_delete_named_slug_is_held_back_by_whole_word() {
        assert!(named_destructive("GMAIL_DELETE_MESSAGE"));
        assert!(named_destructive("GMAIL_MOVE_TO_TRASH"));
        assert!(named_destructive("SLACK_REMOVE_A_USER"));
        assert!(!named_destructive("GMAIL_SEND_EMAIL"));
        // A word inside another word is not a match.
        assert!(!named_destructive("NOTION_FETCH_DELETED_PAGES"));
    }

    #[test]
    fn a_user_id_holds_ids_only() {
        let t = TenantId::parse("org_1").unwrap();
        let m = MemberId::parse("user_2").unwrap();
        assert_eq!(user_id(&t, Some(&m)), "mandate:org_1:user_2");
        assert_eq!(user_id(&t, None), "mandate:org_1:org");
    }
}
