//! `skills.find` (docs/tools.md 18.9): Composio's skills for the apps connected for this agent,
//! found by search because Composio has no list. Only guidance comes back; every step the agent
//! then takes is one of our gated tools, and nothing runs through Composio's session.
use super::{Access, Composio, access, tool_id, user_id};
use crate::assertion::Assertion;
use crate::guard;
use crate::ids::ToolId;
use crate::policy::Effect;
use crate::settings;
use crate::store::{self, StoreError};
use crate::tools::{GrantRule, Standing, Tool, ToolError};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;

pub const ID: &str = "skills.find";
const MAX_USE_CASE_CHARS: usize = 300;
/// Steps and pitfalls the agent gets, and each one's length.
const MAX_LINES: usize = 12;
const MAX_LINE_CHARS: usize = 300;

pub struct FindSkill {
    composio: Arc<Composio>,
    id: ToolId,
}

impl FindSkill {
    pub fn new(composio: Arc<Composio>) -> Result<Self, crate::ids::IdError> {
        Ok(Self {
            composio,
            id: ToolId::parse(ID)?,
        })
    }
}

fn use_case(args: &Value) -> Result<&str, ToolError> {
    let u = args
        .get("use_case")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if u.is_empty() || u.chars().count() > MAX_USE_CASE_CHARS {
        return Err(ToolError::InvalidArgs(format!(
            "use_case must be 1 to {MAX_USE_CASE_CHARS} characters"
        )));
    }
    Ok(u)
}

fn cut(lines: &[String]) -> Vec<String> {
    lines
        .iter()
        .take(MAX_LINES)
        .map(|l| l.chars().take(MAX_LINE_CHARS).collect())
        .collect()
}

#[async_trait]
impl Tool for FindSkill {
    fn id(&self) -> &ToolId {
        &self.id
    }

    fn description(&self) -> &str {
        "Look up Composio's skill (a tested plan, its steps and known pitfalls) for a task in your \
         connected apps. Credentials held by Composio, a third party. Returns guidance only: each \
         step is one of your own tools, which still ask where they ask."
    }

    fn effect(&self, _: &Value) -> Effect {
        Effect::Read
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "use_case": {
                    "type": "string", "minLength": 1, "maxLength": MAX_USE_CASE_CHARS,
                    "description": "What you want to do, in a sentence."
                }
            },
            "required": ["use_case"],
            "additionalProperties": false
        })
    }

    fn grant(&self) -> GrantRule {
        GrantRule::Builtin(settings::Name::ToolsComposioSkills, Standing::Never)
    }

    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        use_case(args).map(|_| ())
    }

    #[tracing::instrument(name = "composio.skills", skip_all)]
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let u = use_case(&args)?;
        let Some((screen, guard)) = self.composio.screens() else {
            return Err(ToolError::Refused("skills_unavailable"));
        };
        // The use case leaves for Composio: a block sends nothing, a mask only the masked copy.
        let u = match guard::screen(guard.as_ref(), u).await {
            Ok(masked) => masked.unwrap_or_else(|| u.to_owned()),
            Err(_) => return Err(ToolError::Refused("guard_blocked")),
        };
        let backend = |e: StoreError| ToolError::Backend(e.to_string());
        let mut tx = self
            .composio
            .store
            .begin(&who.tenant)
            .await
            .map_err(backend)?;
        let parents = store::agent_parents(&mut tx, &who.agent)
            .await
            .map_err(backend)?
            .unwrap_or_default();
        let access = Access::load(&mut tx, &who.agent, &parents, OffsetDateTime::now_utc())
            .await
            .map_err(backend)?;
        let owner = access::personal_owner(&mut tx, &who.agent)
            .await
            .map_err(backend)?;
        tx.commit()
            .await
            .map_err(|e| ToolError::Backend(e.to_string()))?;
        let apps = access.connected_apps();
        if apps.is_empty() {
            return Err(ToolError::Refused("no_connected_apps"));
        }
        let user = user_id(&who.tenant, owner.as_ref());
        let hit = self
            .composio
            .api
            .skills(&user, &apps, &u)
            .await
            .map_err(|e| ToolError::Backend(e.to_string()))?;
        let Some(hit) = hit else {
            return Ok(json!({ "skill": null }));
        };
        // Only tools this agent can be listed: an action of a connected app that still exists.
        let mut tools: Vec<String> = Vec::new();
        for slug in &hit.tools {
            for app in &apps {
                let Some(id) = tool_id(app, slug) else {
                    continue;
                };
                if slug.to_ascii_lowercase().starts_with(&format!("{app}_"))
                    && self.composio.action(&id).await.is_some()
                {
                    tools.push(id.as_str().to_owned());
                }
            }
        }
        let steps = cut(&hit.steps);
        let pitfalls = cut(&hit.pitfalls);
        // Composio's text reaches the agent: it passes both screens, or nothing does.
        let text = [steps.join("\n"), pitfalls.join("\n")].join("\n");
        if guard::screen_stored(screen.as_ref(), guard.as_ref(), &text)
            .await
            .is_err()
        {
            return Ok(json!({ "skill": null }));
        }
        Ok(json!({
            "skill": {
                // Composio's text: only the three values it documents pass.
                "difficulty": hit.difficulty.filter(|d| ["easy", "medium", "hard"].contains(&d.as_str())),
                "steps": steps,
                "pitfalls": pitfalls,
                "tools": tools,
            }
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_use_case_is_one_bounded_sentence() {
        assert!(use_case(&json!({"use_case": "reply to my latest email"})).is_ok());
        assert!(use_case(&json!({"use_case": "  "})).is_err());
        assert!(use_case(&json!({"use_case": "x".repeat(301)})).is_err());
        assert!(use_case(&json!({})).is_err());
    }

    #[test]
    fn steps_are_capped_in_number_and_length() {
        let many: Vec<String> = (0..20).map(|_| "y".repeat(500)).collect();
        let c = cut(&many);
        assert_eq!(c.len(), MAX_LINES);
        assert!(c.iter().all(|l| l.chars().count() == MAX_LINE_CHARS));
    }
}
