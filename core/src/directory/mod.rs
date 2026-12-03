//! The identity resolver (ORY-110, docs/superpowers/specs/2026-11-30-identity-resolver-design.md):
//! the node a name means to the person asking, teams first, deciding rather than asking. It
//! decides who a name means, never access: the gate still decides every call.
pub mod teams;
mod tool;

pub use tool::tools;

use crate::events::{self, Event, Role};
use crate::ids::{AgentId, IdError, MemberId, SpaceId, TeamId};
use crate::store::{StoreError, Tx};
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use teams::Team;
use tracing::field::Empty;
use uuid::Uuid;

pub const MAX_MENTION_CHARS: usize = 64;
/// Hand-tuned weights inside a tier (design 4.2); learned weights come later.
const CONFIRMED: f64 = 100.0;
const SAME_THREAD: f64 = 40.0;
const SAME_SPACE: f64 = 20.0;
const COLLAB_UNIT: f64 = 10.0;
const COLLAB_MAX: f64 = 30.0;
/// How far ahead of the next the top must be to be picked without asking (design 4.3).
const MARGIN: f64 = 25.0;
/// A tenant's graph is small; this only bounds a pathological one-letter mention.
const MAX_NAMED: i64 = 500;
const MAX_ASKED: usize = 5;
const MAX_ALTERNATES: usize = 4;
const MAX_SEARCHED: usize = 20;

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Member,
    Agent,
    Team,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Member => "member",
            Kind::Agent => "agent",
            Kind::Team => "team",
        }
    }

    fn parse(s: &str) -> Option<Kind> {
        [Kind::Member, Kind::Agent, Kind::Team]
            .into_iter()
            .find(|k| k.as_str() == s)
    }
}

/// A node by its stable id, validated as an id of its kind.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NodeRef {
    pub kind: Kind,
    pub id: String,
}

impl NodeRef {
    pub fn parse(kind: Kind, id: &str) -> Result<NodeRef, IdError> {
        let id = match kind {
            Kind::Member => MemberId::parse(id)?.as_str().to_owned(),
            Kind::Agent => AgentId::parse(id)?.as_str().to_owned(),
            Kind::Team => TeamId::parse(id)?.as_str().to_owned(),
        };
        Ok(NodeRef { kind, id })
    }
}

impl<'de> Deserialize<'de> for NodeRef {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Raw {
            kind: Kind,
            id: String,
        }
        let r = Raw::deserialize(d)?;
        NodeRef::parse(r.kind, &r.id).map_err(serde::de::Error::custom)
    }
}

/// What someone typed for a person, agent or team: trimmed, lowercased, whitespace collapsed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mention(String);

impl Mention {
    /// `None` for an empty mention, one over 64 characters, or one with a control character
    /// other than whitespace.
    pub fn parse(s: &str) -> Option<Mention> {
        if s.chars().count() > MAX_MENTION_CHARS
            || s.chars().any(|c| c.is_control() && !c.is_whitespace())
        {
            return None;
        }
        let label = s
            .split_whitespace()
            .map(str::to_lowercase)
            .collect::<Vec<_>>()
            .join(" ");
        (!label.is_empty()).then_some(Mention(label))
    }

    pub fn label(&self) -> &str {
        &self.0
    }

    fn tokens(&self) -> impl Iterator<Item = &str> {
        self.0.split(' ')
    }

    /// `member:ana` names a node by id.
    fn by_id(&self) -> Option<NodeRef> {
        let (kind, id) = self.0.split_once(':')?;
        NodeRef::parse(Kind::parse(kind)?, id).ok()
    }
}

/// How a name matches a mention; exact beats prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Match {
    Prefix,
    Exact,
}

/// Every token of the mention is a prefix of a different word of the name ("ana s" in "Ana
/// Shah"); exact when each is a whole word.
fn matches(name: &str, mention: &Mention) -> Option<Match> {
    let mut words: Vec<Option<String>> = name
        .split_whitespace()
        .map(|w| Some(w.to_lowercase()))
        .collect();
    // Longest first: a shorter token fits every word a longer one fits, or none of them, so no
    // token's first fit can leave a later token without a word.
    let mut tokens: Vec<&str> = mention.tokens().collect();
    tokens.sort_by_key(|t| std::cmp::Reverse(t.len()));
    let mut exact = true;
    for token in tokens {
        let whole = words.iter().position(|w| w.as_deref() == Some(token));
        let i = match whole {
            Some(i) => i,
            None => {
                exact = false;
                words
                    .iter()
                    .position(|w| w.as_deref().is_some_and(|w| w.starts_with(token)))?
            }
        };
        words[i] = None;
    }
    Some(if exact { Match::Exact } else { Match::Prefix })
}

/// Who is asking, from the verified assertion or session, never from arguments.
#[derive(Debug, Clone)]
pub struct Asker {
    pub member: MemberId,
    pub agent: Option<AgentId>,
    pub conversation: Option<Uuid>,
    pub space: Option<SpaceId>,
}

