//! The settings of docs/settings.md, typed: every name, its scopes, its values and its default.
//! A missing `settings` row means the default; nothing here is cached across requests.
use crate::api::session::Session;
use crate::api::{ApiError, ApiState, Input};
use crate::channels::ChannelKind;
use crate::events::{self, Event};
use crate::ids::{AgentId, MemberId, SpaceId};
use crate::policy::RunMode;
use crate::store::{StoreError, Tx};
use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, put};
use axum::{Json, Router};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Org,
    Agent,
    Space,
    Member,
}

/// Every setting of docs/settings.md; a test keeps the two equal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Name {
    ChannelsEnabled,
    ChannelsAgent,
    ChannelsStreaming,
    MemberLinkedIdentities,
    ThreadsMultiplayer,
    SpacesGuestToolCalls,
    ApprovalsChannels,
    ApprovalsThreadCards,
    ToolsWebSearch,
    ToolsMemory,
    MemorySpaces,
    MemoryLearning,
    ToolsAskMember,
    AskMemberAccept,
    ToolsSchedules,
    SchedulesCreation,
    SchedulesRunMode,
    ToolsComposioSkills,
    ToolsCode,
    AgentsHelpersMax,
    ToolsAgentThreads,
}

impl Name {
    pub const ALL: [Name; 21] = [
        Name::ChannelsEnabled,
        Name::ChannelsAgent,
        Name::ChannelsStreaming,
        Name::MemberLinkedIdentities,
        Name::ThreadsMultiplayer,
        Name::SpacesGuestToolCalls,
        Name::ApprovalsChannels,
        Name::ApprovalsThreadCards,
        Name::ToolsWebSearch,
        Name::ToolsMemory,
        Name::MemorySpaces,
        Name::MemoryLearning,
        Name::ToolsAskMember,
        Name::AskMemberAccept,
        Name::ToolsSchedules,
        Name::SchedulesCreation,
        Name::SchedulesRunMode,
        Name::ToolsComposioSkills,
        Name::ToolsCode,
        Name::AgentsHelpersMax,
        Name::ToolsAgentThreads,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Name::ChannelsEnabled => "channels.enabled",
            Name::ChannelsAgent => "channels.agent",
            Name::ChannelsStreaming => "channels.streaming",
            Name::MemberLinkedIdentities => "member.linked_identities",
            Name::ThreadsMultiplayer => "threads.multiplayer",
            Name::SpacesGuestToolCalls => "spaces.guest_tool_calls",
            Name::ApprovalsChannels => "approvals.channels",
            Name::ApprovalsThreadCards => "approvals.thread_cards",
            Name::ToolsWebSearch => "tools.web_search",
            Name::ToolsComposioSkills => "tools.composio_skills",
            Name::ToolsCode => "tools.code",
            Name::AgentsHelpersMax => "agents.helpers_max",
            Name::ToolsAgentThreads => "tools.agent_threads",
            Name::ToolsMemory => "tools.memory",
            Name::MemorySpaces => "memory.spaces",
            Name::MemoryLearning => "memory.learning",
            Name::ToolsAskMember => "tools.ask_member",
            Name::AskMemberAccept => "ask_member.accept",
            Name::ToolsSchedules => "tools.schedules",
            Name::SchedulesCreation => "schedules.creation",
            Name::SchedulesRunMode => "schedules.run_mode",
        }
    }

    /// An unknown name is `None`, which the routes refuse (422).
    pub fn parse(s: &str) -> Option<Name> {
        Name::ALL.into_iter().find(|n| n.as_str() == s)
    }

    /// Where it may be set; the first scope is where its default applies.
    pub fn scopes(self) -> &'static [Scope] {
        match self {
            Name::ChannelsEnabled
            | Name::ChannelsAgent
            | Name::ChannelsStreaming
            | Name::ToolsWebSearch
            | Name::ToolsMemory
            | Name::ToolsAskMember
            | Name::ToolsSchedules
            | Name::ToolsComposioSkills
            | Name::ToolsCode
            | Name::ToolsAgentThreads => &[Scope::Org],
            Name::AgentsHelpersMax => &[Scope::Org],
            Name::ThreadsMultiplayer
            | Name::SpacesGuestToolCalls
            | Name::ApprovalsThreadCards
            | Name::MemorySpaces => &[Scope::Org, Scope::Space],
            Name::SchedulesCreation | Name::SchedulesRunMode => &[Scope::Org, Scope::Agent],
            Name::MemoryLearning => &[Scope::Org, Scope::Member],
            Name::MemberLinkedIdentities | Name::ApprovalsChannels | Name::AskMemberAccept => {
                &[Scope::Member]
            }
        }
    }

    /// Changed through its own routes (installations, linked identities), never `/v1/settings`.
    pub fn own_routes(self) -> bool {
        matches!(
            self,
            Name::ChannelsEnabled | Name::ChannelsAgent | Name::MemberLinkedIdentities
        )
    }

    /// The `setting` of the `setting.changed.v1` a change publishes; `None` for those with
    /// their own routes and events.
    pub fn event(self) -> Option<events::Setting> {
        match self {
            Name::ChannelsStreaming => Some(events::Setting::ChannelStreaming),
            Name::ThreadsMultiplayer => Some(events::Setting::ThreadMultiplayer),
            Name::SpacesGuestToolCalls => Some(events::Setting::GuestToolCalls),
            Name::ApprovalsChannels => Some(events::Setting::ApprovalChannels),
            Name::ApprovalsThreadCards => Some(events::Setting::ThreadApprovalCards),
            Name::ToolsWebSearch => Some(events::Setting::WebSearch),
            Name::ToolsComposioSkills => Some(events::Setting::ComposioSkills),
            Name::ToolsCode => Some(events::Setting::Code),
            Name::AgentsHelpersMax => Some(events::Setting::HelpersMax),
            Name::ToolsAgentThreads => Some(events::Setting::AgentThreads),
            Name::ToolsMemory => Some(events::Setting::Memory),
            Name::MemorySpaces => Some(events::Setting::SpaceMemory),
            Name::MemoryLearning => Some(events::Setting::MemoryLearning),
            Name::ToolsAskMember => Some(events::Setting::AskMember),
            Name::AskMemberAccept => Some(events::Setting::AskMemberAccept),
            Name::ToolsSchedules => Some(events::Setting::Schedules),
            Name::SchedulesCreation => Some(events::Setting::ScheduleCreation),
            Name::SchedulesRunMode => Some(events::Setting::ScheduleRunMode),
            Name::ChannelsEnabled | Name::ChannelsAgent | Name::MemberLinkedIdentities => None,
        }
    }
}

