//! The gate: the one place a tool call is decided (run, ask, or refuse), audited, failing closed.
use crate::assertion::{Assertion, Principal};
use crate::composio::{self, Access};
use crate::ids::{AgentId, MemberId, ToolId};
use crate::policy::{Decision, Effect, Parent, Policy, PolicyInput, RunMode};
use crate::schedules;
use crate::settings::{self, Creation, Switch};
use crate::store::{self, ApprovalCall, AuditEntry, GrantState, Store, StoreError, Tx};
use crate::tools::{GrantRule, Standing};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Run,
    Ask { approval: Uuid },
    Refuse { reason: &'static str },
}

fn canonical(v: &serde_json::Value, out: &mut String) {
    use serde_json::Value::*;
    match v {
        Object(m) => {
            let mut keys: Vec<_> = m.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::Value::String(k.clone()).to_string());
                out.push(':');
                canonical(&m[k], out);
            }
            out.push('}');
        }
        Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(x, out);
            }
            out.push(']');
        }
        scalar => out.push_str(&scalar.to_string()),
    }
}

/// SHA-256 of the canonical JSON (sorted keys, no whitespace).
pub fn args_hash(args: &serde_json::Value) -> [u8; 32] {
    let mut s = String::new();
    canonical(args, &mut s);
    Sha256::digest(s.as_bytes()).into()
}

/// Who a call is accounted to: the speaking member, or for a scheduled run its creator, with the
/// run and its effective mode (tools.md 4.3).
struct Caller {
    member: MemberId,
    run: Option<(Uuid, RunMode)>,
}

/// The caller of this assertion now, read in the call's transaction. An agent principal needs a
/// live run of this agent naming this conversation; a refusal carries the creator when known,
/// so it can be audited.
async fn caller(
    tx: &mut Tx,
    who: &Assertion,
    now: OffsetDateTime,
) -> Result<Result<Caller, (&'static str, Option<MemberId>)>, StoreError> {
    let run = match who.principal() {
        Some(Principal::Member(member)) => return Ok(Ok(Caller { member, run: None })),
        Some(Principal::Agent { run }) => run,
        None => return Ok(Err(("agent_principal", None))),
    };
    let live = match schedules::live_run(tx, &who.agent, run, now).await? {
        Ok(live) => live,
        Err(r) => return Ok(Err((r.reason, r.creator))),
    };
    if who.conversation.is_none() || live.conversation != who.conversation {
        return Ok(Err(("agent_principal", Some(live.creator))));
    }
    let mode = schedules::effective_mode(tx, &who.agent, live.run_mode).await?;
    Ok(Ok(Caller {
        member: live.creator,
        run: Some((run, mode)),
    }))
}

/// Whether a `Setting(name)` standing holds for this agent now; any setting but
/// `schedules.creation` never stands (fail closed).
async fn setting_stands(
    tx: &mut Tx,
    name: settings::Name,
    agent: &AgentId,
) -> Result<bool, StoreError> {
    Ok(match name {
        settings::Name::SchedulesCreation => {
            settings::schedule_creation(tx, agent).await? == Creation::Run
        }
        _ => false,
    })
}

async fn stands(
    tx: &mut Tx,
    standing: Standing,
    inherited: bool,
    agent: &AgentId,
) -> Result<bool, StoreError> {
    Ok(match standing {
        Standing::Never => false,
        Standing::Always => true,
        Standing::Inherit => inherited,
        Standing::Setting(name) => setting_stands(tx, name, agent).await?,
    })
}

