use crate::assertion::Assertion;
use crate::composio::{App, Composio};
use crate::ids::{MemberId, TenantId, ToolId};
use crate::policy::Effect;
use crate::settings;
use async_trait::async_trait;
use std::collections::BTreeMap;
use std::sync::Arc;

pub mod agent_threads;
pub mod agentcore;
pub mod ask_member;
pub mod browser;
pub mod code;
pub mod helpers;
pub mod inbox;
pub mod learn;
pub mod memory;
pub mod pending;
pub mod schedule;
pub mod search;
pub mod session;
pub mod today;

#[derive(Debug, thiserror::Error)]
pub enum ToolError {
    #[error("invalid arguments: {0}")]
    InvalidArgs(String),
    #[error("backend error: {0}")]
    Backend(String),
    /// The tool's own refusal after the gate ran (docs/tools.md 2.4); the reason is shown to the agent.
    #[error("refused: {0}")]
    Refused(&'static str),
}

/// Whether a call's tool counts as granted at all (docs/tools.md 2.1); a later stage still decides.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GrantRule {
    /// A live `grants` row names this tool (every tool before the tools phase).
    Own,
    /// Granted when the named tool is.
    Via(ToolId, Standing),
    /// Granted while the org setting is `on`, or when a `grants` row names the tool.
    Builtin(settings::Name, Standing),
    /// A Composio action of this app (docs/tools.md 18.2): its app must be enabled; a grant
    /// naming the action or the app, or the owner's own connection, grants it. `read` is
    /// Composio's `readOnlyHint`, which makes it a `Read` only once a person made it standing.
    Composio { app: App, read: bool },
}

/// When a `Via` or `Builtin` grant is standing; a standing `grants` row also counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    Never,
    Always,
    /// Standing exactly when the named tool's grant is (`Via` only).
    Inherit,
    /// Standing while the setting's effective value is `run` (`schedules.creation`).
    Setting(settings::Name),
}

#[async_trait]
pub trait Tool: Send + Sync {
    fn id(&self) -> &ToolId;
    /// Shown to the agent in `tools/list`.
    fn description(&self) -> &str;
    /// Per call, so a tool can be `Read` for some args and `External` for others.
    fn effect(&self, args: &serde_json::Value) -> Effect;
    fn input_schema(&self) -> serde_json::Value;
    /// Where its grant comes from; restricted by default, so only a `grants` row.
    fn grant(&self) -> GrantRule {
        GrantRule::Own
    }
    /// True only when the tool keys its side effect, so a repeated call changes nothing more.
    fn idempotent(&self) -> bool {
        false
    }
    /// The members this call acts on, so the server can confirm a guessed recipient before an
    /// action (ORY-110); none by default.
    fn recipients(&self, _args: &serde_json::Value) -> Vec<MemberId> {
        Vec::new()
    }
    /// Checked before the gate, so malformed args never reach a decision, audit or approval.
    fn validate(&self, args: &serde_json::Value) -> Result<(), ToolError>;
    async fn call(
        &self,
        who: &Assertion,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, ToolError>;
}

/// The core's own tools, ordered by id so `tools/list` is stable across calls and processes,
/// plus Composio's per-tenant tools when it is configured.
#[derive(Clone)]
pub struct Catalog {
    fixed: BTreeMap<String, Arc<dyn Tool>>,
    composio: Option<Arc<Composio>>,
}

impl Catalog {
    pub fn new(tools: Vec<Arc<dyn Tool>>) -> Self {
        Self {
            fixed: tools
                .into_iter()
                .map(|t| (t.id().as_str().to_owned(), t))
                .collect(),
            composio: None,
        }
    }

    pub fn with_composio(mut self, composio: Arc<Composio>) -> Self {
        self.composio = Some(composio);
        self
    }

    pub fn composio(&self) -> Option<&Arc<Composio>> {
        self.composio.as_ref()
    }

    /// One of the core's own tools.
    pub fn get(&self, id: &ToolId) -> Option<Arc<dyn Tool>> {
        self.fixed.get(id.as_str()).cloned()
    }

    /// The core's own tool, or a Composio action whose app this tenant enabled.
    pub async fn find(&self, tenant: &TenantId, id: &ToolId) -> Option<Arc<dyn Tool>> {
        if let Some(t) = self.get(id) {
            return Some(t);
        }
        self.composio.as_ref()?.tool(tenant, id).await
    }

    /// The effect of these args without fetching anything: a Composio action's comes from the
    /// cached catalogue, so `None` can also mean "not cached here".
    pub fn cached_effect(&self, id: &ToolId, args: &serde_json::Value) -> Option<Effect> {
        if let Some(t) = self.get(id) {
            return Some(t.effect(args));
        }
        Some(self.composio.as_ref()?.cached(id)?.column.effect())
    }

    /// The core's own tools, in id order.
    pub fn ids(&self) -> Vec<ToolId> {
        self.fixed.values().map(|t| t.id().clone()).collect()
    }
}