impl Asker {
    /// A signed-in member on the web: no agent, conversation or space.
    pub fn member(member: MemberId) -> Asker {
        Asker {
            member,
            agent: None,
            conversation: None,
            space: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Owner {
    pub kind: Kind,
    pub id: String,
    pub name: String,
}

/// A node as every caller sees it (decision 3): ids, names, an org role and teams for a member,
/// kind and owner for an agent. Never an email, a WorkOS id or a channel account.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Node {
    pub kind: Kind,
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub teams: Option<Vec<Team>>,
    /// `personal` or `team`, for an agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<Owner>,
    /// The character an agent is drawn as (ORY-234), once someone picked one; display only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
}

impl Node {
    fn is_same(&self, other: &Node) -> bool {
        self.kind == other.kind && self.id == other.id
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Confidence {
    /// Named by id, or the only match in the org.
    Exact,
    /// This asker confirmed this pick for this mention.
    High,
    /// Picked without asking over other matches: an action on it confirms the recipient first.
    Medium,
}

impl Confidence {
    fn as_str(self) -> &'static str {
        match self {
            Confidence::Exact => "exact",
            Confidence::High => "high",
            Confidence::Medium => "medium",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Resolution {
    Resolved {
        // Boxed: a node is large, and the other variants hold none.
        pick: Box<Node>,
        confidence: Confidence,
        alternates: Vec<Node>,
    },
    /// A true tie: ask once, with these.
    Ambiguous {
        candidates: Vec<Node>,
    },
    None,
}

impl Resolution {
    pub fn to_json(&self) -> Value {
        match self {
            Resolution::Resolved {
                pick,
                confidence,
                alternates,
            } => json!({
                "status": "resolved",
                "pick": pick,
                "confidence": confidence,
                "alternates": alternates,
            }),
            Resolution::Ambiguous { candidates } => {
                json!({ "status": "ambiguous", "candidates": candidates })
            }
            Resolution::None => json!({ "status": "none" }),
        }
    }

    fn outcome(&self) -> &'static str {
        match self {
            Resolution::Resolved { .. } => "resolved",
            Resolution::Ambiguous { .. } => "ambiguous",
            Resolution::None => "none",
        }
    }
}

const TENANT: &str = "current_setting('mandate.tenant', true)";

/// LIKE's wildcards and escape match themselves.
fn like_escape(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// A node's name as people see it: an agent nobody named is "Atlas" (`agents::display_name`),
/// so searching and resolving find it by that name.
fn shown() -> String {
    use crate::api::agents::{DEFAULT_NAME, PLACEHOLDER_NAME};
    format!(
        "(case when n.kind = 'agent' and (btrim(n.name) = '' or n.name = '{PLACEHOLDER_NAME}') \
         then '{DEFAULT_NAME}' else n.name end)"
    )
}

/// Visible nodes whose name has a word starting with the mention's first token: never the asker,
/// never a disabled agent, only this tenant (RLS and the filter both).
async fn named(
    tx: &mut Tx,
    mention: &Mention,
    kind: Option<Kind>,
    asker: &MemberId,
) -> Result<Vec<(Kind, String, String)>, StoreError> {
    let first = mention.tokens().next().unwrap_or_default();
    let shown = shown();
    // The asker's own agents first, so many "Atlas" agents never push theirs past the cap.
    let rows: Vec<(String, String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select n.kind, n.id, {shown} from directory_nodes n \
         left join agents g on n.kind = 'agent' and g.tenant_id = n.tenant_id and g.id = n.id \
         where n.tenant_id = {TENANT} and ($1::text is null or n.kind = $1) \
         and (' ' || lower({shown})) like $2 escape '\\' \
         and not (n.kind = 'member' and n.id = $3) \
         and (n.kind <> 'agent' or coalesce(not g.disabled, false)) \
         order by coalesce(g.owner_member = $3, false) desc, n.kind, n.id limit {MAX_NAMED}"
    )))
    .bind(kind.map(Kind::as_str))
    .bind(format!("% {}%", like_escape(first)))
    .bind(asker.as_str())
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(k, id, name)| Some((Kind::parse(&k)?, id, name)))
        .collect())
}

/// Visible nodes of one kind by id, as `(id, name)`.
async fn visible(
    tx: &mut Tx,
    kind: Kind,
    ids: &[String],
) -> Result<Vec<(String, String)>, StoreError> {
    let shown = shown();
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select n.id, {shown} from directory_nodes n \
         left join agents g on n.kind = 'agent' and g.tenant_id = n.tenant_id and g.id = n.id \
         where n.tenant_id = {TENANT} and n.kind = $1 and n.id = any($2) \
         and (n.kind <> 'agent' or coalesce(not g.disabled, false)) order by 2, n.id"
    )))
    .bind(kind.as_str())
    .bind(ids)
    .fetch_all(&mut **tx)
    .await?)
}

/// Display names of nodes of one kind, visible or not (an agent's owner).
async fn names(
    tx: &mut Tx,
    kind: Kind,
    ids: &[String],
) -> Result<BTreeMap<String, String>, StoreError> {
    let rows: Vec<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select id, name from directory_nodes where tenant_id = {TENANT} and kind = $1 and id = any($2)"
    )))
    .bind(kind.as_str())
    .bind(ids)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows.into_iter().collect())
}