/// The tool's grant under its rule (tools.md 2.1), as Cedar's `granted` and `standing`. `memo`
/// keeps the agent's Composio access for the rest of a listing.
async fn grant_state(
    tx: &mut Tx,
    agent: &AgentId,
    parents: &[Parent],
    tool: &ToolId,
    rule: &GrantRule,
    now: OffsetDateTime,
    memo: &mut Option<Access>,
) -> Result<GrantState, StoreError> {
    match rule {
        GrantRule::Composio(app) => {
            // The rule's app must be the tool's own, so a tool cannot borrow another app's grants.
            if composio::app_of(tool).as_ref() != Some(app) {
                return Ok(GrantState::default());
            }
            let access = match memo {
                Some(a) => a,
                None => memo.insert(Access::load(tx, agent, parents, now).await?),
            };
            Ok(access.grant(app, tool))
        }
        GrantRule::Own => store::live_grant(tx, agent, parents, tool, now).await,
        GrantRule::Via(named, standing) => {
            let via = store::live_grant(tx, agent, parents, named, now).await?;
            let standing = via.granted && stands(tx, *standing, via.standing, agent).await?;
            Ok(GrantState {
                granted: via.granted,
                standing,
            })
        }
        GrantRule::Builtin(setting, standing) => {
            let row = store::live_grant(tx, agent, parents, tool, now).await?;
            let on = settings::switch(tx, *setting, &settings::At::default()).await? == Switch::On;
            let builtin = on && stands(tx, *standing, false, agent).await?;
            Ok(GrantState {
                granted: on || row.granted,
                standing: builtin || row.standing,
            })
        }
    }
}

/// Who is asking, read once per call or listing: the agent's parents and whether the speaker is
/// a guest. `Err` is a refusal of every tool, with the parents known so far.
struct Subject {
    parents: Vec<Parent>,
    guest: bool,
}

async fn subject(
    tx: &mut Tx,
    who: &Assertion,
    caller: &Caller,
) -> Result<Result<Subject, (&'static str, Vec<Parent>)>, StoreError> {
    let Some(parents) = store::agent_parents(tx, &who.agent).await? else {
        return Ok(Err(("unknown_agent", vec![])));
    };
    let member = &caller.member;
    // A run's creator was checked by `caller`; a run is never a guest.
    let guest = caller.run.is_none() && !store::may_use_agent(tx, member, &who.agent).await?;
    if guest {
        // A guest is a member of this org speaking in a channel space; anywhere else (the web, a
        // direct client) someone who may not use the agent is refused as before.
        let Some(space) = &who.space else {
            return Ok(Err(("not_member", parents)));
        };
        if !store::is_member(tx, member).await? {
            return Ok(Err(("not_member", parents)));
        }
        if store::guests_refused(tx, space).await? {
            return Ok(Err(("guest_refused", parents)));
        }
    }
    Ok(Ok(Subject { parents, guest }))
}

