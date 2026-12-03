//! `directory.resolve` and `directory.expand`: the resolver for agents, behind the gate. Both run
//! as the speaker; a scheduled run is refused in v1.
use super::{Asker, Chosen, Kind, MAX_MENTION_CHARS, Mention, Node, NodeRef};
use crate::assertion::Assertion;
use crate::ids::ToolId;
use crate::policy::Effect;
use crate::settings;
use crate::store::Store;
use crate::tools::browser::{reject_nul, tool_id};
use crate::tools::{GrantRule, Standing, Tool, ToolError};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

fn db(e: impl std::fmt::Display) -> ToolError {
    ToolError::Backend(format!("database: {e}"))
}

fn parse<T: serde::de::DeserializeOwned>(args: &Value) -> Result<T, ToolError> {
    reject_nul(args)?;
    serde_json::from_value(args.clone())
        .map_err(|_| ToolError::InvalidArgs("arguments do not match the schema".into()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResolveArgs {
    mention: String,
    #[serde(default)]
    kind: Option<Kind>,
    #[serde(default)]
    choose: Option<String>,
}

fn resolve_args(args: &Value) -> Result<(Mention, Option<Kind>, Option<String>), ToolError> {
    // The old `{kind, id}` form, from older history: say what to send instead.
    if args.get("choose").is_some_and(Value::is_object) {
        return Err(ToolError::InvalidArgs(
            "choose is the candidate's id as a string, for example \"ana-rao\"".into(),
        ));
    }
    let a: ResolveArgs = parse(args)?;
    let mention = Mention::parse(&a.mention)
        .ok_or_else(|| ToolError::InvalidArgs("mention must be 1 to 64 characters".into()))?;
    let choose = match a.choose {
        Some(c) if c.trim().is_empty() || c.chars().count() > MAX_CHOSEN_CHARS => {
            return Err(ToolError::InvalidArgs(
                "choose must be 1 to 64 characters".into(),
            ));
        }
        c => c,
    };
    Ok((mention, a.kind, choose))
}

/// An id or a name; both fit in 64 characters.
const MAX_CHOSEN_CHARS: usize = 64;

/// Names the candidates a `choose` can be, so a model that sent something else can retry.
fn not_a_candidate(candidates: &[Node]) -> ToolError {
    if candidates.is_empty() {
        return ToolError::InvalidArgs("choose matches no candidate for this mention".into());
    }
    let listed: Vec<String> = candidates
        .iter()
        .take(MAX_LISTED)
        .map(|n| format!("\"{}\" ({})", n.id, n.name))
        .collect();
    ToolError::InvalidArgs(format!(
        "choose must be the id of one of this mention's candidates: {}",
        listed.join(", ")
    ))
}

const MAX_LISTED: usize = 5;

fn asker(who: &Assertion) -> Result<Asker, ToolError> {
    let member = who.speaker().ok_or(ToolError::Refused("agent_principal"))?;
    Ok(Asker {
        member: member.clone(),
        agent: Some(who.agent.clone()),
        conversation: who.conversation,
        space: who.space.clone(),
    })
}

fn node_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "kind": { "type": "string", "enum": ["member", "agent", "team"] },
            "id": {
                "type": "string", "minLength": 1, "maxLength": 64,
                // Some models put the name here; the schema says plainly it is the node's id.
                "description": "The `id` of a person, agent or team from directory.resolve, copied exactly. Never a name."
            }
        },
        "required": ["kind", "id"],
        "additionalProperties": false
    })
}

pub fn tools(store: Store) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(Resolve {
            id: tool_id("directory.resolve"),
            store: store.clone(),
        }),
        Arc::new(Expand {
            id: tool_id("directory.expand"),
            store,
        }),
    ]
}

pub struct Resolve {
    id: ToolId,
    store: Store,
}

pub struct Expand {
    id: ToolId,
    store: Store,
}

#[async_trait]
impl Tool for Resolve {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Find who a name means (a colleague, an agent or a team) as the person you work for means \
         it; never ask them for an id. `resolved`: use the pick, and say who you understood (\"Ana \
         in Engineering\"). `ambiguous`: ask the person once which one they mean, with the facts \
         given, and wait for their answer. `none`: say so and offer to invite them. After the \
         person says which one they mean (after `ambiguous`, or when an action answered \
         `confirm_recipient`), call this again with the same `mention` and `choose` set to that \
         candidate's `id`, then do the action."
    }
    fn effect(&self, args: &Value) -> Effect {
        // Choosing teaches the asker's own preference; anything else only reads.
        if args.get("choose").is_some_and(|c| !c.is_null()) {
            Effect::Write
        } else {
            Effect::Read
        }
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "mention": { "type": "string", "minLength": 1, "maxLength": MAX_MENTION_CHARS },
                "kind": { "type": "string", "enum": ["member", "agent", "team"] },
                "choose": {
                    "type": "string", "minLength": 1, "maxLength": MAX_CHOSEN_CHARS,
                    "description": "Only once the person has answered: the `id` of the candidate they said they mean, exactly as listed (for example \"ana-rao\")."
                }
            },
            "required": ["mention"],
            "additionalProperties": false
        })
    }
    fn grant(&self) -> GrantRule {
        // Standing: confirming who a name means needs no approval card.
        GrantRule::Builtin(settings::Name::ToolsAskMember, Standing::Always)
    }
    fn idempotent(&self) -> bool {
        true
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        resolve_args(args).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let (mention, kind, choose) = resolve_args(&args)?;
        let asker = asker(who)?;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let r = match &choose {
            Some(chosen) => match super::choose(&mut tx, &asker, &mention, kind, chosen)
                .await
                .map_err(db)?
            {
                Chosen::Resolved(r) => r,
                Chosen::NotACandidate(c) => return Err(not_a_candidate(&c)),
            },
            None => {
                let r = super::resolve(&mut tx, &asker, &mention, kind)
                    .await
                    .map_err(db)?;
                super::record(&mut tx, &asker, &mention, &r)
                    .await
                    .map_err(db)?;
                r
            }
        };
        tx.commit().await.map_err(db)?;
        Ok(for_agent(r.to_json()))
    }
}

/// What to do with a `resolved` answer, beside it: some models ask "which one?" anyway when
/// alternates are listed. The core still stops an action on a guessed pick (`confirm_recipient`).
const RESOLVED_NEXT: &str = "Act on `pick` now without asking the person which one they \
     mean, and say who you understood. If an action needs the recipient confirmed, it will \
     answer `confirm_recipient`.";

fn for_agent(mut v: Value) -> Value {
    if v["status"] == "resolved" {
        v["next"] = Value::String(RESOLVED_NEXT.into());
    }
    v
}

#[async_trait]
impl Tool for Expand {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Show who is around a person, agent or team found with directory.resolve: a person's \
         teams and agents; an agent's owner, parent, sub-agents and who it is shared with; a \
         team's members and bots. Names, roles and teams only."
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::Read
    }
    fn input_schema(&self) -> Value {
        node_schema()
    }
    fn grant(&self) -> GrantRule {
        GrantRule::Builtin(settings::Name::ToolsAskMember, Standing::Never)
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        parse::<NodeRef>(args).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let at: NodeRef = parse(&args)?;
        asker(who)?;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let v = super::expand(&mut tx, &at).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        v.ok_or(ToolError::Refused("not_found"))
    }
}