/// An agent's id, kind, owning member or team, and picked avatar.
type AgentFacts = (
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// The facts callers see for `(id, name)` rows of one kind, in the given order.
async fn facts(
    tx: &mut Tx,
    kind: Kind,
    rows: Vec<(String, String)>,
) -> Result<Vec<Node>, StoreError> {
    let ids: Vec<String> = rows.iter().map(|r| r.0.clone()).collect();
    let node = |id: String, name: String| Node {
        kind,
        id,
        name,
        role: None,
        teams: None,
        agent_kind: None,
        owner: None,
        avatar: None,
    };
    match kind {
        Kind::Team => Ok(rows.into_iter().map(|(id, name)| node(id, name)).collect()),
        Kind::Member => {
            let roles: BTreeMap<String, String> =
                sqlx::query_as::<_, (String, String)>(sqlx::AssertSqlSafe(format!(
                    "select id, role from members where tenant_id = {TENANT} and id = any($1)"
                )))
                .bind(&ids)
                .fetch_all(&mut **tx)
                .await?
                .into_iter()
                .collect();
            let mut teams = teams::teams_of(tx, &ids).await?;
            Ok(rows
                .into_iter()
                .map(|(id, name)| Node {
                    role: Some(
                        Role::from_workos(roles.get(&id).map_or("", String::as_str)).as_str(),
                    ),
                    teams: Some(teams.remove(&id).unwrap_or_default()),
                    ..node(id, name)
                })
                .collect())
        }
        Kind::Agent => {
            let agents: Vec<AgentFacts> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                "select id, kind, owner_member, owner_team, avatar from agents \
                     where tenant_id = {TENANT} and id = any($1)"
            )))
            .bind(&ids)
            .fetch_all(&mut **tx)
            .await?;
            let owner_members: Vec<String> = agents.iter().filter_map(|a| a.2.clone()).collect();
            let owner_teams: Vec<String> = agents.iter().filter_map(|a| a.3.clone()).collect();
            let member_names = names(tx, Kind::Member, &owner_members).await?;
            let team_names = names(tx, Kind::Team, &owner_teams).await?;
            let by_id: BTreeMap<&str, _> = agents.iter().map(|a| (a.0.as_str(), a)).collect();
            Ok(rows
                .into_iter()
                .map(|(id, name)| {
                    let a = by_id.get(id.as_str());
                    let owner = a.and_then(|(_, _, m, t, _)| match (m, t) {
                        (Some(m), _) => Some(Owner {
                            kind: Kind::Member,
                            name: member_names.get(m).cloned().unwrap_or_default(),
                            id: m.clone(),
                        }),
                        (None, Some(t)) => Some(Owner {
                            kind: Kind::Team,
                            name: team_names.get(t).cloned().unwrap_or_default(),
                            id: t.clone(),
                        }),
                        (None, None) => None,
                    });
                    Node {
                        agent_kind: a.map(|a| a.1.clone()),
                        avatar: a.and_then(|a| a.4.clone()),
                        owner,
                        ..node(id, name)
                    }
                })
                .collect())
        }
    }
}

/// Visible nodes with their facts, grouped by kind.
async fn load(tx: &mut Tx, refs: Vec<(Kind, String, String)>) -> Result<Vec<Node>, StoreError> {
    let mut by_kind: BTreeMap<Kind, Vec<(String, String)>> = BTreeMap::new();
    for (kind, id, name) in refs {
        by_kind.entry(kind).or_default().push((id, name));
    }
    let mut out = Vec::new();
    for (kind, rows) in by_kind {
        out.extend(facts(tx, kind, rows).await?);
    }
    Ok(out)
}

async fn load_ids(tx: &mut Tx, kind: Kind, ids: &[String]) -> Result<Vec<Node>, StoreError> {
    let rows = visible(tx, kind, ids).await?;
    facts(tx, kind, rows).await
}

struct Candidate {
    node: Node,
    /// How its name matched; only a whole-word match can be exact.
    quality: Match,
    tier: u8,
    score: f64,
    confirmed: bool,
}

/// Best first: tier, then score, then name and id so results are stable.
fn order(a: &Candidate, b: &Candidate) -> Ordering {
    a.tier
        .cmp(&b.tier)
        .then(b.score.partial_cmp(&a.score).unwrap_or(Ordering::Equal))
        .then_with(|| a.node.name.cmp(&b.node.name))
        .then_with(|| a.node.kind.cmp(&b.node.kind))
        .then_with(|| a.node.id.cmp(&b.node.id))
}

/// Members among `persons` who spoke in this conversation, in this space lately, and how much
/// each recently worked with the asker (design 4.2), as one score each.
async fn signals(
    tx: &mut Tx,
    asker: &Asker,
    persons: &[String],
) -> Result<BTreeMap<String, f64>, StoreError> {
    let mut score: BTreeMap<String, f64> = BTreeMap::new();
    if persons.is_empty() {
        return Ok(score);
    }
    if let Some(c) = asker.conversation {
        let here: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "select distinct member from conversation_turns \
             where tenant_id = {TENANT} and conversation = $1 and member = any($2)"
        )))
        .bind(c)
        .bind(persons)
        .fetch_all(&mut **tx)
        .await?;
        for m in here {
            *score.entry(m).or_default() += SAME_THREAD;
        }
    }
    if let Some(space) = &asker.space {
        let near: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "select distinct t.member from conversation_turns t \
             join conversations c on c.tenant_id = t.tenant_id and c.id = t.conversation \
             where t.tenant_id = {TENANT} and c.space = $1 and t.member = any($2) \
             and t.started_at > now() - interval '7 days'"
        )))
        .bind(space.as_str())
        .bind(persons)
        .fetch_all(&mut **tx)
        .await?;
        for m in near {
            *score.entry(m).or_default() += SAME_SPACE;
        }
    }
    // Each ask, approval and shared conversation counts 1, halving every 14 days, for 60 days.
    let worked: Vec<(String, f64)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select other, sum(power(0.5::float8, (extract(epoch from now() - at) / 1209600)::float8)) \
         from ( \
           select r.target as other, p.created_at as at from pending_items p \
             join member_requests r on r.tenant_id = p.tenant_id and r.id = p.id \
             where p.tenant_id = {TENANT} and p.requested_by = $1 and r.target = any($2) \
           union all select p.requested_by, p.created_at from pending_items p \
             join member_requests r on r.tenant_id = p.tenant_id and r.id = p.id \
             where p.tenant_id = {TENANT} and r.target = $1 and p.requested_by = any($2) \
           union all select approved_by, approved_at from approvals \
             where tenant_id = {TENANT} and requested_by = $1 and approved_by = any($2) \
           union all select requested_by, approved_at from approvals \
             where tenant_id = {TENANT} and approved_by = $1 and requested_by = any($2) \
           union all select o.member, max(o.started_at) from conversation_turns me \
             join conversation_turns o on o.tenant_id = me.tenant_id and o.conversation = me.conversation \
             where me.tenant_id = {TENANT} and me.member = $1 and o.member = any($2) \
             group by o.conversation, o.member \
         ) x where at > now() - interval '60 days' group by other"
    )))
    .bind(asker.member.as_str())
    .bind(persons)
    .fetch_all(&mut **tx)
    .await?;
    for (m, n) in worked {
        *score.entry(m).or_default() += (COLLAB_UNIT * n).min(COLLAB_MAX);
    }
    Ok(score)
}