/// Everything the audit row needs, decided inside the transaction, for the accountable member.
#[allow(clippy::too_many_arguments)]
async fn decide(
    tx: &mut Tx,
    policy: &Policy,
    who: &Assertion,
    caller: &Caller,
    subject: &Result<Subject, (&'static str, Vec<Parent>)>,
    tool: &ToolId,
    rule: &GrantRule,
    effect: Effect,
    now: OffsetDateTime,
    memo: &mut Option<Access>,
) -> Result<(Decision, Option<&'static str>, PolicyInput), StoreError> {
    let (scheduled, run_mode) = match caller.run {
        Some((_, mode)) => (true, mode),
        // A member's turn is not narrowed by a mode it does not have.
        None => (false, RunMode::ReadWrite),
    };
    let input = |parents, granted, standing, guest| PolicyInput {
        tenant: who.tenant.clone(),
        agent: who.agent.clone(),
        agent_parents: parents,
        tool: tool.clone(),
        effect,
        granted,
        standing,
        approved: false,
        guest,
        scheduled,
        run_mode,
    };
    let s = match subject {
        Ok(s) => s,
        Err((reason, parents)) => {
            return Ok((
                Decision::Refuse,
                Some(*reason),
                input(parents.clone(), false, false, false),
            ));
        }
    };
    let g = grant_state(tx, &who.agent, &s.parents, tool, rule, now, memo).await?;
    let input = input(s.parents.clone(), g.granted, g.standing, s.guest);
    let d = policy.decide(&input);
    let reason = match (d, scheduled, g.granted) {
        (Decision::Refuse, true, true) => Some("run_mode"),
        (Decision::Refuse, ..) => Some("no_grant"),
        _ => None,
    };
    Ok((d, reason, input))
}

/// The approval call this caller's call would ask for or spend.
fn call<'a>(
    who: &'a Assertion,
    member: &'a MemberId,
    tool: &'a ToolId,
    args: &'a serde_json::Value,
) -> ApprovalCall<'a> {
    ApprovalCall {
        agent: &who.agent,
        member,
        tool,
        args,
        conversation: who.conversation,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_in_tx(
    tx: &mut Tx,
    policy: &Policy,
    who: &Assertion,
    tool: &ToolId,
    rule: &GrantRule,
    effect: Effect,
    args: &serde_json::Value,
    now: OffsetDateTime,
) -> Result<Outcome, StoreError> {
    let hash = args_hash(args);
    let c = match caller(tx, who, now).await? {
        Ok(c) => c,
        Err((reason, creator)) => {
            // ponytail: a run nobody can be accounted for (unknown, another agent's) is refused
            // unaudited; audit rows need a member.
            if let (Some(creator), Some(Principal::Agent { run })) = (creator, who.principal()) {
                let row = Row {
                    member: &creator,
                    run: Some(run),
                    decision: "refuse",
                    reason: Some(reason.to_owned()),
                    approval: None,
                };
                audit(tx, who, tool, hash, row).await?;
            }
            return Ok(Outcome::Refuse { reason });
        }
    };
    let run = c.run.map(|(r, _)| r);
    let member = &c.member;
    let subject = subject(tx, who, &c).await?;
    let (mut d, reason, mut input) = decide(
        tx, policy, who, &c, &subject, tool, rule, effect, now, &mut None,
    )
    .await?;
    let mut spent = None;
    if d == Decision::Ask {
        // Spent in this transaction, so the run and the spend commit together or not at all.
        let call = call(who, member, tool, args);
        spent = store::consume_approval_as(tx, &call, run, now).await?;
        if spent.is_some() {
            input.approved = true;
            d = policy.decide(&input);
        }
    }
    // The approval this row is about: the one a run spent and who gave it, or the one an ask opened.
    let mut approval = spent.map(|(id, by)| (id, Some(by)));
    let (outcome, decision) = match d {
        Decision::Run => (Outcome::Run, "run"),
        Decision::Ask => {
            let call = call(who, member, tool, args);
            let id = store::request_approval_as(tx, &call, run, now).await?;
            approval = Some((id, None));
            (Outcome::Ask { approval: id }, "ask")
        }
        Decision::Refuse => (
            Outcome::Refuse {
                reason: reason.unwrap_or("no_grant"),
            },
            "refuse",
        ),
    };
    let reason = match outcome {
        Outcome::Refuse { reason } => Some(reason.to_owned()),
        _ => None,
    };
    let row = Row {
        member,
        run,
        decision,
        reason,
        approval,
    };
    audit(tx, who, tool, hash, row).await?;
    Ok(outcome)
}

/// One audit row's own fields.
struct Row<'a> {
    member: &'a MemberId,
    run: Option<Uuid>,
    decision: &'a str,
    reason: Option<String>,
    approval: Option<(Uuid, Option<MemberId>)>,
}

async fn audit(
    tx: &mut Tx,
    who: &Assertion,
    tool: &ToolId,
    args_hash: [u8; 32],
    row: Row<'_>,
) -> Result<(), StoreError> {
    let (approval_id, approved_by) = row.approval.unzip();
    let approved_by = approved_by.flatten();
    let e = AuditEntry {
        agent: who.agent.clone(),
        member: row.member.clone(),
        tool: tool.clone(),
        args_hash,
        decision: row.decision.to_owned(),
        reason: row.reason,
        approval_id,
        approved_by,
    };
    store::audit_as(tx, &e, who.space.as_ref(), row.run).await
}