/// `channels.streaming`, per kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Streaming {
    On,
    Off,
}

impl Streaming {
    /// On where the provider can stream (Slack); off elsewhere.
    pub fn default_for(kind: ChannelKind) -> Streaming {
        match kind {
            ChannelKind::Slack => Streaming::On,
            ChannelKind::Web | ChannelKind::Whatsapp | ChannelKind::Sms => Streaming::Off,
        }
    }
}

/// `threads.multiplayer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Multiplayer {
    #[default]
    Join,
    StarterOnly,
}

/// `spaces.guest_tool_calls`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuestToolCalls {
    #[default]
    Ask,
    Refuse,
}

/// One entry of `approvals.channels`; its default (every linked channel, then `email`) depends
/// on the member's links, so it is computed where it is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalChannel {
    Slack,
    Whatsapp,
    Sms,
    Email,
}

/// `approvals.thread_cards`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadCards {
    Off,
    #[default]
    Status,
}

/// The on/off agent-tools settings: `tools.*`, `memory.spaces`, `memory.learning`,
/// `ask_member.accept`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Switch {
    #[default]
    On,
    Off,
}

/// `schedules.creation`: whether `schedule.create` waits for a decider or runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Creation {
    #[default]
    Ask,
    Run,
}

/// `agents.helpers_max`'s default: low, because every helper is a model session of its own.
pub const HELPERS_DEFAULT: u8 = 3;
/// The most `agents.helpers_max` may be set to, at once for one conversation (ORY-229).
pub const HELPERS_LIMIT: u8 = 10;

/// `schedules.run_mode`'s default ceiling at org scope (docs/settings.md).
pub const RUN_MODE_CEILING: RunMode = RunMode::WritesAsk;