/// This asker's confirmed pick for this mention, if any.
async fn confirmed_pick(
    tx: &mut Tx,
    asker: &MemberId,
    mention: &Mention,
) -> Result<Option<NodeRef>, StoreError> {
    let row: Option<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select dst_kind, dst_id from directory_edges where tenant_id = {TENANT} \
         and kind = 'confirmed' and src_kind = 'member' and src_id = $1 and label = $2"
    )))
    .bind(asker.as_str())
    .bind(mention.label())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.and_then(|(k, id)| NodeRef::parse(Kind::parse(&k)?, &id).ok()))
}

/// Every visible match, best first (design 4). `strict` keeps only the best match quality, as
/// resolving does; search keeps prefix matches too.
async fn rank(
    tx: &mut Tx,
    asker: &Asker,
    mention: &Mention,
    kind: Option<Kind>,
    strict: bool,
) -> Result<Vec<Candidate>, StoreError> {
    let mut found: Vec<(Match, (Kind, String, String))> = named(tx, mention, kind, &asker.member)
        .await?
        .into_iter()
        .filter_map(|r| Some((matches(&r.2, mention)?, r)))
        .collect();
    // Read before the strict filter: a learned pick stays whatever its match quality.
    let confirmed = confirmed_pick(tx, &asker.member, mention).await?;
    let is_confirmed = |k: Kind, id: &str| {
        confirmed
            .as_ref()
            .is_some_and(|c| c.kind == k && c.id == id)
    };
    if strict && let Some(best) = found.iter().map(|f| f.0).max() {
        found.retain(|(q, (k, id, _))| *q == best || is_confirmed(*k, id));
    }
    let quality: BTreeMap<(Kind, String), Match> = found
        .iter()
        .map(|(q, (k, id, _))| ((*k, id.clone()), *q))
        .collect();
    let nodes = load(tx, found.into_iter().map(|f| f.1).collect()).await?;
    if nodes.is_empty() {
        return Ok(vec![]);
    }
    // Whose teams and signals count: the member, or a personal agent's owner.
    let person = |n: &Node| -> Option<String> {
        match (n.kind, &n.owner) {
            (Kind::Member, _) => Some(n.id.clone()),
            (Kind::Agent, Some(o)) if o.kind == Kind::Member => Some(o.id.clone()),
            _ => None,
        }
    };
    let mut persons: Vec<String> = nodes.iter().filter_map(person).collect();
    persons.sort();
    persons.dedup();
    let mut lookup = persons.clone();
    lookup.push(asker.member.as_str().to_owned());
    let memberships = teams::teams_of(tx, &lookup).await?;
    let team_ids = |m: &str| -> Vec<String> {
        memberships
            .get(m)
            .map(|ts| ts.iter().map(|t| t.id.clone()).collect())
            .unwrap_or_default()
    };
    let mine: BTreeSet<String> = team_ids(asker.member.as_str()).into_iter().collect();
    let mine_list: Vec<String> = mine.iter().cloned().collect();
    let linked = teams::linked_teams(tx, &mine_list).await?;
    let tier = |teams: &[String]| -> u8 {
        if teams.iter().any(|t| mine.contains(t)) {
            0
        } else if teams.iter().any(|t| linked.contains(t)) {
            1
        } else {
            2
        }
    };
    let weights = signals(tx, asker, &persons).await?;
    let mut ranked: Vec<Candidate> = nodes
        .into_iter()
        .map(|node| {
            let is_confirmed = is_confirmed(node.kind, &node.id);
            let base = match (node.kind, &node.owner, person(&node)) {
                (Kind::Team, _, _) => tier(std::slice::from_ref(&node.id)),
                (Kind::Agent, Some(o), _) if o.kind == Kind::Team => {
                    tier(std::slice::from_ref(&o.id))
                }
                (Kind::Agent, Some(o), _) if o.id == asker.member.as_str() => 0,
                (_, _, Some(p)) => tier(&team_ids(&p)),
                _ => 2,
            };
            let signal = person(&node)
                .and_then(|p| weights.get(&p).copied())
                .unwrap_or(0.0);
            Candidate {
                quality: quality
                    .get(&(node.kind, node.id.clone()))
                    .copied()
                    .unwrap_or(Match::Prefix),
                // The asker said who they mean: that outranks any team.
                tier: if is_confirmed { 0 } else { base },
                score: signal + if is_confirmed { CONFIRMED } else { 0.0 },
                confirmed: is_confirmed,
                node,
            }
        })
        .collect();
    ranked.sort_by(order);
    Ok(ranked)
}