/// Decides one call of a tool granted only by `grants` rows (`GrantRule::Own`).
pub async fn authorize(
    store: &Store,
    policy: &Policy,
    who: &Assertion,
    tool: &ToolId,
    effect: Effect,
    args: &serde_json::Value,
    now: OffsetDateTime,
) -> Outcome {
    authorize_tool(store, policy, who, tool, &GrantRule::Own, effect, args, now).await
}

/// Decides one call under the tool's grant rule. Any failure is a refusal.
#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "gate.authorize", skip_all, fields(tool = %tool))]
pub async fn authorize_tool(
    store: &Store,
    policy: &Policy,
    who: &Assertion,
    tool: &ToolId,
    rule: &GrantRule,
    effect: Effect,
    args: &serde_json::Value,
    now: OffsetDateTime,
) -> Outcome {
    let hash = args_hash(args);
    let attempt = async {
        let mut tx = store.begin(&who.tenant).await?;
        let out = run_in_tx(&mut tx, policy, who, tool, rule, effect, args, now).await?;
        tx.commit().await?;
        Ok::<_, StoreError>(out)
    }
    .await;
    match attempt {
        Ok(out) => out,
        Err(_) => {
            // Best effort: the database may be the thing that failed.
            let _ = async {
                // ponytail: an agent principal's internal failure is unaudited (its creator is
                // read from the database that failed).
                let Some(member) = who.speaker() else {
                    return Ok(());
                };
                let mut tx = store.begin(&who.tenant).await?;
                let row = Row {
                    member,
                    run: None,
                    decision: "refuse",
                    reason: Some("internal".into()),
                    approval: None,
                };
                audit(&mut tx, who, tool, hash, row).await?;
                tx.commit().await?;
                Ok::<_, StoreError>(())
            }
            .await;
            Outcome::Refuse { reason: "internal" }
        }
    }
}

/// What the agent may see of tools granted only by `grants` rows.
pub async fn list(
    store: &Store,
    policy: &Policy,
    who: &Assertion,
    catalog: &[(ToolId, Effect)],
    now: OffsetDateTime,
) -> Vec<(ToolId, Decision)> {
    let catalog: Vec<_> = catalog
        .iter()
        .map(|(t, e)| (t.clone(), *e, GrantRule::Own))
        .collect();
    list_tools(store, policy, who, &catalog, now).await
}

/// What the agent may see: every cataloged tool not refused, each under its grant rule.
/// Read-only, so no audit and no approvals.
pub async fn list_tools(
    store: &Store,
    policy: &Policy,
    who: &Assertion,
    catalog: &[(ToolId, Effect, GrantRule)],
    now: OffsetDateTime,
) -> Vec<(ToolId, Decision)> {
    let Ok(mut tx) = store.begin(&who.tenant).await else {
        return vec![];
    };
    // A run that may not act is listed nothing, as every call of it is refused.
    let Ok(Ok(c)) = caller(&mut tx, who, now).await else {
        return vec![];
    };
    // Read once for the whole listing; a refusal of the subject refuses every tool.
    let Ok(subject) = subject(&mut tx, who, &c).await else {
        return vec![];
    };
    if subject.is_err() {
        return vec![];
    }
    let mut memo = None;
    let mut out = Vec::new();
    for (tool, effect, rule) in catalog {
        match decide(
            &mut tx, policy, who, &c, &subject, tool, rule, *effect, now, &mut memo,
        )
        .await
        {
            Ok((Decision::Refuse, ..)) | Err(_) => {}
            Ok((d, ..)) => out.push((tool.clone(), d)),
        }
    }
    out
}