impl Name {
    /// The on/off settings, read with `switch`.
    fn is_switch(self) -> bool {
        matches!(
            self,
            Name::ToolsWebSearch
                | Name::ToolsMemory
                | Name::MemorySpaces
                | Name::MemoryLearning
                | Name::ToolsAskMember
                | Name::AskMemberAccept
                | Name::ToolsSchedules
                | Name::ToolsComposioSkills
                | Name::ToolsCode
                | Name::ToolsAgentThreads
        )
    }

    /// A ceiling: the strictest of its scopes is in force, not the most specific.
    fn ceiling(self) -> bool {
        self == Name::SchedulesRunMode
    }
}

impl Scope {
    pub fn as_str(self) -> &'static str {
        match self {
            Scope::Org => "org",
            Scope::Agent => "agent",
            Scope::Space => "space",
            Scope::Member => "member",
        }
    }

    fn parse(s: &str) -> Option<Scope> {
        [Scope::Org, Scope::Agent, Scope::Space, Scope::Member]
            .into_iter()
            .find(|x| x.as_str() == s)
    }
}

/// The kinds a per-kind org setting (`channels.streaming`) is kept for.
const PER_KIND: [ChannelKind; 3] = [ChannelKind::Slack, ChannelKind::Whatsapp, ChannelKind::Sms];

impl Name {
    /// Org settings kept per channel kind: their `scope_id` is the kind, not `''`.
    fn per_kind(self) -> bool {
        self == Name::ChannelsStreaming
    }

    /// The default as stored JSON; `null` for `approvals.channels`, whose default (every linked
    /// channel, then `email`) depends on the member's links.
    fn default_value(self, kind: Option<ChannelKind>) -> Value {
        let v = match self {
            Name::ChannelsStreaming => {
                serde_json::to_value(Streaming::default_for(kind.unwrap_or(ChannelKind::Web)))
            }
            Name::ThreadsMultiplayer => serde_json::to_value(Multiplayer::default()),
            Name::SpacesGuestToolCalls => serde_json::to_value(GuestToolCalls::default()),
            Name::ApprovalsThreadCards => serde_json::to_value(ThreadCards::default()),
            // Agents talking to each other is off until an admin turns it on (ORY-232).
            Name::ToolsAgentThreads => serde_json::to_value(Switch::Off),
            // Off until an org turns it on: a code sandbox costs per session (docs/tools.md 20).
            Name::ToolsCode => serde_json::to_value(Switch::Off),
            n if n.is_switch() => serde_json::to_value(Switch::default()),
            Name::SchedulesCreation => serde_json::to_value(Creation::default()),
            Name::SchedulesRunMode => serde_json::to_value(RUN_MODE_CEILING),
            Name::AgentsHelpersMax => serde_json::to_value(HELPERS_DEFAULT),
            _ => Ok(Value::Null),
        };
        v.unwrap_or(Value::Null)
    }

    /// True when `v` is one of this setting's values.
    fn valid(self, v: &Value) -> bool {
        fn is<T: DeserializeOwned>(v: &Value) -> bool {
            serde_json::from_value::<T>(v.clone()).is_ok()
        }
        match self {
            Name::ChannelsStreaming => is::<Streaming>(v),
            Name::ThreadsMultiplayer => is::<Multiplayer>(v),
            Name::SpacesGuestToolCalls => is::<GuestToolCalls>(v),
            Name::ApprovalsThreadCards => is::<ThreadCards>(v),
            Name::ToolsWebSearch
            | Name::ToolsMemory
            | Name::MemorySpaces
            | Name::MemoryLearning
            | Name::ToolsAskMember
            | Name::AskMemberAccept
            | Name::ToolsSchedules
            | Name::ToolsComposioSkills
            | Name::ToolsCode
            | Name::ToolsAgentThreads => is::<Switch>(v),
            Name::SchedulesCreation => is::<Creation>(v),
            Name::SchedulesRunMode => is::<RunMode>(v),
            Name::AgentsHelpersMax => v.as_u64().is_some_and(|n| n <= u64::from(HELPERS_LIMIT)),
            Name::ApprovalsChannels => serde_json::from_value::<Vec<ApprovalChannel>>(v.clone())
                .is_ok_and(|l| {
                    let mut seen = HashSet::new();
                    l.len() <= 4 && l.iter().all(|c| seen.insert(*c))
                }),
            Name::ChannelsEnabled | Name::ChannelsAgent | Name::MemberLinkedIdentities => false,
        }
    }
}

/// Where an effective value came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origin {
    Default,
    Org,
    Agent,
    Space,
    Member,
}