/// Decide, don't ask (design 4.3).
fn decide(ranked: Vec<Candidate>) -> Resolution {
    let Some(top) = ranked.first() else {
        return Resolution::None;
    };
    let others = |pick: &Candidate| -> Vec<Node> {
        ranked
            .iter()
            .filter(|c| !c.node.is_same(&pick.node))
            .take(MAX_ALTERNATES)
            .map(|c| c.node.clone())
            .collect()
    };
    // The asker said who they mean: no signal of anyone else's outweighs that.
    if let Some(c) = ranked.iter().find(|c| c.confirmed) {
        return Resolution::Resolved {
            pick: Box::new(c.node.clone()),
            confidence: Confidence::High,
            alternates: others(c),
        };
    }
    if ranked.len() == 1 {
        // Only a whole-word match is exact; "Ana" for "Anastasia" is a guess.
        let confidence = if top.quality == Match::Exact {
            Confidence::Exact
        } else {
            Confidence::Medium
        };
        return Resolution::Resolved {
            pick: Box::new(top.node.clone()),
            confidence,
            alternates: vec![],
        };
    }
    let close: Vec<&Candidate> = ranked
        .iter()
        .take_while(|c| c.tier == top.tier && top.score - c.score < MARGIN)
        .collect();
    if close.len() > 1 {
        return Resolution::Ambiguous {
            candidates: close
                .iter()
                .take(MAX_ASKED)
                .map(|c| c.node.clone())
                .collect(),
        };
    }
    Resolution::Resolved {
        pick: Box::new(top.node.clone()),
        confidence: Confidence::Medium,
        alternates: others(top),
    }
}

/// The node `mention` means to `asker`, or a question, or nobody. Writes nothing.
#[tracing::instrument(
    name = "directory.resolve",
    skip_all,
    fields(outcome = Empty, confidence = Empty, candidates = Empty)
)]
pub async fn resolve(
    tx: &mut Tx,
    asker: &Asker,
    mention: &Mention,
    kind: Option<Kind>,
) -> Result<Resolution, StoreError> {
    let r = match mention.by_id() {
        Some(r) if kind.is_none_or(|k| k == r.kind) => {
            match load_ids(tx, r.kind, &[r.id]).await?.pop() {
                Some(pick) => Resolution::Resolved {
                    pick: Box::new(pick),
                    confidence: Confidence::Exact,
                    alternates: vec![],
                },
                None => Resolution::None,
            }
        }
        _ => {
            let ranked = rank(tx, asker, mention, kind, true).await?;
            tracing::Span::current().record("candidates", ranked.len());
            decide(ranked)
        }
    };
    let span = tracing::Span::current();
    span.record("outcome", r.outcome());
    if let Resolution::Resolved { confidence, .. } = &r {
        span.record("confidence", confidence.as_str());
    }
    Ok(r)
}

/// Up to 20 matches for a search box or picker, best first; never asks.
pub async fn search(
    tx: &mut Tx,
    asker: &Asker,
    mention: &Mention,
    kind: Option<Kind>,
) -> Result<Vec<Node>, StoreError> {
    Ok(rank(tx, asker, mention, kind, false)
        .await?
        .into_iter()
        .take(MAX_SEARCHED)
        .map(|c| c.node)
        .collect())
}

/// Records what an agent was given (design 4.4): a medium pick, so an action on it confirms the
/// recipient first. A pick named exactly or confirmed settles the asker's open picks of that node
/// in this conversation.
pub async fn record(
    tx: &mut Tx,
    asker: &Asker,
    mention: &Mention,
    r: &Resolution,
) -> Result<(), StoreError> {
    let (
        Resolution::Resolved {
            pick, confidence, ..
        },
        Some(agent),
    ) = (r, &asker.agent)
    else {
        return Ok(());
    };
    if *confidence != Confidence::Medium {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "update directory_picks set confirmed_at = now() where tenant_id = {TENANT} \
             and asker = $1 and conversation is not distinct from $2 and picked_kind = $3 \
             and picked_id = $4 and confirmed_at is null"
        )))
        .bind(asker.member.as_str())
        .bind(asker.conversation)
        .bind(pick.kind.as_str())
        .bind(&pick.id)
        .execute(&mut **tx)
        .await?;
        return Ok(());
    }
    // Picks matter for a day; older ones of this asker go as new ones come.
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "delete from directory_picks where tenant_id = {TENANT} and asker = $1 \
         and created_at < now() - interval '1 day'"
    )))
    .bind(asker.member.as_str())
    .execute(&mut **tx)
    .await?;
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "insert into directory_picks (tenant_id, id, asker, agent, conversation, label, picked_kind, picked_id) \
         values ({TENANT}, $1, $2, $3, $4, $5, $6, $7)"
    )))
    .bind(Uuid::new_v4())
    .bind(asker.member.as_str())
    .bind(agent.as_str())
    .bind(asker.conversation)
    .bind(mention.label())
    .bind(pick.kind.as_str())
    .bind(&pick.id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The asker says `mention` means `chosen` (design 5.3): learned for this asker, their open picks
/// of it confirmed, and `directory.pick_confirmed.v1` published, in the caller's transaction.
/// `NotACandidate` when `chosen` is not one of the mention's matches for this asker.
pub async fn choose(
    tx: &mut Tx,
    asker: &Asker,
    mention: &Mention,
    kind: Option<Kind>,
    chosen: &str,
) -> Result<Chosen, StoreError> {
    if mention.by_id().is_some() {
        return Ok(Chosen::NotACandidate(vec![]));
    }
    let ranked: Vec<Node> = rank(tx, asker, mention, kind, false)
        .await?
        .into_iter()
        .map(|c| c.node)
        .collect();
    let Some(node) = pick_named(&ranked, mention, chosen) else {
        // List who `resolve` offers (exact matches first), not every prefix match.
        let offered = rank(tx, asker, mention, kind, true)
            .await?
            .into_iter()
            .map(|c| c.node)
            .collect();
        return Ok(Chosen::NotACandidate(offered));
    };
    let chosen = NodeRef {
        kind: node.kind,
        id: node.id.clone(),
    };
    let me = asker.member.as_str();
    // One statement on a unique index: a concurrent choose for this mention waits, then replaces it.
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "insert into directory_edges (tenant_id, kind, src_kind, src_id, label, dst_kind, dst_id) \
         values ({TENANT}, 'confirmed', 'member', $1, $2, $3, $4) \
         on conflict (tenant_id, src_id, label) where kind = 'confirmed' \
         do update set dst_kind = excluded.dst_kind, dst_id = excluded.dst_id, at = now()"
    )))
    .bind(me)
    .bind(mention.label())
    .bind(chosen.kind.as_str())
    .bind(&chosen.id)
    .execute(&mut **tx)
    .await?;
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "update directory_picks set confirmed_at = now() where tenant_id = {TENANT} \
         and asker = $1 and picked_kind = $2 and picked_id = $3 and confirmed_at is null"
    )))
    .bind(me)
    .bind(chosen.kind.as_str())
    .bind(&chosen.id)
    .execute(&mut **tx)
    .await?;
    events::publish(
        tx,
        Event::DirectoryPickConfirmed {
            asker: asker.member.clone(),
            target_kind: chosen.kind,
            target: chosen.id.clone(),
        },
    )
    .await?;
    resolve(tx, asker, mention, kind)
        .await
        .map(Chosen::Resolved)
}

