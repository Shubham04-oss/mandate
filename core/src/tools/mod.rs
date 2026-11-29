use crate::assertion::Assertion;
use crate::ids::ToolId;
use crate::policy::Effect;
use async_trait::async_trait;
use std::collections::BTreeMap;
use std::sync::Arc;

pub mod agentcore;
pub mod browser;

#[derive(Debug, thiserror::Error)]
pub enum ToolError {
    #[error("invalid arguments: {0}")]
    InvalidArgs(String),
    #[error("backend error: {0}")]
    Backend(String),
}

#[async_trait]
pub trait Tool: Send + Sync {
    fn id(&self) -> &ToolId;
    /// Shown to the agent in `tools/list`.
    fn description(&self) -> &'static str;
    /// Per call, so a tool can be `Read` for some args and `External` for others.
    fn effect(&self, args: &serde_json::Value) -> Effect;
    fn input_schema(&self) -> serde_json::Value;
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