impl Origin {
    pub fn as_str(self) -> &'static str {
        match self {
            Origin::Default => "default",
            Origin::Org => "org",
            Origin::Agent => "agent",
            Origin::Space => "space",
            Origin::Member => "member",
        }
    }
}

/// What an effective value is read for: the space, member, agent or kind it applies to.
#[derive(Debug, Clone, Default)]
pub struct At<'a> {
    pub space: Option<&'a SpaceId>,
    pub member: Option<&'a MemberId>,
    pub kind: Option<ChannelKind>,
    pub agent: Option<&'a AgentId>,
}

async fn stored(
    tx: &mut Tx,
    scope: Scope,
    scope_id: &str,
    name: Name,
) -> Result<Option<Value>, StoreError> {
    Ok(sqlx::query_scalar(
        "select value from settings where tenant_id = current_setting('mandate.tenant', true) \
         and scope = $1 and scope_id = $2 and name = $3",
    )
    .bind(scope.as_str())
    .bind(scope_id)
    .bind(name.as_str())
    .fetch_optional(&mut **tx)
    .await?)
}

/// The value in force for `name` at `at`, most specific first (member, space, agent, org,
/// default), in the caller's transaction; a ceiling is the strictest of its agent value and the
/// org's (or default). A stored value that no longer parses counts as unset.
pub async fn effective(
    tx: &mut Tx,
    name: Name,
    at: &At<'_>,
) -> Result<(Value, Origin), StoreError> {
    let mut layers: Vec<(Scope, String, Origin)> = vec![];
    if let (Some(m), true) = (at.member, name.scopes().contains(&Scope::Member)) {
        layers.push((Scope::Member, m.as_str().to_owned(), Origin::Member));
    }
    if let (Some(s), true) = (at.space, name.scopes().contains(&Scope::Space)) {
        layers.push((Scope::Space, s.as_str().to_owned(), Origin::Space));
    }
    if let (Some(a), true) = (at.agent, name.scopes().contains(&Scope::Agent)) {
        layers.push((Scope::Agent, a.as_str().to_owned(), Origin::Agent));
    }
    if name.scopes().contains(&Scope::Org) {
        let id = match (name.per_kind(), at.kind) {
            (true, Some(k)) => k.as_str().to_owned(),
            (true, None) => return Ok((name.default_value(None), Origin::Default)),
            (false, _) => String::new(),
        };
        layers.push((Scope::Org, id, Origin::Org));
    }
    if name.ceiling() {
        return ceiling(tx, name, layers).await;
    }
    for (scope, id, origin) in layers {
        if let Some(v) = stored(tx, scope, &id, name).await?
            && name.valid(&v)
        {
            return Ok((v, origin));
        }
    }
    Ok((name.default_value(at.kind), Origin::Default))
}

/// The strictest run mode of every layer, the default standing in for an unset org value; on a
/// tie the broader scope is named, since the narrower one narrowed nothing.
async fn ceiling(
    tx: &mut Tx,
    name: Name,
    layers: Vec<(Scope, String, Origin)>,
) -> Result<(Value, Origin), StoreError> {
    let mut best = (RUN_MODE_CEILING, Origin::Default);
    // Broadest first, so a tie keeps the broader origin.
    for (scope, id, origin) in layers.into_iter().rev() {
        let v = stored(tx, scope, &id, name).await?;
        if let Some(mode) = v.and_then(|v| serde_json::from_value::<RunMode>(v).ok()) {
            // The org's value replaces the default; a narrower scope may only lower it.
            if scope == Scope::Org || mode < best.0 {
                best = (mode, origin);
            }
        }
    }
    let value = serde_json::to_value(best.0).unwrap_or(Value::Null);
    Ok((value, best.1))
}

async fn typed<T: DeserializeOwned + Default>(
    tx: &mut Tx,
    name: Name,
    at: &At<'_>,
) -> Result<T, StoreError> {
    let (v, _) = effective(tx, name, at).await?;
    Ok(serde_json::from_value(v).unwrap_or_default())
}

/// `threads.multiplayer` in a space (the org's when `None`).
pub async fn multiplayer(tx: &mut Tx, space: Option<&SpaceId>) -> Result<Multiplayer, StoreError> {
    let at = At {
        space,
        ..At::default()
    };
    typed(tx, Name::ThreadsMultiplayer, &at).await
}