/// What `choose` made of the person's answer.
#[derive(Debug)]
pub enum Chosen {
    Resolved(Resolution),
    /// Not one of these candidates for the mention (empty for a mention by id).
    NotACandidate(Vec<Node>),
}

/// The candidate a model's `choose` names: its id, else its whole name when only one has it.
/// Names are accepted because some models copy the name they showed the person; only the
/// mention's own candidates can match, so a name never teaches the graph someone new.
/// A name no more specific than the mention itself ("Ana" for "Ana") is refused: it is the
/// question repeated, not an answer.
fn pick_named<'a>(candidates: &'a [Node], mention: &Mention, chosen: &str) -> Option<&'a Node> {
    let chosen = chosen.trim();
    let by_id: Vec<&Node> = candidates.iter().filter(|n| n.id == chosen).collect();
    if let [one] = by_id[..] {
        return Some(one);
    }
    if !by_id.is_empty() {
        return None;
    }
    let wanted = Mention::parse(chosen).filter(|w| w != mention)?;
    let by_name: Vec<&Node> = candidates
        .iter()
        .filter(|n| Mention::parse(&n.name).as_ref() == Some(&wanted))
        .collect();
    match by_name[..] {
        [one] => Some(one),
        _ => None,
    }
}

/// Before a call that is not a read: an unconfirmed medium pick, in this conversation, of one
/// of the call's recipients (design 4.4). `Some` is the `confirm_recipient` answer to give
/// instead of running the call.
pub async fn confirm_recipient(
    tx: &mut Tx,
    asker: &Asker,
    recipients: &[MemberId],
) -> Result<Option<Value>, StoreError> {
    if recipients.is_empty() {
        return Ok(None);
    }
    let ids: Vec<&str> = recipients.iter().map(MemberId::as_str).collect();
    let row: Option<(String, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select picked_id, label from directory_picks where tenant_id = {TENANT} \
         and asker = $1 and conversation is not distinct from $2 and picked_kind = 'member' \
         and picked_id = any($3) and confirmed_at is null and created_at > now() - interval '1 day' \
         order by created_at desc limit 1"
    )))
    .bind(asker.member.as_str())
    .bind(asker.conversation)
    .bind(&ids)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((id, label)) = row else {
        return Ok(None);
    };
    let Some(recipient) = load_ids(tx, Kind::Member, std::slice::from_ref(&id))
        .await?
        .pop()
    else {
        return Ok(None);
    };
    let alternates: Vec<Node> = match Mention::parse(&label) {
        Some(m) => rank(tx, asker, &m, Some(Kind::Member), true)
            .await?
            .into_iter()
            .filter(|c| c.node.id != id)
            .take(MAX_ALTERNATES)
            .map(|c| c.node)
            .collect(),
        None => vec![],
    };
    Ok(Some(json!({
        "status": "confirm_recipient",
        "mention": label,
        "recipient": recipient,
        "alternates": alternates,
        "next": "Ask the person whether they mean this recipient. After they answer, call \
                 directory.resolve with this mention and `choose` set to the `id` of the one \
                 they mean, then retry.",
    })))
}

