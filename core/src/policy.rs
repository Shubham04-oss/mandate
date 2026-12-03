//! Cedar policy: turns a tool-call request into Run, Ask or Refuse.
use crate::ids::{AgentId, MemberId, TeamId, TenantId, ToolId};
use cedar_policy::{
    Authorizer, Context, Decision as CedarDecision, Entities, Entity, EntityUid, PolicySet,
    Request, RestrictedExpression, Schema, ValidationMode, Validator,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::str::FromStr;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Effect {
    Read,
    Write,
    External,
    Delete,
}

impl Effect {
    pub fn as_str(self) -> &'static str {
        match self {
            Effect::Read => "read",
            Effect::Write => "write",
            Effect::External => "external",
            Effect::Delete => "delete",
        }
    }
}

/// How far a scheduled run may act (docs/tools.md 4.5), strictest first: `min` is the strictest.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum RunMode {
    ReadOnly,
    WritesAsk,
    ReadWrite,
}

impl RunMode {
    pub fn as_str(self) -> &'static str {
        match self {
            RunMode::ReadOnly => "read_only",
            RunMode::WritesAsk => "writes_ask",
            RunMode::ReadWrite => "read_write",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Run,
    Ask,
    Refuse,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Parent {
    Member(MemberId),
    Team(TeamId),
}

#[derive(Debug, Clone)]
pub struct PolicyInput {
    pub tenant: TenantId,
    pub agent: AgentId,
    pub agent_parents: Vec<Parent>,
    pub tool: ToolId,
    pub effect: Effect,
    pub granted: bool,
    pub standing: bool,
    pub approved: bool,
    /// The speaker may not use the agent (channels.md §4): never unattended.
    pub guest: bool,
    /// An agent-principal call of a scheduled run (tools.md 4.3).
    pub scheduled: bool,
    /// The run's effective mode; `ReadWrite` for a member's turn, which it does not narrow.
    pub run_mode: RunMode,
}

#[derive(Debug, thiserror::Error)]
pub enum PolicyError {
    #[error("{}: {msg}", path.display())]
    File { path: PathBuf, msg: String },
}

#[derive(Debug, Clone)]
pub struct Policy {
    schema: Schema,
    set: PolicySet,
}

fn file_err(path: &Path, e: impl std::fmt::Display) -> PolicyError {
    PolicyError::File {
        path: path.to_owned(),
        msg: e.to_string(),
    }
}

/// Fails closed: an entry that cannot be read, or no policy file at all, is an error.
fn cedar_files(
    dir: &Path,
    entries: impl IntoIterator<Item = std::io::Result<PathBuf>>,
) -> Result<Vec<PathBuf>, PolicyError> {
    let mut paths = Vec::new();
    for e in entries {
        let p = e.map_err(|e| file_err(dir, e))?;
        if p.extension().is_some_and(|x| x == "cedar") {
            paths.push(p);
        }
    }
    if paths.is_empty() {
        return Err(file_err(dir, "no *.cedar policy files"));
    }
    paths.sort();
    Ok(paths)
}

impl Policy {
    pub fn load(dir: &Path) -> Result<Policy, PolicyError> {
        let schema_path = dir.join("schema.cedarschema");
        let src = std::fs::read_to_string(&schema_path).map_err(|e| file_err(&schema_path, e))?;
        let (schema, _) =
            Schema::from_cedarschema_str(&src).map_err(|e| file_err(&schema_path, e))?;
        let validator = Validator::new(schema.clone());

        let entries = std::fs::read_dir(dir).map_err(|e| file_err(dir, e))?;
        let paths = cedar_files(dir, entries.map(|e| e.map(|e| e.path())))?;

        let mut set = PolicySet::new();
        for path in paths {
            let src = std::fs::read_to_string(&path).map_err(|e| file_err(&path, e))?;
            let file_set = PolicySet::from_str(&src).map_err(|e| file_err(&path, e))?;
            let res = validator.validate(&file_set, ValidationMode::Strict);
            if !res.validation_passed() {
                let msgs: Vec<String> = res.validation_errors().map(|e| e.to_string()).collect();
                return Err(file_err(&path, msgs.join("; ")));
            }
            set.merge(&file_set, true).map_err(|e| file_err(&path, e))?;
        }
        Ok(Policy { schema, set })
    }

    /// Fails closed: any evaluation problem is `Refuse`.
    pub fn decide(&self, input: &PolicyInput) -> Decision {
        if self.allowed(input, "invoke") != Some(true) {
            return Decision::Refuse;
        }
        match self.allowed(input, "invoke_unattended") {
            Some(true) => Decision::Run,
            Some(false) if input.approved => Decision::Run,
            Some(false) => Decision::Ask,
            None => Decision::Refuse,
        }
    }

    /// `None` on any build or evaluation error, including diagnostics errors.
    fn allowed(&self, input: &PolicyInput, action: &str) -> Option<bool> {
        let uid = |ty: &str, id: &str| EntityUid::from_str(&format!("{ty}::{id:?}")).ok();
        let agent = uid("Agent", input.agent.as_str())?;
        let tool = uid("Tool", input.tool.as_str())?;
        let action = uid("Action", action)?;

        let mut parents = HashSet::new();
        let mut entities = vec![];
        for p in &input.agent_parents {
            let (ty, id) = match p {
                Parent::Member(m) => ("Member", m.as_str()),
                Parent::Team(t) => ("Team", t.as_str()),
            };
            let puid = uid(ty, id)?;
            entities.push(Entity::new_no_attrs(puid.clone(), HashSet::new()));
            parents.insert(puid);
        }
        entities.push(Entity::new_no_attrs(agent.clone(), parents));
        let effect = HashMap::from([(
            "effect".to_owned(),
            RestrictedExpression::new_string(input.effect.as_str().to_owned()),
        )]);
        entities.push(Entity::new(tool.clone(), effect, HashSet::new()).ok()?);
        let entities = Entities::from_entities(entities, Some(&self.schema)).ok()?;

        let context = Context::from_pairs([
            (
                "granted".to_owned(),
                RestrictedExpression::new_bool(input.granted),
            ),
            (
                "standing".to_owned(),
                RestrictedExpression::new_bool(input.standing),
            ),
            (
                "approved".to_owned(),
                RestrictedExpression::new_bool(input.approved),
            ),
            (
                "guest".to_owned(),
                RestrictedExpression::new_bool(input.guest),
            ),
            (
                "scheduled".to_owned(),
                RestrictedExpression::new_bool(input.scheduled),
            ),
            (
                "run_mode".to_owned(),
                RestrictedExpression::new_string(input.run_mode.as_str().to_owned()),
            ),
        ])
        .ok()?;
        let request = Request::new(agent, action, tool, context, Some(&self.schema)).ok()?;

        let resp = Authorizer::new().is_authorized(&request, &self.set, &entities);
        if resp.diagnostics().errors().next().is_some() {
            return None;
        }
        Some(resp.decision() == CedarDecision::Allow)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ids::*;

    fn input(granted: bool, standing: bool, approved: bool, effect: Effect) -> PolicyInput {
        PolicyInput {
            tenant: TenantId::parse("acme").unwrap(),
            agent: AgentId::parse("bot-1").unwrap(),
            agent_parents: vec![Parent::Member(MemberId::parse("ann").unwrap())],
            tool: ToolId::parse("web.read_page").unwrap(),
            effect,
            granted,
            standing,
            approved,
            guest: false,
            scheduled: false,
            run_mode: RunMode::ReadWrite,
        }
    }

    fn real() -> Policy {
        Policy::load(Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../policies"
        )))
        .unwrap()
    }

    #[test]
    fn the_strictest_run_mode_is_the_least() {
        use RunMode::*;
        assert_eq!(ReadWrite.min(WritesAsk).min(ReadWrite), WritesAsk);
        assert_eq!(
            [ReadWrite, ReadOnly, WritesAsk].iter().min(),
            Some(&ReadOnly)
        );
        for m in [ReadOnly, WritesAsk, ReadWrite] {
            assert_eq!(serde_json::to_value(m).unwrap(), m.as_str());
        }
        assert!(serde_json::from_str::<RunMode>("\"read-write\"").is_err());
    }

    #[test]
    fn decision_table() {
        use Decision::*;
        use Effect::*;
        let rows = [
            (false, false, false, Read, Refuse),
            (false, true, true, Delete, Refuse),
            (true, false, false, Read, Run),
            (true, false, false, Write, Ask),
            (true, true, false, Write, Run),
            (true, true, false, External, Ask),
            (true, true, true, External, Run),
            (true, false, true, Delete, Run),
        ];
        let p = real();
        for (g, s, a, e, want) in rows {
            assert_eq!(p.decide(&input(g, s, a, e)), want, "{g} {s} {a} {e:?}");
        }
    }

    #[test]
    fn a_guest_never_runs_unattended_but_runs_once_approved() {
        use Effect::*;
        let p = real();
        for e in [Read, Write, External, Delete] {
            let mut i = input(true, true, false, e);
            i.guest = true;
            assert_eq!(p.decide(&i), Decision::Ask, "{e:?}");
            i.approved = true;
            assert_eq!(p.decide(&i), Decision::Run, "{e:?}");
            // Refusals stay refusals.
            i.granted = false;
            assert_eq!(p.decide(&i), Decision::Refuse, "{e:?}");
        }
    }

    #[test]
    fn a_scheduled_run_is_narrowed_by_its_mode() {
        use Decision::*;
        use Effect::*;
        use RunMode::*;
        let p = real();
        // (mode, effect, decision) for a standing grant, not yet approved.
        let rows = [
            (ReadOnly, Read, Run),
            (ReadOnly, Write, Refuse),
            (ReadOnly, External, Refuse),
            (ReadOnly, Delete, Refuse),
            (WritesAsk, Read, Run),
            (WritesAsk, Write, Ask),
            (WritesAsk, External, Ask),
            (WritesAsk, Delete, Ask),
            (ReadWrite, Read, Run),
            (ReadWrite, Write, Run),
            (ReadWrite, External, Ask),
            (ReadWrite, Delete, Ask),
        ];
        for (mode, effect, want) in rows {
            let mut i = input(true, true, false, effect);
            i.scheduled = true;
            i.run_mode = mode;
            assert_eq!(p.decide(&i), want, "{mode:?} {effect:?}");
        }
        // read_write runs a Write only under a standing grant, as a member's turn does.
        let mut i = input(true, false, false, Write);
        i.scheduled = true;
        assert_eq!(p.decide(&i), Ask);
        // A member's turn is not narrowed by a mode it does not have.
        let mut i = input(true, true, false, Write);
        i.run_mode = ReadOnly;
        assert_eq!(p.decide(&i), Run);
    }

    #[test]
    fn team_parent_works() {
        let mut i = input(true, false, false, Effect::Read);
        i.agent_parents = vec![Parent::Team(TeamId::parse("ops").unwrap())];
        assert_eq!(real().decide(&i), Decision::Run);
    }

    #[test]
    fn invalid_policy_dir_fails_to_load() {
        let d = tempfile::tempdir().unwrap();
        let schema = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../policies/schema.cedarschema"
        );
        std::fs::copy(schema, d.path().join("schema.cedarschema")).unwrap();
        std::fs::write(
            d.path().join("bad.cedar"),
            "permit (principal is Agent, action, resource is Tool) when { resource.nope };",
        )
        .unwrap();
        let err = Policy::load(d.path()).unwrap_err();
        assert!(err.to_string().contains("bad.cedar"), "{err}");
    }

    #[test]
    fn dir_without_policy_files_fails_to_load() {
        let d = tempfile::tempdir().unwrap();
        let schema = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../policies/schema.cedarschema"
        );
        std::fs::copy(schema, d.path().join("schema.cedarschema")).unwrap();
        let err = Policy::load(d.path()).unwrap_err();
        assert!(err.to_string().contains("no *.cedar"), "{err}");
    }

    #[test]
    fn unreadable_dir_entry_is_an_error() {
        let d = Path::new("/p");
        let entries = vec![
            Ok(PathBuf::from("/p/a.cedar")),
            Err(std::io::Error::other("boom")),
        ];
        let err = cedar_files(d, entries).unwrap_err();
        assert!(err.to_string().contains("boom"), "{err}");
        let ok = cedar_files(
            d,
            vec![
                Ok(PathBuf::from("/p/b.cedar")),
                Ok(PathBuf::from("/p/x.txt")),
            ],
        );
        assert_eq!(ok.unwrap(), vec![PathBuf::from("/p/b.cedar")]);
    }
}