/// `spaces.guest_tool_calls` in a space (the org's when `None`).
pub async fn guest_tool_calls(
    tx: &mut Tx,
    space: Option<&SpaceId>,
) -> Result<GuestToolCalls, StoreError> {
    let at = At {
        space,
        ..At::default()
    };
    typed(tx, Name::SpacesGuestToolCalls, &at).await
}

/// `approvals.thread_cards` in a space (the org's when `None`).
pub async fn thread_cards(tx: &mut Tx, space: Option<&SpaceId>) -> Result<ThreadCards, StoreError> {
    let at = At {
        space,
        ..At::default()
    };
    typed(tx, Name::ApprovalsThreadCards, &at).await
}

/// `channels.streaming` for a kind.
pub async fn streaming(tx: &mut Tx, kind: ChannelKind) -> Result<Streaming, StoreError> {
    let at = At {
        kind: Some(kind),
        ..At::default()
    };
    let (v, _) = effective(tx, Name::ChannelsStreaming, &at).await?;
    Ok(serde_json::from_value(v).unwrap_or(Streaming::default_for(kind)))
}

/// An on/off agent-tools setting where it is enforced (`tools.*` for the org, `memory.spaces`
/// in a space, `ask_member.accept` for a member); a stored value that does not parse is the default.
pub async fn switch(tx: &mut Tx, name: Name, at: &At<'_>) -> Result<Switch, StoreError> {
    // Helpers have no switch of their own: a cap of 0 turns them off.
    if name == Name::AgentsHelpersMax {
        return Ok(if helpers_max(tx).await? > 0 {
            Switch::On
        } else {
            Switch::Off
        });
    }
    if !name.is_switch() {
        // ponytail: a programming error, answered fail-closed rather than with a panic.
        return Ok(Switch::Off);
    }
    typed(tx, name, at).await
}

/// Whether the core learns from `member`'s conversations and recalls at their turns' start
/// (ORY-230): `tools.memory` and the org's `memory.learning` must be on, and the member's own
/// `memory.learning` (the org's when unset). The org's off wins over a member's on.
pub async fn learning(tx: &mut Tx, member: &MemberId) -> Result<bool, StoreError> {
    let org = At::default();
    let mine = At {
        member: Some(member),
        ..At::default()
    };
    Ok(switch(tx, Name::ToolsMemory, &org).await? == Switch::On
        && switch(tx, Name::MemoryLearning, &org).await? == Switch::On
        && switch(tx, Name::MemoryLearning, &mine).await? == Switch::On)
}

/// `agents.helpers_max` for the org: how many helpers may run at once for one conversation.
pub async fn helpers_max(tx: &mut Tx) -> Result<u8, StoreError> {
    let (v, _) = effective(tx, Name::AgentsHelpersMax, &At::default()).await?;
    // A stored value out of range cannot pass `valid`; the default if it ever did.
    Ok(v.as_u64()
        .and_then(|n| u8::try_from(n).ok())
        .filter(|n| *n <= HELPERS_LIMIT)
        .unwrap_or(HELPERS_DEFAULT))
}

/// `schedules.creation` for an agent (the org's when unset): whether `schedule.create` is standing.
pub async fn schedule_creation(tx: &mut Tx, agent: &AgentId) -> Result<Creation, StoreError> {
    let at = At {
        agent: Some(agent),
        ..At::default()
    };
    typed(tx, Name::SchedulesCreation, &at).await
}

/// `schedules.run_mode` for an agent: the strictest of its value and the org's.
pub async fn run_mode_ceiling(tx: &mut Tx, agent: &AgentId) -> Result<RunMode, StoreError> {
    let at = At {
        agent: Some(agent),
        ..At::default()
    };
    let (v, _) = effective(tx, Name::SchedulesRunMode, &at).await?;
    // Unparseable cannot come out of `ceiling`; the strictest mode if it ever did.
    Ok(serde_json::from_value(v).unwrap_or(RunMode::ReadOnly))
}

/// A member's `approvals.channels`; `None` means the default (every linked channel, then email).
pub async fn approval_channels(
    tx: &mut Tx,
    member: &MemberId,
) -> Result<Option<Vec<ApprovalChannel>>, StoreError> {
    let at = At {
        member: Some(member),
        ..At::default()
    };
    let (v, origin) = effective(tx, Name::ApprovalsChannels, &at).await?;
    Ok(match origin {
        Origin::Default => None,
        _ => serde_json::from_value(v).ok(),
    })
}

