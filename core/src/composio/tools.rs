//! One Composio action as a core tool (docs/tools.md 18.2). The gate has decided the call before
//! `call` runs; `call` finds the account itself, so the agent never names one.
use super::{Action, Column, Composio, ComposioError, access, user_id};
use crate::assertion::Assertion;
use crate::ids::{MemberId, ToolId};
use crate::policy::Effect;
use crate::tools::{GrantRule, Tool, ToolError};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::sync::Arc;

/// Results over this are cut, so one call cannot flood the agent's context.
pub const MAX_RESULT_BYTES: usize = 32 * 1024;
/// The app's own error text, shown to the agent, at most this long.
const MAX_ERROR_CHARS: usize = 500;
/// Shown before every Composio action's own description.
const LABEL: &str = "Credentials held by Composio, a third party.";

pub struct ComposioTool {
    composio: Arc<Composio>,
    action: Action,
    description: String,
}

impl ComposioTool {
    pub fn new(composio: Arc<Composio>, action: Action) -> Self {
        let description = format!("{} {LABEL} {}", action.name, action.description)
            .trim()
            .to_owned();
        Self {
            composio,
            action,
            description,
        }
    }
}

/// The data as JSON, or its first `MAX_RESULT_BYTES` as text marked `truncated`.
pub fn bounded(data: Value) -> Value {
    let text = data.to_string();
    if text.len() <= MAX_RESULT_BYTES {
        return json!({ "data": data });
    }
    let mut end = MAX_RESULT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    json!({ "truncated": true, "text": &text[..end] })
}

/// Composio's statuses as fixed reasons the agent may read; anything else is a backend failure.
fn refusal(e: &ComposioError) -> Option<&'static str> {
    match e.status()? {
        401 | 403 => Some("the app connection needs reconnecting"),
        404 | 410 => Some("this action is no longer available"),
        422 => Some("the app connection is not active"),
        429 => Some("the app is rate limited; try again later"),
        _ => None,
    }
}

#[async_trait]
impl Tool for ComposioTool {
    fn id(&self) -> &ToolId {
        &self.action.id
    }

    fn description(&self) -> &str {
        &self.description
    }

    fn effect(&self, _: &Value) -> Effect {
        self.action.column.effect()
    }

    fn input_schema(&self) -> Value {
        let mut s = self.action.schema.clone();
        s.entry("type").or_insert_with(|| json!("object"));
        Value::Object(s)
    }

    fn grant(&self) -> GrantRule {
        GrantRule::Composio {
            app: self.action.app.clone(),
            read: self.action.column == Column::Read,
        }
    }

    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        // Composio checks the arguments against the schema; the core only needs an object.
        if args.is_object() {
            Ok(())
        } else {
            Err(ToolError::InvalidArgs("arguments must be an object".into()))
        }
    }

    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        match execute(&self.composio, who, &self.action, args, None).await? {
            Ok(data) => Ok(bounded(data)),
            // The app's own answer (a message not found, a bad id): the agent may read it.
            Err(error) => Ok(json!({ "successful": false, "error": error })),
        }
    }
}

/// Runs one action the gate has decided, with the account the core finds for the agent; never
/// one the caller names. With `own`, only that member's own connection is used, never an org's.
/// `Ok(Err(text))` is the app's own refusal, cut to 500 characters.
#[tracing::instrument(name = "composio.execute", skip_all, fields(tool = %action.id))]
pub async fn execute(
    composio: &Composio,
    who: &Assertion,
    action: &Action,
    args: Value,
    own: Option<&MemberId>,
) -> Result<Result<Value, String>, ToolError> {
    let backend = |e: crate::store::StoreError| ToolError::Backend(e.to_string());
    let mut tx = composio.store.begin(&who.tenant).await.map_err(backend)?;
    let found = access::account_for(&mut tx, &who.agent, &action.app)
        .await
        .map_err(backend)?;
    tx.commit()
        .await
        .map_err(|e| ToolError::Backend(e.to_string()))?;
    let Some((account, owner)) = found else {
        return Err(ToolError::Refused("not_connected"));
    };
    if own.is_some() && owner.as_ref() != own {
        return Err(ToolError::Refused("not_connected"));
    }
    let user = user_id(&who.tenant, owner.as_ref());
    let out = composio
        .api
        .execute(&action.slug, &action.version, &account, &user, args)
        .await
        .map_err(|e| match refusal(&e) {
            Some(r) => ToolError::Refused(r),
            None => ToolError::Backend(e.to_string()),
        })?;
    if out.successful {
        return Ok(Ok(out.data));
    }
    let error: String = out
        .error
        .unwrap_or_else(|| "the app refused the call".into())
        .chars()
        .take(MAX_ERROR_CHARS)
        .collect();
    Ok(Err(error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_small_result_is_returned_whole() {
        assert_eq!(bounded(json!({"a": 1})), json!({"data": {"a": 1}}));
    }

    #[test]
    fn a_large_result_is_cut_on_a_char_boundary() {
        let big = json!({ "t": "é".repeat(MAX_RESULT_BYTES) });
        let v = bounded(big);
        assert_eq!(v["truncated"], json!(true));
        let t = v["text"].as_str().unwrap();
        assert!(t.len() <= MAX_RESULT_BYTES);
    }

    #[test]
    fn composio_statuses_become_fixed_reasons() {
        assert_eq!(
            refusal(&ComposioError::Status(401)),
            Some("the app connection needs reconnecting")
        );
        assert_eq!(refusal(&ComposioError::Status(500)), None);
        assert_eq!(refusal(&ComposioError::Unreachable), None);
    }
}
