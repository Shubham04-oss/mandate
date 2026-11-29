use crate::assertion::Assertion;
use crate::ids::ToolId;
use crate::policy::Effect;
use crate::settings;
use async_trait::async_trait;
use std::collections::BTreeMap;
use std::sync::Arc;

pub mod agentcore;
pub mod ask_member;
pub mod browser;
pub mod memory;
pub mod pending;
pub mod schedule;
pub mod search;
pub mod session;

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
    fn description(&self) -> &'static str;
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
    /// Checked before the gate, so malformed args never reach a decision, audit or approval.
    fn validate(&self, args: &serde_json::Value) -> Result<(), ToolError>;
    async fn call(
        &self,
        who: &Assertion,
        args: serde_json::Value,
    ) -> Result<serde_json::Value, ToolError>;
}

/// Ordered by id, so `tools/list` is stable across calls and processes.
#[derive(Clone)]
pub struct Catalog(BTreeMap<String, Arc<dyn Tool>>);

impl Catalog {
    pub fn new(tools: Vec<Arc<dyn Tool>>) -> Self {
        Self(
            tools
                .into_iter()
                .map(|t| (t.id().as_str().to_owned(), t))
                .collect(),
        )
    }

    pub fn get(&self, id: &ToolId) -> Option<Arc<dyn Tool>> {
        self.0.get(id.as_str()).cloned()
    }

    /// In id order.
    pub fn ids(&self) -> Vec<ToolId> {
        self.0.values().map(|t| t.id().clone()).collect()
    }
}