/// A node and its neighbours (design 5.2); `None` when it is not visible here.
pub async fn expand(tx: &mut Tx, at: &NodeRef) -> Result<Option<Value>, StoreError> {
    let Some(node) = load_ids(tx, at.kind, std::slice::from_ref(&at.id))
        .await?
        .pop()
    else {
        return Ok(None);
    };
    let edges = |kind: &'static str, from_src: bool| {
        let (mine, other) = if from_src {
            ("src", "dst")
        } else {
            ("dst", "src")
        };
        format!(
            "select {other}_kind, {other}_id from directory_edges where tenant_id = {TENANT} \
             and kind = '{kind}' and {mine}_kind = $1 and {mine}_id = $2"
        )
    };
    let neighbours = |rows: Vec<(String, String)>| -> BTreeMap<Kind, Vec<String>> {
        let mut out: BTreeMap<Kind, Vec<String>> = BTreeMap::new();
        for (k, id) in rows {
            if let Some(k) = Kind::parse(&k) {
                out.entry(k).or_default().push(id);
            }
        }
        out
    };
    let v = match at.kind {
        Kind::Member => {
            let teams: Vec<Team> = node.teams.clone().unwrap_or_default();
            let team_ids: Vec<String> = teams.iter().map(|t| t.id.clone()).collect();
            // Their own agents, their teams' bots, and agents shared with them or their teams.
            let agents: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "select id from agents where tenant_id = {TENANT} and (owner_member = $1 or owner_team = any($2)) \
                 union select src_id from directory_edges where tenant_id = {TENANT} and kind = 'shared' \
                 and ((dst_kind = 'member' and dst_id = $1) or (dst_kind = 'team' and dst_id = any($2)))"
            )))
            .bind(&at.id)
            .bind(&team_ids)
            .fetch_all(&mut **tx)
            .await?;
            let agents = load_ids(tx, Kind::Agent, &agents).await?;
            json!({ "node": node, "teams": teams, "agents": agents })
        }
        Kind::Agent => {
            let up: Vec<(String, String)> =
                sqlx::query_as(sqlx::AssertSqlSafe(edges("parent", false)))
                    .bind(at.kind.as_str())
                    .bind(&at.id)
                    .fetch_all(&mut **tx)
                    .await?;
            let down: Vec<(String, String)> =
                sqlx::query_as(sqlx::AssertSqlSafe(edges("parent", true)))
                    .bind(at.kind.as_str())
                    .bind(&at.id)
                    .fetch_all(&mut **tx)
                    .await?;
            let shared: Vec<(String, String)> =
                sqlx::query_as(sqlx::AssertSqlSafe(edges("shared", true)))
                    .bind(at.kind.as_str())
                    .bind(&at.id)
                    .fetch_all(&mut **tx)
                    .await?;
            let up = neighbours(up).remove(&Kind::Agent).unwrap_or_default();
            let down = neighbours(down).remove(&Kind::Agent).unwrap_or_default();
            let mut shared_with = Vec::new();
            for (k, ids) in neighbours(shared) {
                shared_with.extend(load_ids(tx, k, &ids).await?);
            }
            let parent = load_ids(tx, Kind::Agent, &up).await?.pop();
            let sub_agents = load_ids(tx, Kind::Agent, &down).await?;
            json!({
                "owner": node.owner,
                "node": node,
                "parent": parent,
                "sub_agents": sub_agents,
                "shared_with": shared_with,
            })
        }
        Kind::Team => {
            let members = teams::members_of(tx, &at.id).await?;
            let members = load_ids(tx, Kind::Member, &members).await?;
            let bots: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
                "select id from agents where tenant_id = {TENANT} and owner_team = $1"
            )))
            .bind(&at.id)
            .fetch_all(&mut **tx)
            .await?;
            let agents = load_ids(tx, Kind::Agent, &bots).await?;
            json!({ "node": node, "members": members, "agents": agents })
        }
    };
    Ok(Some(v))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(s: &str) -> Mention {
        Mention::parse(s).unwrap()
    }

    fn node(kind: Kind, id: &str, name: &str) -> Node {
        Node {
            kind,
            id: id.into(),
            name: name.into(),
            role: None,
            teams: None,
            agent_kind: None,
            owner: None,
            avatar: None,
        }
    }

    #[test]
    fn choose_takes_an_id_or_a_name_only_one_candidate_has() {
        let shah = node(Kind::Member, "ana-shah", "Ana Shah");
        let rao = node(Kind::Member, "ana-rao", "Ana Rao");
        let bot = node(Kind::Agent, "ana-rao", "Ana Rao");
        let twin = node(Kind::Member, "ana-rao-2", "Ana Rao");
        let ana = m("Ana");
        let pick = |cs: &[Node], c: &str| pick_named(cs, &ana, c).map(|n| (n.kind, n.id.clone()));
        let two = [shah.clone(), rao.clone()];
        assert_eq!(
            pick(&two, "ana-rao"),
            Some((Kind::Member, "ana-rao".into()))
        );
        assert_eq!(
            pick(&two, " ana-shah "),
            Some((Kind::Member, "ana-shah".into()))
        );
        assert_eq!(
            pick(&two, "ana  SHAH"),
            Some((Kind::Member, "ana-shah".into()))
        );
        // Not a candidate, a guess, or a garbled id: nothing.
        for bad in ["sam", "?", "ana.shah", "Ana", ""] {
            assert_eq!(pick(&two, bad), None, "{bad:?}");
        }
        // An id two kinds share, or a name two candidates share, is not a choice.
        assert_eq!(pick(&[rao.clone(), bot], "ana-rao"), None);
        assert_eq!(pick(&[rao, twin], "Ana Rao"), None);
        // Someone named just "Ana": repeating the mention is not choosing her; her id is.
        let plain = node(Kind::Member, "ana", "Ana");
        let both = [plain, shah];
        assert_eq!(pick(&both, " ANA "), None);
        assert_eq!(pick(&both, "ana"), Some((Kind::Member, "ana".into())));
    }

    #[test]
    fn mentions_are_normalised_and_bounded() {
        assert_eq!(m("  Ana\t SHAH ").label(), "ana shah");
        for bad in ["", "   ", "ana\0", &"a".repeat(65)] {
            assert!(Mention::parse(bad).is_none(), "{bad:?}");
        }
        assert!(Mention::parse(&"a".repeat(64)).is_some());
    }

    #[test]
    fn the_shown_name_sql_holds_no_quote_from_its_constants() {
        use crate::api::agents::{DEFAULT_NAME, PLACEHOLDER_NAME};
        // Both are spliced into SQL as literals, so a quote in either would break the query.
        assert!(!DEFAULT_NAME.contains('\'') && !PLACEHOLDER_NAME.contains('\''));
        assert!(shown().contains("then 'Atlas'"));
    }

    #[test]
    fn a_mention_can_name_a_node_by_id() {
        assert_eq!(
            m("member:ana-shah").by_id(),
            Some(NodeRef {
                kind: Kind::Member,
                id: "ana-shah".into()
            })
        );
        assert_eq!(m("agent:eng-bot").by_id().unwrap().kind, Kind::Agent);
        for not_id in ["ana", "space:x", "member:", "member:a b", "member:ana:x"] {
            assert_eq!(m(not_id).by_id(), None, "{not_id}");
        }
    }

    #[test]
    fn every_token_must_start_a_different_word() {
        assert_eq!(matches("Ana Shah", &m("ana")), Some(Match::Exact));
        assert_eq!(matches("Ana Shah", &m("shah ana")), Some(Match::Exact));
        assert_eq!(matches("Ana Shah", &m("ana s")), Some(Match::Prefix));
        assert_eq!(matches("Anand Rao", &m("ana")), Some(Match::Prefix));
        // Fitted together, not first come first served: "a" must leave Anna to "an".
        assert_eq!(matches("Anna Al", &m("a an")), Some(Match::Prefix));
        assert_eq!(matches("Ab Ac", &m("a ab")), Some(Match::Prefix));
        assert_eq!(matches("Al Alan", &m("al alan")), Some(Match::Exact));
        assert_eq!(matches("Anna Al", &m("an an")), None);
        assert_eq!(matches("Ana Shah", &m("ana ana")), None);
        assert_eq!(matches("Ana Shah", &m("bo")), None);
        assert_eq!(matches("", &m("ana")), None);
        assert!(Match::Exact > Match::Prefix);
    }

    fn cand(id: &str, tier: u8, score: f64, confirmed: bool) -> Candidate {
        Candidate {
            node: Node {
                kind: Kind::Member,
                id: id.into(),
                name: id.into(),
                role: None,
                teams: None,
                agent_kind: None,
                owner: None,
                avatar: None,
            },
            quality: Match::Exact,
            tier,
            score,
            confirmed,
        }
    }

    fn prefix(c: Candidate) -> Candidate {
        Candidate {
            quality: Match::Prefix,
            ..c
        }
    }

    #[test]
    fn a_lone_prefix_match_is_a_guess_not_exact() {
        // "Ana" with only "Anastasia Roy" in the org.
        let r = decide(vec![prefix(cand("anastasia", 2, 0.0, false))]);
        assert_eq!(picked(&r), ("anastasia", Confidence::Medium));
        assert_eq!(
            picked(&decide(vec![cand("ana", 2, 0.0, false)])),
            ("ana", Confidence::Exact)
        );
        // Confirmed by the asker, a prefix match is high.
        let r = decide(vec![prefix(cand("anastasia", 0, 100.0, true))]);
        assert_eq!(picked(&r), ("anastasia", Confidence::High));
    }

    #[test]
    fn a_confirmed_pick_wins_however_strong_the_other_signals() {
        // 100 for the pick against 90 (thread, space and recent work): within the margin.
        let r = decide(vec![cand("a", 0, 100.0, true), cand("b", 0, 90.0, false)]);
        assert_eq!(picked(&r), ("a", Confidence::High));
        let Resolution::Resolved { alternates, .. } = r else {
            unreachable!()
        };
        assert_eq!(alternates.len(), 1);
    }

    fn picked(r: &Resolution) -> (&str, Confidence) {
        match r {
            Resolution::Resolved {
                pick, confidence, ..
            } => (pick.id.as_str(), *confidence),
            other => panic!("not resolved: {other:?}"),
        }
    }

    #[test]
    fn decides_unless_the_top_of_its_tier_is_a_tie() {
        assert_eq!(decide(vec![]), Resolution::None);
        assert_eq!(
            picked(&decide(vec![cand("a", 2, 0.0, false)])),
            ("a", Confidence::Exact)
        );
        // Alone in the best tier: picked, but not certain enough to act on.
        let r = decide(vec![cand("a", 0, 0.0, false), cand("b", 2, 30.0, false)]);
        assert_eq!(picked(&r), ("a", Confidence::Medium));
        // Ahead by the margin in one tier.
        let r = decide(vec![cand("a", 0, 40.0, false), cand("b", 0, 15.0, false)]);
        assert_eq!(picked(&r), ("a", Confidence::Medium));
        // Within the margin: ask, offering only the tier's close ones.
        let r = decide(vec![
            cand("a", 0, 20.0, false),
            cand("b", 0, 0.0, false),
            cand("c", 1, 0.0, false),
        ]);
        let Resolution::Ambiguous { candidates } = r else {
            panic!("{r:?}")
        };
        assert_eq!(
            candidates.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
        // Confirmed by the asker: high.
        let r = decide(vec![cand("a", 0, 100.0, true), cand("b", 0, 40.0, false)]);
        assert_eq!(picked(&r), ("a", Confidence::High));
    }

    #[test]
    fn candidates_order_by_tier_then_score_then_name() {
        let mut v = [
            cand("c", 1, 90.0, false),
            cand("b", 0, 10.0, false),
            cand("a", 0, 10.0, false),
            cand("d", 0, 30.0, false),
        ];
        v.sort_by(order);
        assert_eq!(
            v.iter().map(|c| c.node.id.as_str()).collect::<Vec<_>>(),
            ["d", "a", "b", "c"]
        );
    }
}