const REFUSED: ApiError = ApiError::new(
    StatusCode::UNPROCESSABLE_ENTITY,
    "invalid_input",
    "That setting or value is not allowed.",
);

/// `GET /v1/settings`, `PUT` and `DELETE /v1/settings/<scope>/<name>` (docs/settings.md).
pub fn routes() -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/settings", get(list))
        .route("/v1/settings/{scope}/{name}", put(change).delete(reset))
}

#[derive(Deserialize)]
struct ListQuery {
    scope: String,
    id: Option<String>,
}

/// The `scope_id` a request names, after the caller's right to it is checked. `name` is `None`
/// for a read, which any member may do in their org and their own member scope.
async fn target(
    tx: &mut Tx,
    s: &Session,
    scope: Scope,
    name: Option<Name>,
    id: Option<&str>,
) -> Result<Target, ApiError> {
    let write = name.is_some();
    let (scope_id, space, kind) = match scope {
        Scope::Agent => {
            if write && !s.is_admin() {
                return Err(ApiError::forbidden());
            }
            let agent = id
                .and_then(|i| AgentId::parse(i).ok())
                .ok_or_else(ApiError::not_found)?;
            let exists: bool = sqlx::query_scalar(
                "select exists (select 1 from agents \
                 where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
            )
            .bind(agent.as_str())
            .fetch_one(&mut **tx)
            .await?;
            if !exists {
                return Err(ApiError::not_found());
            }
            return Ok(Target {
                scope_id: agent.as_str().to_owned(),
                space: None,
                kind: None,
                agent: Some(agent),
            });
        }
        other => target_place(tx, s, other, name, id).await?,
    };
    Ok(Target {
        scope_id,
        space,
        kind,
        agent: None,
    })
}

/// The `scope_id` of a change and what it applies to.
struct Target {
    scope_id: String,
    space: Option<SpaceId>,
    kind: Option<ChannelKind>,
    agent: Option<AgentId>,
}

/// `target` for the org, a space or a member.
async fn target_place(
    tx: &mut Tx,
    s: &Session,
    scope: Scope,
    name: Option<Name>,
    id: Option<&str>,
) -> Result<(String, Option<SpaceId>, Option<ChannelKind>), ApiError> {
    let write = name.is_some();
    match scope {
        Scope::Org | Scope::Space if write && !s.is_admin() => Err(ApiError::forbidden()),
        Scope::Org => match (name.is_some_and(Name::per_kind), id) {
            (true, Some(k)) => {
                let kind = PER_KIND
                    .into_iter()
                    .find(|x| x.as_str() == k)
                    .ok_or(REFUSED)?;
                Ok((kind.as_str().to_owned(), None, Some(kind)))
            }
            (false, None) => Ok((String::new(), None, None)),
            _ => Err(REFUSED),
        },
        Scope::Space => {
            let space = id
                .and_then(|i| SpaceId::parse(i).ok())
                .ok_or_else(ApiError::not_found)?;
            let exists: bool = sqlx::query_scalar(
                "select exists (select 1 from channel_spaces \
                 where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
            )
            .bind(space.as_str())
            .fetch_one(&mut **tx)
            .await?;
            if !exists {
                return Err(ApiError::not_found());
            }
            Ok((space.as_str().to_owned(), Some(space), None))
        }
        Scope::Member => match id {
            None => Ok((s.member.as_str().to_owned(), None, None)),
            Some(i) if i == s.member.as_str() => Ok((i.to_owned(), None, None)),
            Some(_) => Err(ApiError::forbidden()),
        },
        Scope::Agent => Err(REFUSED),
    }
}

async fn list(
    State(api): State<Arc<ApiState>>,
    s: Session,
    q: Result<Query<ListQuery>, QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let scope = Scope::parse(&q.scope).ok_or(REFUSED)?;
    let mut tx = api.store.begin(&s.tenant).await?;
    let t = target(&mut tx, &s, scope, None, q.id.as_deref()).await?;
    let mut items = vec![];
    for name in Name::ALL {
        if name.own_routes() || !name.scopes().contains(&scope) {
            continue;
        }
        let kinds: Vec<Option<ChannelKind>> = match name.per_kind() {
            true => PER_KIND.into_iter().map(Some).collect(),
            false => vec![None],
        };
        for kind in kinds {
            let at = At {
                space: t.space.as_ref(),
                member: (scope == Scope::Member).then_some(&s.member),
                kind,
                agent: t.agent.as_ref(),
            };
            let (value, origin) = effective(&mut tx, name, &at).await?;
            let mut item =
                json!({ "name": name.as_str(), "value": value, "source": origin.as_str() });
            if let Some(k) = kind {
                item["kind"] = json!(k.as_str());
            }
            items.push(item);
        }
    }
    tx.commit().await?;
    Ok(Json(json!({ "settings": items })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangeBody {
    id: Option<String>,
    value: Value,
}

#[derive(Deserialize)]
struct ResetQuery {
    id: Option<String>,
}

/// A name these routes may change in `scope`.
fn changeable(scope: &str, name: &str) -> Result<(Scope, Name), ApiError> {
    let scope = Scope::parse(scope).ok_or(REFUSED)?;
    let name = Name::parse(name).ok_or(REFUSED)?;
    if name.own_routes() || !name.scopes().contains(&scope) {
        return Err(REFUSED);
    }
    Ok((scope, name))
}

async fn publish_change(tx: &mut Tx, s: &Session, name: Name, t: Target) -> Result<(), StoreError> {
    if let Some(setting) = name.event() {
        let event = Event::SettingChanged {
            by: s.member.clone(),
            setting,
            space: t.space,
            kind: t.kind,
            agent: t.agent,
        };
        events::publish(tx, event).await?;
    }
    Ok(())
}

async fn change(
    State(api): State<Arc<ApiState>>,
    s: Session,
    Path((scope, name)): Path<(String, String)>,
    Input(body): Input<ChangeBody>,
) -> Result<StatusCode, ApiError> {
    let (scope, name) = changeable(&scope, &name)?;
    if !name.valid(&body.value) {
        return Err(REFUSED);
    }
    let mut tx = api.store.begin(&s.tenant).await?;
    let t = target(&mut tx, &s, scope, Some(name), body.id.as_deref()).await?;
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5) \
         on conflict (tenant_id, scope, scope_id, name) do update \
         set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()",
    )
    .bind(scope.as_str())
    .bind(&t.scope_id)
    .bind(name.as_str())
    .bind(sqlx::types::Json(&body.value))
    .bind(s.member.as_str())
    .execute(&mut *tx)
    .await?;
    publish_change(&mut tx, &s, name, t).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Back to the next scope up, or the default; resetting an unset setting changes nothing.
async fn reset(
    State(api): State<Arc<ApiState>>,
    s: Session,
    Path((scope, name)): Path<(String, String)>,
    q: Result<Query<ResetQuery>, QueryRejection>,
) -> Result<StatusCode, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let (scope, name) = changeable(&scope, &name)?;
    let mut tx = api.store.begin(&s.tenant).await?;
    let t = target(&mut tx, &s, scope, Some(name), q.id.as_deref()).await?;
    let gone = sqlx::query(
        "delete from settings where tenant_id = current_setting('mandate.tenant', true) \
         and scope = $1 and scope_id = $2 and name = $3",
    )
    .bind(scope.as_str())
    .bind(&t.scope_id)
    .bind(name.as_str())
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if gone > 0 {
        publish_change(&mut tx, &s, name, t).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_settings_without_their_own_routes_change_here_and_only_in_their_scopes() {
        assert!(changeable("org", "threads.multiplayer").is_ok());
        assert!(changeable("space", "threads.multiplayer").is_ok());
        assert!(changeable("member", "approvals.channels").is_ok());
        for (scope, name) in [
            ("member", "threads.multiplayer"),
            ("org", "channels.enabled"),
            ("org", "channels.nope"),
            ("team", "threads.multiplayer"),
            ("org", "approvals.channels"),
        ] {
            assert!(changeable(scope, name).is_err(), "{scope} {name}");
        }
        assert!(Name::ApprovalsChannels.valid(&json!(["slack", "email"])));
        assert!(!Name::ApprovalsChannels.valid(&json!(["slack", "slack"])));
        assert!(!Name::ThreadsMultiplayer.valid(&json!("everyone")));
        assert!(!Name::ChannelsEnabled.valid(&json!(true)));
        // Agent tools: agent scope only where documented.
        assert!(changeable("agent", "schedules.run_mode").is_ok());
        assert!(changeable("agent", "schedules.creation").is_ok());
        assert!(changeable("space", "memory.spaces").is_ok());
        assert!(changeable("member", "ask_member.accept").is_ok());
        assert!(changeable("org", "memory.learning").is_ok());
        assert!(changeable("member", "memory.learning").is_ok());
        assert!(changeable("space", "memory.learning").is_err());
        assert!(changeable("agent", "memory.learning").is_err());
        assert!(Name::MemoryLearning.valid(&json!("off")));
        assert!(!Name::MemoryLearning.valid(&json!(true)));
        for (scope, name) in [
            ("agent", "tools.memory"),
            ("space", "tools.web_search"),
            ("org", "ask_member.accept"),
            ("member", "schedules.run_mode"),
        ] {
            assert!(changeable(scope, name).is_err(), "{scope} {name}");
        }
        assert!(Name::SchedulesRunMode.valid(&json!("read_only")));
        assert!(!Name::SchedulesRunMode.valid(&json!("everything")));
        assert!(Name::SchedulesCreation.valid(&json!("run")));
        assert!(!Name::SchedulesCreation.valid(&json!("on")));
        assert!(Name::ToolsWebSearch.valid(&json!("off")));
        assert!(!Name::ToolsWebSearch.valid(&json!(false)));
    }

    /// The settings named in the tables of docs/settings.md, in order.
    fn documented() -> Vec<String> {
        let doc = include_str!("../../docs/settings.md");
        let start = doc.find("## Channels").unwrap();
        doc[start..]
            .lines()
            .filter_map(|l| l.strip_prefix("| `")?.split('`').next())
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn the_doc_and_the_enum_list_the_same_settings() {
        let typed: Vec<String> = Name::ALL.iter().map(|n| n.as_str().to_owned()).collect();
        assert_eq!(
            documented(),
            typed,
            "docs/settings.md and settings::Name disagree"
        );
        for n in Name::ALL {
            assert_eq!(Name::parse(n.as_str()), Some(n));
        }
        assert_eq!(Name::parse("channels.unknown"), None);
    }

    #[test]
    fn defaults_are_the_documented_safe_choices() {
        assert_eq!(Streaming::default_for(ChannelKind::Slack), Streaming::On);
        assert_eq!(
            Streaming::default_for(ChannelKind::Whatsapp),
            Streaming::Off
        );
        assert_eq!(Streaming::default_for(ChannelKind::Sms), Streaming::Off);
        assert_eq!(Multiplayer::default(), Multiplayer::Join);
        assert_eq!(GuestToolCalls::default(), GuestToolCalls::Ask);
        assert_eq!(ThreadCards::default(), ThreadCards::Status);
        // Agent tools: on by default but the code sandbox and agent threads, schedule creation
        // asks, the run-mode ceiling is writes_ask.
        for n in Name::ALL.into_iter().filter(|n| n.is_switch()) {
            let want = if matches!(n, Name::ToolsCode | Name::ToolsAgentThreads) {
                "off"
            } else {
                "on"
            };
            assert_eq!(n.default_value(None), json!(want), "{n:?}");
        }
        assert_eq!(Name::SchedulesCreation.default_value(None), json!("ask"));
        assert_eq!(
            Name::SchedulesRunMode.default_value(None),
            json!("writes_ask")
        );
    }

    #[test]
    fn every_setting_changed_here_has_an_event_and_the_rest_have_their_own_routes() {
        for n in Name::ALL {
            assert_eq!(n.event().is_none(), n.own_routes(), "{n:?}");
        }
    }

    #[test]
    fn unknown_values_are_refused() {
        assert!(serde_json::from_str::<Multiplayer>("\"starter_only\"").is_ok());
        for bad in ["\"everyone\"", "\"JOIN\"", "1", "null"] {
            assert!(serde_json::from_str::<Multiplayer>(bad).is_err(), "{bad}");
            assert!(
                serde_json::from_str::<GuestToolCalls>(bad).is_err(),
                "{bad}"
            );
        }
        assert!(serde_json::from_str::<Vec<ApprovalChannel>>(r#"["slack","web"]"#).is_err());
    }
}
