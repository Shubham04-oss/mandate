//! Core events: a versioned envelope, written to the outbox in the caller's transaction and
//! signed when it is sent. `data` carries ids only, never text, arguments, emails or tokens.
pub mod consume;
pub mod contract;
pub mod email;
pub mod posthog;
pub mod prune;
pub mod publisher;
pub mod run;
pub mod sign;

pub use consume::{BatchHandler, Consumer, Handler, HandlerError, batch_consumer, consumer};
pub use run::start;

pub use crate::channels::ChannelKind;
use crate::composio::{App, Mode};
pub use crate::home_inbox::InboxApp;
use crate::ids::{AgentId, InvitationId, MemberId, SpaceId, TeamId, TenantId, ToolId};
pub use crate::policy::{Effect, RunMode};
use crate::store::{StoreError, Tx};
pub use crate::telemetry::TraceParent;
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use time::OffsetDateTime;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum NameError {
    #[error("invalid event source {0:?}")]
    Source(String),
    #[error("invalid event type {0:?}")]
    Type(String),
}

fn word(s: &str) -> bool {
    !s.is_empty() && s.len() <= 32 && s.chars().all(|c| c.is_ascii_lowercase() || c == '_')
}

/// `mandate.core`, or `mandate.app.<provider>` for app events.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct Source(String);

impl Source {
    pub const CORE: &'static str = "mandate.core";

    pub fn core() -> Source {
        Source(Self::CORE.to_owned())
    }

    pub fn parse(s: &str) -> Result<Source, NameError> {
        let ok = s == Self::CORE || s.strip_prefix("mandate.app.").is_some_and(word);
        ok.then(|| Source(s.to_owned()))
            .ok_or_else(|| NameError::Source(s.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// `<entity>.<verb>.v<N>`; a breaking change is a new version, never an edit.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub struct EventType(String);

impl EventType {
    pub fn parse(s: &str) -> Result<EventType, NameError> {
        let bad = || NameError::Type(s.to_owned());
        let mut parts = s.split('.');
        let (Some(entity), Some(verb), Some(v), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(bad());
        };
        let n = v.strip_prefix('v').ok_or_else(bad)?;
        let version_ok = !n.is_empty()
            && n.len() <= 4
            && !n.starts_with('0')
            && n.chars().all(|c| c.is_ascii_digit());
        if word(entity) && word(verb) && version_ok {
            Ok(EventType(s.to_owned()))
        } else {
            Err(bad())
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

macro_rules! parse_on_deserialize {
    ($t:ty) => {
        impl<'de> Deserialize<'de> for $t {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                <$t>::parse(&String::deserialize(d)?).map_err(serde::de::Error::custom)
            }
        }
        impl fmt::Display for $t {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}
parse_on_deserialize!(Source);
parse_on_deserialize!(EventType);

/// What a consumer sees, only after its signature, key and age were checked.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Envelope {
    pub id: Uuid,
    pub source: Source,
    pub r#type: EventType,
    pub tenant: TenantId,
    #[serde(with = "time::serde::rfc3339")]
    pub occurred_at: OffsetDateTime,
    pub data: serde_json::Value,
    /// The publishing span, so a subscriber's span joins its trace. Left out when absent, so an
    /// envelope without one signs and verifies exactly as before it existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traceparent: Option<TraceParent>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Approved,
    Denied,
}

/// How a person proved who they are; a later step (an emailed code, two-step) doesn't change it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SignInMethod {
    Password,
    MagicCode,
    Sso,
}

impl SignInMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            SignInMethod::Password => "password",
            SignInMethod::MagicCode => "magic_code",
            SignInMethod::Sso => "sso",
        }
    }
}

/// What changed about a chat (ORY-177): its owner renamed, pinned or archived it (or undid one),
/// or its agent titled it after the first reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ConversationChange {
    Renamed,
    Titled,
    Pinned,
    Unpinned,
    Archived,
    Unarchived,
}

impl ConversationChange {
    pub fn as_str(self) -> &'static str {
        match self {
            ConversationChange::Renamed => "renamed",
            ConversationChange::Titled => "titled",
            ConversationChange::Pinned => "pinned",
            ConversationChange::Unpinned => "unpinned",
            ConversationChange::Archived => "archived",
            ConversationChange::Unarchived => "unarchived",
        }
    }
}

/// A member's org role, as the WorkOS role slug names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Owner,
    Admin,
    Member,
}

impl Role {
    /// Any slug other than `owner` or `admin` (a custom role, a typo) grants nothing: member.
    pub fn from_workos(slug: &str) -> Role {
        match slug {
            "owner" => Role::Owner,
            "admin" => Role::Admin,
            _ => Role::Member,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Role::Owner => "owner",
            Role::Admin => "admin",
            Role::Member => "member",
        }
    }

    /// Owners can do everything admins can.
    pub fn is_admin(self) -> bool {
        matches!(self, Role::Owner | Role::Admin)
    }
}

/// Where a team comes from: made in Mandate, or a directory group (name and members read-only).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TeamSource {
    Manual,
    Directory,
}

impl TeamSource {
    pub fn as_str(self) -> &'static str {
        match self {
            TeamSource::Manual => "manual",
            TeamSource::Directory => "directory",
        }
    }
}

/// What changed about an agent: a team bot's name, description or pause (ORY-193), or any agent's
/// character (ORY-234); never the text itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentChange {
    Renamed,
    Described,
    Resumed,
    // The character it is drawn as (ORY-234); which one never leaves.
    Avatar,
}

impl AgentChange {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentChange::Renamed => "renamed",
            AgentChange::Described => "described",
            AgentChange::Resumed => "resumed",
            AgentChange::Avatar => "avatar",
        }
    }
}

/// Why a team or org admin turned a team bot off (ORY-193): paused until resumed, or removed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentOff {
    Paused,
    Removed,
}

impl AgentOff {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentOff::Paused => "paused",
            AgentOff::Removed => "removed",
        }
    }
}

/// What an agent is doing now (ORY-241), from its open chats; pause is the agent's own flag
/// (`agent.disabled.v1`), never this.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentState {
    Idle,
    Working,
    Waiting,
}

impl AgentState {
    pub fn as_str(self) -> &'static str {
        match self {
            AgentState::Idle => "idle",
            AgentState::Working => "working",
            AgentState::Waiting => "waiting",
        }
    }

    /// The stored form; anything else is idle.
    pub fn from_stored(s: &str) -> Self {
        match s {
            "working" => AgentState::Working,
            "waiting" => AgentState::Waiting,
            _ => AgentState::Idle,
        }
    }
}

/// Which setting changed; never its value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Setting {
    /// The member turned two-step (TOTP) on.
    TwoStep,
    /// `channels.streaming` (docs/settings.md), with the `kind` it applies to.
    ChannelStreaming,
    /// `threads.multiplayer`, for the org or one `space`.
    ThreadMultiplayer,
    /// `spaces.guest_tool_calls`, for the org or one `space`.
    GuestToolCalls,
    /// The member's `approvals.channels`.
    ApprovalChannels,
    /// `approvals.thread_cards`, for the org or one `space`.
    ThreadApprovalCards,
    /// `tools.web_search`.
    WebSearch,
    /// `tools.memory`.
    Memory,
    /// `memory.spaces`, for the org or one `space`.
    SpaceMemory,
    /// `memory.learning`, for the org or the member who changed their own.
    MemoryLearning,
    /// `tools.ask_member`.
    AskMember,
    /// The member's `ask_member.accept`.
    AskMemberAccept,
    /// `tools.schedules`.
    Schedules,
    /// `schedules.creation`, for the org or one `agent`.
    ScheduleCreation,
    /// `schedules.run_mode`, for the org or one `agent`.
    ScheduleRunMode,
    /// `tools.composio_skills`.
    ComposioSkills,
    /// `tools.code`.
    Code,
    /// `agents.helpers_max`.
    HelpersMax,
    /// `tools.agent_threads`.
    AgentThreads,
}

impl Setting {
    pub fn as_str(self) -> &'static str {
        match self {
            Setting::TwoStep => "two_step",
            Setting::ChannelStreaming => "channel_streaming",
            Setting::ThreadMultiplayer => "thread_multiplayer",
            Setting::GuestToolCalls => "guest_tool_calls",
            Setting::ApprovalChannels => "approval_channels",
            Setting::ThreadApprovalCards => "thread_approval_cards",
            Setting::WebSearch => "web_search",
            Setting::Memory => "memory",
            Setting::SpaceMemory => "space_memory",
            Setting::MemoryLearning => "memory_learning",
            Setting::AskMember => "ask_member",
            Setting::AskMemberAccept => "ask_member_accept",
            Setting::Schedules => "schedules",
            Setting::ScheduleCreation => "schedule_creation",
            Setting::ComposioSkills => "composio_skills",
            Setting::Code => "code",
            Setting::HelpersMax => "helpers_max",
            Setting::AgentThreads => "agent_threads",
            Setting::ScheduleRunMode => "schedule_run_mode",
        }
    }
}

/// How a turn ended (ORY-304).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TurnOutcome {
    Replied,
    Failed,
    /// A local AI app could not answer; the turn went on through Mandate's gateway.
    FellBack,
}

impl TurnOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            TurnOutcome::Replied => "replied",
            TurnOutcome::Failed => "failed",
            TurnOutcome::FellBack => "fell_back",
        }
    }
}

/// Why the output guard withheld an outgoing message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum WithheldReason {
    GuardBlocked,
    GuardError,
}

impl WithheldReason {
    pub fn as_str(self) -> &'static str {
        match self {
            WithheldReason::GuardBlocked => "guard_blocked",
            WithheldReason::GuardError => "guard_error",
        }
    }
}

/// Which email went out; never its content or address.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EmailTemplate {
    ApprovalRequested,
    // A member asked the recipient something through their agent (docs/tools.md 5.2). Not a doc
    // comment: schemars would emit `oneOf` for it, which the contract check rejects as non-additive.
    MemberRequest,
    // The asked member's operator drafted an answer that waits for them (ORY-212). Not a doc
    // comment, as above.
    MemberRequestHeld,
}

impl EmailTemplate {
    pub fn as_str(self) -> &'static str {
        match self {
            EmailTemplate::ApprovalRequested => "approval_requested",
            EmailTemplate::MemberRequest => "member_request",
            EmailTemplate::MemberRequestHeld => "member_request_held",
        }
    }

    pub fn parse(s: &str) -> Option<EmailTemplate> {
        match s {
            "approval_requested" => Some(EmailTemplate::ApprovalRequested),
            "member_request" => Some(EmailTemplate::MemberRequest),
            "member_request_held" => Some(EmailTemplate::MemberRequestHeld),
            _ => None,
        }
    }
}

/// Whose memory a record is (docs/tools.md 3.3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScope {
    Member,
    Space,
}

/// A schedule's state after a change; removal is its own event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleState {
    Active,
    Paused,
}

/// How a member request was answered: by the asked member, or drafted by their operator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AnswerVia {
    Direct,
    Operator,
}

/// Which way an answer went out (ORY-212): auto-sent because its draft used nothing private to
/// the asked member, the held draft sent as is or edited, or the asked member's own words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AnswerPath {
    Auto,
    Send,
    Edit,
    #[serde(rename = "self")]
    Own,
}

impl AnswerPath {
    pub fn as_str(self) -> &'static str {
        match self {
            AnswerPath::Auto => "auto",
            AnswerPath::Send => "send",
            AnswerPath::Edit => "edit",
            AnswerPath::Own => "self",
        }
    }
}

/// Who an answer may be shown to: the asker alone, or the thread it was asked in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Audience {
    Asker,
    Thread,
}

/// What a tool task waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskKind {
    BrowserHandoff,
    // A helper agent's work (ORY-229).
    Helper,
}

/// Which side of an agent thread a message came from (ORY-232).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadSide {
    Asker,
    Target,
}

impl ThreadSide {
    pub fn as_str(self) -> &'static str {
        match self {
            ThreadSide::Asker => "asker",
            ThreadSide::Target => "target",
        }
    }
}

/// How an agent thread ended: a side closed it, it ran out of time, or a removal ended it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ThreadEnd {
    Closed,
    Expired,
    Cancelled,
}

impl ThreadEnd {
    pub fn as_str(self) -> &'static str {
        match self {
            ThreadEnd::Closed => "closed",
            ThreadEnd::Expired => "expired",
            ThreadEnd::Cancelled => "cancelled",
        }
    }
}

/// How a tool task ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskOutcome {
    Done,
    Cancelled,
    Expired,
    Failed,
}

/// What the gate decided for a tool call. How a run then ended at the tool is `tool.failed.v1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CallOutcome {
    Ran,
    Asked,
    Refused,
}

impl CallOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            CallOutcome::Ran => "ran",
            CallOutcome::Asked => "asked",
            CallOutcome::Refused => "refused",
        }
    }
}

/// Whom a tool call was for: a member's agent, a scheduled run, or a team bot.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CallPrincipal {
    Member,
    Agent,
    Team,
}

impl CallPrincipal {
    pub fn as_str(self) -> &'static str {
        match self {
            CallPrincipal::Member => "member",
            CallPrincipal::Agent => "agent",
            CallPrincipal::Team => "team",
        }
    }
}

/// Who caused a lifecycle change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", content = "id", rename_all = "lowercase")]
pub enum Actor {
    Member(#[schemars(with = "String")] MemberId),
    Directory,
    System,
}

/// The core's events. The serde tag is the event type, so `data` decodes by type alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", content = "data")]
pub enum Event {
    #[serde(rename = "approval.requested.v1")]
    ApprovalRequested {
        approval: Uuid,
        #[schemars(with = "String")]
        agent: AgentId,
        /// The tool asked for; absent on events from before it was added.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        tool: Option<ToolId>,
    },
    #[serde(rename = "approval.decided.v1")]
    ApprovalDecided {
        approval: Uuid,
        decision: Decision,
        #[schemars(with = "String")]
        by: MemberId,
        /// Where the decision came from; absent on events from before channels.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        via: Option<ChannelKind>,
    },
    /// The expiry sweep found it undecided past `expires_at`.
    #[serde(rename = "approval.expired.v1")]
    ApprovalExpired { approval: Uuid },
    #[serde(rename = "conversation.started.v1")]
    ConversationStarted {
        conversation: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        channel: Option<ChannelKind>,
        /// The conversation this one continues (a handoff, or a thread whose session ended).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        handoff_from: Option<Uuid>,
    },
    /// eve replaced a stranded session; the conversation continues on the new one.
    #[serde(rename = "conversation.session_replaced.v1")]
    ConversationSessionReplaced { conversation: Uuid },
    /// A member spoke in the conversation for the first time.
    #[serde(rename = "conversation.joined.v1")]
    ConversationJoined {
        conversation: Uuid,
        #[schemars(with = "String")]
        member: MemberId,
    },
    /// A web turn settled, answered by `source`: Mandate's gateway or the member's own AI app.
    #[serde(rename = "conversation.turn_completed.v1")]
    ConversationTurnCompleted {
        conversation: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
        source: crate::assertion::ModelSource,
        outcome: TurnOutcome,
    },
    #[serde(rename = "channel.installed.v1")]
    ChannelInstalled {
        installation: Uuid,
        kind: ChannelKind,
        #[schemars(with = "String")]
        by: MemberId,
    },
    /// The installation's agent was set or cleared.
    #[serde(rename = "channel.updated.v1")]
    ChannelUpdated {
        installation: Uuid,
        kind: ChannelKind,
        #[schemars(with = "String")]
        by: MemberId,
    },
    /// An admin removed it, or the provider uninstalled the app or revoked its tokens.
    #[serde(rename = "channel.removed.v1")]
    ChannelRemoved {
        installation: Uuid,
        kind: ChannelKind,
        actor: Actor,
    },
    #[serde(rename = "channel_identity.linked.v1")]
    ChannelIdentityLinked {
        #[schemars(with = "String")]
        member: MemberId,
        kind: ChannelKind,
    },
    /// The member unlinked, or was removed from the org.
    #[serde(rename = "channel_identity.unlinked.v1")]
    ChannelIdentityUnlinked {
        #[schemars(with = "String")]
        member: MemberId,
        kind: ChannelKind,
        actor: Actor,
    },
    /// The provider accepted a card or its edit; `cause` is the event that asked for it, and an
    /// absent `member` is a thread card.
    #[serde(rename = "notification.sent.v1")]
    NotificationSent {
        kind: ChannelKind,
        cause: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval: Option<Uuid>,
    },
    /// The output guard withheld an outgoing message; an absent `member` means no single speaker.
    #[serde(rename = "message.withheld.v1")]
    MessageWithheld {
        #[schemars(with = "String")]
        agent: AgentId,
        kind: ChannelKind,
        reason: WithheldReason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        conversation: Option<Uuid>,
    },
    #[serde(rename = "conversation.finished.v1")]
    ConversationFinished { conversation: Uuid },
    /// A chat's title, pin or archive changed; `by` is absent when its agent titled it.
    #[serde(rename = "conversation.changed.v1")]
    ConversationChanged {
        conversation: Uuid,
        change: ConversationChange,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        by: Option<MemberId>,
    },
    /// A chat's owner shared it into `team` (ORY-208); the team's members read it from now on.
    #[serde(rename = "conversation.shared.v1")]
    ConversationShared {
        conversation: Uuid,
        #[schemars(with = "String")]
        team: TeamId,
        #[schemars(with = "String")]
        by: MemberId,
    },
    /// A chat's owner or a team admin unshared it from `team` (ORY-208).
    #[serde(rename = "conversation.unshared.v1")]
    ConversationUnshared {
        conversation: Uuid,
        #[schemars(with = "String")]
        team: TeamId,
        #[schemars(with = "String")]
        by: MemberId,
    },
    /// An org owner or admin (`by`) opened `owner`'s chat read-only under `access` (ORY-213).
    #[serde(rename = "conversation.admin_accessed.v1")]
    ConversationAdminAccessed {
        conversation: Uuid,
        access: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
        #[schemars(with = "String")]
        owner: MemberId,
    },
    #[serde(rename = "grant.created.v1")]
    GrantCreated { grant: Uuid },
    #[serde(rename = "grant.revoked.v1")]
    GrantRevoked { grant: Uuid },
    /// A decider of `approval` asked for a standing grant to `agent` (ORY-210); it grants nothing.
    #[serde(rename = "standing_suggestion.created.v1")]
    StandingSuggestionCreated {
        suggestion: Uuid,
        approval: Uuid,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        by: MemberId,
    },
    /// An org admin confirmed it; `grant` was created in the same transaction.
    #[serde(rename = "standing_suggestion.confirmed.v1")]
    StandingSuggestionConfirmed {
        suggestion: Uuid,
        grant: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
    },
    #[serde(rename = "standing_suggestion.declined.v1")]
    StandingSuggestionDeclined {
        suggestion: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
    },
    /// An admin enabled a Composio app (docs/tools.md 18.5).
    #[serde(rename = "tool_app.enabled.v1")]
    ToolAppEnabled {
        #[schemars(with = "String")]
        app: App,
        mode: Mode,
        #[schemars(with = "String")]
        actor: MemberId,
    },
    /// An admin changed an enabled app's mode, access preset or allow list.
    #[serde(rename = "tool_app.updated.v1")]
    ToolAppUpdated {
        #[schemars(with = "String")]
        app: App,
        #[schemars(with = "String")]
        actor: MemberId,
    },
    #[serde(rename = "tool_app.disabled.v1")]
    ToolAppDisabled {
        #[schemars(with = "String")]
        app: App,
        #[schemars(with = "String")]
        actor: MemberId,
    },
    /// A connection became active; `member` is its owner, `None` for the org's.
    #[serde(rename = "tool_connection.created.v1")]
    ToolConnectionCreated {
        connection: Uuid,
        #[schemars(with = "String")]
        app: App,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
    },
    /// A trigger was set on a connection (docs/tools.md 18.8).
    #[serde(rename = "tool_trigger.created.v1")]
    ToolTriggerCreated {
        trigger: Uuid,
        #[schemars(with = "String")]
        app: App,
    },
    #[serde(rename = "tool_trigger.removed.v1")]
    ToolTriggerRemoved {
        trigger: Uuid,
        #[schemars(with = "String")]
        app: App,
    },
    /// A trigger's event started a run; the event's content stays on the run, never here.
    #[serde(rename = "tool_trigger.fired.v1")]
    ToolTriggerFired { trigger: Uuid, run: Uuid },
    #[serde(rename = "tool_connection.removed.v1")]
    ToolConnectionRemoved {
        connection: Uuid,
        #[schemars(with = "String")]
        app: App,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
    },
    #[serde(rename = "member.created.v1")]
    MemberCreated {
        #[schemars(with = "String")]
        member: MemberId,
        actor: Actor,
    },
    #[serde(rename = "member.updated.v1")]
    MemberUpdated {
        #[schemars(with = "String")]
        member: MemberId,
        actor: Actor,
    },
    #[serde(rename = "member.removed.v1")]
    MemberRemoved {
        #[schemars(with = "String")]
        member: MemberId,
        actor: Actor,
    },
    /// The member's org role changed (in WorkOS, followed here, or through Mandate).
    #[serde(rename = "member.role_changed.v1")]
    MemberRoleChanged {
        #[schemars(with = "String")]
        member: MemberId,
        role: Role,
        actor: Actor,
    },
    #[serde(rename = "organization.created.v1")]
    OrganizationCreated { actor: Actor },
    /// A person joined by their own sign-up or first sign-in, not through the directory.
    #[serde(rename = "member.signed_up.v1")]
    MemberSignedUp {
        #[schemars(with = "String")]
        member: MemberId,
        method: SignInMethod,
    },
    /// A session was created.
    #[serde(rename = "member.signed_in.v1")]
    MemberSignedIn {
        #[schemars(with = "String")]
        member: MemberId,
        method: SignInMethod,
    },
    /// The member picked this organization (the envelope's tenant) from several.
    #[serde(rename = "organization.chosen.v1")]
    OrganizationChosen {
        #[schemars(with = "String")]
        member: MemberId,
    },
    #[serde(rename = "setting.changed.v1")]
    SettingChanged {
        #[schemars(with = "String")]
        by: MemberId,
        setting: Setting,
        /// The space a space-scoped setting was changed for.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        space: Option<SpaceId>,
        /// The channel kind a per-kind setting was changed for.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<ChannelKind>,
        /// The agent an agent-scoped setting was changed for.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        agent: Option<AgentId>,
    },
    /// SES accepted an email to the member; `cause` is the event that asked for it.
    #[serde(rename = "email.sent.v1")]
    EmailSent {
        #[schemars(with = "String")]
        member: MemberId,
        template: EmailTemplate,
        cause: Uuid,
    },
    /// The member's address bounced for good; it is now suppressed.
    #[serde(rename = "email.bounced.v1")]
    EmailBounced {
        #[schemars(with = "String")]
        member: MemberId,
        template: EmailTemplate,
    },
    /// The member marked an email as spam; their address is now suppressed.
    #[serde(rename = "email.complained.v1")]
    EmailComplained {
        #[schemars(with = "String")]
        member: MemberId,
        template: EmailTemplate,
    },
    /// The agent read a page in a member's conversation; the core keeps it for them to open.
    #[serde(rename = "document.recorded.v1")]
    DocumentRecorded {
        document: Uuid,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        member: MemberId,
        conversation: Uuid,
    },
    /// An agent linked a chat to one of a member's meetings on their Home timeline (ORY-242).
    #[serde(rename = "today.prep_linked.v1")]
    TodayPrepLinked {
        prep: Uuid,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        member: MemberId,
        conversation: Uuid,
    },
    /// A member's own agent filed a message from their app into their Home inbox (ORY-243).
    #[serde(rename = "inbox_item.added.v1")]
    InboxItemAdded {
        item: Uuid,
        app: InboxApp,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        member: MemberId,
    },
    /// The agent filed the same message again, updating its text or triage note.
    #[serde(rename = "inbox_item.updated.v1")]
    InboxItemUpdated {
        item: Uuid,
        app: InboxApp,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        member: MemberId,
    },
    /// The member marked an inbox item done.
    #[serde(rename = "inbox_item.done.v1")]
    InboxItemDone {
        item: Uuid,
        app: InboxApp,
        #[schemars(with = "String")]
        member: MemberId,
    },
    /// The member handed an inbox item to an agent, in a new chat with it attached.
    #[serde(rename = "inbox_item.handed.v1")]
    InboxItemHanded {
        item: Uuid,
        app: InboxApp,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        member: MemberId,
        conversation: Uuid,
    },
    /// The core wrote a screened memory record; `member` or `space` is whose it is.
    #[serde(rename = "memory.written.v1")]
    MemoryWritten {
        record: Uuid,
        scope: MemoryScope,
        #[schemars(with = "String")]
        agent: AgentId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        space: Option<SpaceId>,
    },
    /// A memory record was forgotten; recall stopped at commit, `memory-purge` deletes it.
    #[serde(rename = "memory.removed.v1")]
    MemoryRemoved { record: Uuid, actor: Actor },
    /// An admin added an entry to `team`'s memory on the web (ORY-211), typed or copied `from`
    /// one of their own member records.
    #[serde(rename = "memory.team_added.v1")]
    MemoryTeamAdded {
        record: Uuid,
        #[schemars(with = "String")]
        team: TeamId,
        actor: Actor,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<Uuid>,
    },
    /// The learning sweep found `conversation` quiet with messages not yet learned from and
    /// recorded learning pass `pass` (ORY-230); `memory-learn` runs it.
    #[serde(rename = "memory.learn_requested.v1")]
    MemoryLearnRequested { pass: Uuid, conversation: Uuid },
    /// Learning pass `pass` added `record` to its member's memory.
    #[serde(rename = "memory.learned.v1")]
    MemoryLearned { record: Uuid, pass: Uuid },
    /// Learning pass `pass` merged `from` into the new `record`; one event per merged record.
    #[serde(rename = "memory.merged.v1")]
    MemoryMerged {
        record: Uuid,
        from: Uuid,
        pass: Uuid,
    },
    /// Learning pass `pass` replaced `from`, no longer true, with the new `record`.
    #[serde(rename = "memory.superseded.v1")]
    MemorySuperseded {
        record: Uuid,
        from: Uuid,
        pass: Uuid,
    },
    /// Learning pass `pass` retired `record`, no longer true: hidden from recall, restorable for
    /// 30 days, then forgotten with `memory.removed.v1`.
    #[serde(rename = "memory.retired.v1")]
    MemoryRetired { record: Uuid, pass: Uuid },
    /// A record a learning pass had hidden is back in recall: its member restored it, or saved
    /// its text again.
    #[serde(rename = "memory.restored.v1")]
    MemoryRestored { record: Uuid, actor: Actor },
    /// A schedule was created (after its approval, if one was asked).
    #[serde(rename = "schedule.created.v1")]
    ScheduleCreated {
        schedule: Uuid,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        by: MemberId,
        run_mode: RunMode,
        target: ChannelKind,
    },
    /// Paused, resumed or its mode lowered; absent fields did not change.
    #[serde(rename = "schedule.updated.v1")]
    ScheduleUpdated {
        schedule: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        state: Option<ScheduleState>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_mode: Option<RunMode>,
    },
    #[serde(rename = "schedule.removed.v1")]
    ScheduleRemoved { schedule: Uuid, actor: Actor },
    /// A firing started run `run` of the schedule.
    #[serde(rename = "schedule.fired.v1")]
    ScheduleFired { schedule: Uuid, run: Uuid },
    /// `ask_member`: `from` asked `to` through `agent`; `hop` counts delegated asks (0 to 2).
    #[serde(rename = "member_request.created.v1")]
    MemberRequestCreated {
        request: Uuid,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        from: MemberId,
        #[schemars(with = "String")]
        to: MemberId,
        hop: u8,
    },
    /// The asked member handed the request to their operator to draft.
    #[serde(rename = "member_request.delegated.v1")]
    MemberRequestDelegated {
        request: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
    },
    /// `path` is absent on answers from before brokered answers (ORY-212).
    #[serde(rename = "member_request.answered.v1")]
    MemberRequestAnswered {
        request: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
        via: AnswerVia,
        audience: Audience,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<AnswerPath>,
    },
    /// The operator's draft used something private to `by`, so it waits for them (ORY-212).
    #[serde(rename = "member_request.held.v1")]
    MemberRequestHeld {
        request: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
    },
    #[serde(rename = "member_request.declined.v1")]
    MemberRequestDeclined {
        request: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
    },
    /// The pending sweep found it unanswered past its expiry.
    #[serde(rename = "member_request.expired.v1")]
    MemberRequestExpired { request: Uuid },
    /// The asker cancelled it, or a member was removed.
    #[serde(rename = "member_request.cancelled.v1")]
    MemberRequestCancelled { request: Uuid, actor: Actor },
    #[serde(rename = "tool_task.created.v1")]
    ToolTaskCreated {
        task: Uuid,
        kind: TaskKind,
        #[schemars(with = "String")]
        agent: AgentId,
    },
    #[serde(rename = "tool_task.completed.v1")]
    ToolTaskCompleted { task: Uuid, outcome: TaskOutcome },
    /// A helper's parent changed its instructions (ORY-229); the text is in the store, never here.
    #[serde(rename = "tool_task.updated.v1")]
    ToolTaskUpdated { task: Uuid },
    /// An agent asked another through the core (ORY-232); `hop` 1 when asked from inside a thread.
    #[serde(rename = "agent_thread.opened.v1")]
    AgentThreadOpened {
        thread: Uuid,
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        target: AgentId,
        hop: u8,
    },
    /// A message went to the other side; its text stays in the store.
    #[serde(rename = "agent_message.posted.v1")]
    AgentMessagePosted {
        thread: Uuid,
        message: Uuid,
        side: ThreadSide,
    },
    /// A reply used something private to its owner, so it waits for them.
    #[serde(rename = "agent_message.held.v1")]
    AgentMessageHeld { thread: Uuid, message: Uuid },
    /// The owner sent a held reply as drafted (`send`) or edited (`edit`).
    #[serde(rename = "agent_message.released.v1")]
    AgentMessageReleased {
        thread: Uuid,
        message: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
        path: AnswerPath,
    },
    #[serde(rename = "agent_message.declined.v1")]
    AgentMessageDeclined {
        thread: Uuid,
        message: Uuid,
        #[schemars(with = "String")]
        by: MemberId,
    },
    #[serde(rename = "agent_thread.closed.v1")]
    AgentThreadClosed { thread: Uuid, reason: ThreadEnd },
    /// A WorkOS invitation to the organization was sent, for `role` on joining.
    #[serde(rename = "invite.sent.v1")]
    InviteSent {
        #[schemars(with = "String")]
        invitation: InvitationId,
        role: Role,
        actor: Actor,
    },
    #[serde(rename = "invite.resent.v1")]
    InviteResent {
        #[schemars(with = "String")]
        invitation: InvitationId,
        actor: Actor,
    },
    #[serde(rename = "invite.revoked.v1")]
    InviteRevoked {
        #[schemars(with = "String")]
        invitation: InvitationId,
        actor: Actor,
    },
    /// `asker` said a mention means this node (ORY-110); the mention itself never leaves.
    #[serde(rename = "directory.pick_confirmed.v1")]
    DirectoryPickConfirmed {
        #[schemars(with = "String")]
        asker: MemberId,
        target_kind: crate::directory::Kind,
        target: String,
    },
    /// Renamed by its owner or an org owner or admin (ORY-176); the name itself never leaves.
    #[serde(rename = "agent.renamed.v1")]
    AgentRenamed {
        #[schemars(with = "String")]
        agent: AgentId,
        actor: Actor,
    },
    /// A team or org admin made a bot for `team` (ORY-193), with no grants.
    #[serde(rename = "agent.created.v1")]
    AgentCreated {
        #[schemars(with = "String")]
        agent: AgentId,
        #[schemars(with = "String")]
        team: TeamId,
        actor: Actor,
    },
    /// A team bot renamed, described or resumed (ORY-193); one event per change.
    #[serde(rename = "agent.updated.v1")]
    AgentUpdated {
        #[schemars(with = "String")]
        agent: AgentId,
        change: AgentChange,
        actor: Actor,
    },
    /// A team bot paused or removed (ORY-193); a removal's unspent approvals and grants went with it.
    #[serde(rename = "agent.disabled.v1")]
    AgentDisabled {
        #[schemars(with = "String")]
        agent: AgentId,
        reason: AgentOff,
        actor: Actor,
    },
    /// The agent started working, began waiting on someone, or went idle (ORY-241); never the task.
    #[serde(rename = "agent.state_changed.v1")]
    AgentStateChanged {
        #[schemars(with = "String")]
        agent: AgentId,
        state: AgentState,
    },
    #[serde(rename = "team.created.v1")]
    TeamCreated {
        #[schemars(with = "String")]
        team: TeamId,
        source: TeamSource,
        actor: Actor,
    },
    /// Renamed, or its approvals rule or instructions changed; with `member`, that member's team
    /// role or approver flag.
    #[serde(rename = "team.updated.v1")]
    TeamUpdated {
        #[schemars(with = "String")]
        team: TeamId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
        actor: Actor,
    },
    /// Its members, grants and bots' approvals are gone and its bots disabled, in the same transaction.
    #[serde(rename = "team.deleted.v1")]
    TeamDeleted {
        #[schemars(with = "String")]
        team: TeamId,
        actor: Actor,
    },
    #[serde(rename = "team.member_added.v1")]
    TeamMemberAdded {
        #[schemars(with = "String")]
        team: TeamId,
        #[schemars(with = "String")]
        member: MemberId,
        actor: Actor,
    },
    /// Not published when a member leaves the org: `member.removed.v1` covers all their teams.
    #[serde(rename = "team.member_removed.v1")]
    TeamMemberRemoved {
        #[schemars(with = "String")]
        team: TeamId,
        #[schemars(with = "String")]
        member: MemberId,
        actor: Actor,
    },
    /// `team`'s daily digest (ORY-218) is ready for its members; its counts are on the row.
    #[serde(rename = "team.digest_ready.v1")]
    TeamDigestReady {
        digest: Uuid,
        #[schemars(with = "String")]
        team: TeamId,
    },
    /// One per gated tool call (ORY-142), published with the gate's decision. `member` is the
    /// speaker (none for a scheduled run, or when the gate could not read who the call was for);
    /// `approval` is the one asked for or spent.
    #[serde(rename = "tool.called.v1")]
    ToolCalled {
        #[schemars(with = "String")]
        tool: ToolId,
        effect: Effect,
        outcome: CallOutcome,
        #[schemars(with = "String")]
        agent: AgentId,
        principal: CallPrincipal,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
        /// The gate's reason code, when refused.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        refusal: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval: Option<Uuid>,
    },
    /// A run the gate allowed (`tool.called.v1` `ran`) that did not succeed at the tool (ORY-142).
    /// `reason` is the tool's own refusal code, `invalid_args` or `backend`.
    #[serde(rename = "tool.failed.v1")]
    ToolFailed {
        #[schemars(with = "String")]
        tool: ToolId,
        #[schemars(with = "String")]
        agent: AgentId,
        principal: CallPrincipal,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[schemars(with = "Option<String>")]
        member: Option<MemberId>,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        approval: Option<Uuid>,
    },
}

#[derive(Debug, thiserror::Error)]
#[error("event data does not match its type: {0}")]
pub struct DecodeError(#[from] serde_json::Error);

impl Event {
    pub fn event_type(&self) -> &'static str {
        match self {
            Event::ApprovalRequested { .. } => "approval.requested.v1",
            Event::ApprovalDecided { .. } => "approval.decided.v1",
            Event::ApprovalExpired { .. } => "approval.expired.v1",
            Event::ConversationStarted { .. } => "conversation.started.v1",
            Event::ConversationSessionReplaced { .. } => "conversation.session_replaced.v1",
            Event::ConversationJoined { .. } => "conversation.joined.v1",
            Event::ConversationTurnCompleted { .. } => "conversation.turn_completed.v1",
            Event::ChannelInstalled { .. } => "channel.installed.v1",
            Event::ChannelUpdated { .. } => "channel.updated.v1",
            Event::ChannelRemoved { .. } => "channel.removed.v1",
            Event::ChannelIdentityLinked { .. } => "channel_identity.linked.v1",
            Event::ChannelIdentityUnlinked { .. } => "channel_identity.unlinked.v1",
            Event::NotificationSent { .. } => "notification.sent.v1",
            Event::MessageWithheld { .. } => "message.withheld.v1",
            Event::ConversationFinished { .. } => "conversation.finished.v1",
            Event::ConversationChanged { .. } => "conversation.changed.v1",
            Event::ConversationShared { .. } => "conversation.shared.v1",
            Event::ConversationUnshared { .. } => "conversation.unshared.v1",
            Event::ConversationAdminAccessed { .. } => "conversation.admin_accessed.v1",
            Event::GrantCreated { .. } => "grant.created.v1",
            Event::GrantRevoked { .. } => "grant.revoked.v1",
            Event::StandingSuggestionCreated { .. } => "standing_suggestion.created.v1",
            Event::StandingSuggestionConfirmed { .. } => "standing_suggestion.confirmed.v1",
            Event::StandingSuggestionDeclined { .. } => "standing_suggestion.declined.v1",
            Event::ToolAppEnabled { .. } => "tool_app.enabled.v1",
            Event::ToolAppUpdated { .. } => "tool_app.updated.v1",
            Event::ToolAppDisabled { .. } => "tool_app.disabled.v1",
            Event::ToolConnectionCreated { .. } => "tool_connection.created.v1",
            Event::ToolConnectionRemoved { .. } => "tool_connection.removed.v1",
            Event::ToolTriggerCreated { .. } => "tool_trigger.created.v1",
            Event::ToolTriggerRemoved { .. } => "tool_trigger.removed.v1",
            Event::ToolTriggerFired { .. } => "tool_trigger.fired.v1",
            Event::MemberCreated { .. } => "member.created.v1",
            Event::MemberUpdated { .. } => "member.updated.v1",
            Event::MemberRemoved { .. } => "member.removed.v1",
            Event::MemberRoleChanged { .. } => "member.role_changed.v1",
            Event::OrganizationCreated { .. } => "organization.created.v1",
            Event::MemberSignedUp { .. } => "member.signed_up.v1",
            Event::MemberSignedIn { .. } => "member.signed_in.v1",
            Event::OrganizationChosen { .. } => "organization.chosen.v1",
            Event::SettingChanged { .. } => "setting.changed.v1",
            Event::EmailSent { .. } => "email.sent.v1",
            Event::EmailBounced { .. } => "email.bounced.v1",
            Event::EmailComplained { .. } => "email.complained.v1",
            Event::DocumentRecorded { .. } => "document.recorded.v1",
            Event::TodayPrepLinked { .. } => "today.prep_linked.v1",
            Event::InboxItemAdded { .. } => "inbox_item.added.v1",
            Event::InboxItemUpdated { .. } => "inbox_item.updated.v1",
            Event::InboxItemDone { .. } => "inbox_item.done.v1",
            Event::InboxItemHanded { .. } => "inbox_item.handed.v1",
            Event::MemoryWritten { .. } => "memory.written.v1",
            Event::MemoryRemoved { .. } => "memory.removed.v1",
            Event::MemoryTeamAdded { .. } => "memory.team_added.v1",
            Event::MemoryLearnRequested { .. } => "memory.learn_requested.v1",
            Event::MemoryLearned { .. } => "memory.learned.v1",
            Event::MemoryMerged { .. } => "memory.merged.v1",
            Event::MemorySuperseded { .. } => "memory.superseded.v1",
            Event::MemoryRetired { .. } => "memory.retired.v1",
            Event::MemoryRestored { .. } => "memory.restored.v1",
            Event::ScheduleCreated { .. } => "schedule.created.v1",
            Event::ScheduleUpdated { .. } => "schedule.updated.v1",
            Event::ScheduleRemoved { .. } => "schedule.removed.v1",
            Event::ScheduleFired { .. } => "schedule.fired.v1",
            Event::MemberRequestCreated { .. } => "member_request.created.v1",
            Event::MemberRequestDelegated { .. } => "member_request.delegated.v1",
            Event::MemberRequestAnswered { .. } => "member_request.answered.v1",
            Event::MemberRequestHeld { .. } => "member_request.held.v1",
            Event::MemberRequestDeclined { .. } => "member_request.declined.v1",
            Event::MemberRequestExpired { .. } => "member_request.expired.v1",
            Event::MemberRequestCancelled { .. } => "member_request.cancelled.v1",
            Event::ToolTaskCreated { .. } => "tool_task.created.v1",
            Event::ToolTaskCompleted { .. } => "tool_task.completed.v1",
            Event::ToolTaskUpdated { .. } => "tool_task.updated.v1",
            Event::AgentThreadOpened { .. } => "agent_thread.opened.v1",
            Event::AgentMessagePosted { .. } => "agent_message.posted.v1",
            Event::AgentMessageHeld { .. } => "agent_message.held.v1",
            Event::AgentMessageReleased { .. } => "agent_message.released.v1",
            Event::AgentMessageDeclined { .. } => "agent_message.declined.v1",
            Event::AgentThreadClosed { .. } => "agent_thread.closed.v1",
            Event::InviteSent { .. } => "invite.sent.v1",
            Event::InviteResent { .. } => "invite.resent.v1",
            Event::InviteRevoked { .. } => "invite.revoked.v1",
            Event::DirectoryPickConfirmed { .. } => "directory.pick_confirmed.v1",
            Event::AgentRenamed { .. } => "agent.renamed.v1",
            Event::AgentCreated { .. } => "agent.created.v1",
            Event::AgentUpdated { .. } => "agent.updated.v1",
            Event::AgentDisabled { .. } => "agent.disabled.v1",
            Event::AgentStateChanged { .. } => "agent.state_changed.v1",
            Event::TeamCreated { .. } => "team.created.v1",
            Event::TeamUpdated { .. } => "team.updated.v1",
            Event::TeamDeleted { .. } => "team.deleted.v1",
            Event::TeamMemberAdded { .. } => "team.member_added.v1",
            Event::TeamMemberRemoved { .. } => "team.member_removed.v1",
            Event::TeamDigestReady { .. } => "team.digest_ready.v1",
            Event::ToolCalled { .. } => "tool.called.v1",
            Event::ToolFailed { .. } => "tool.failed.v1",
        }
    }

    /// The `data` object of the envelope.
    pub fn data(&self) -> serde_json::Value {
        // Ids, uuids and unit enums always serialize.
        match serde_json::to_value(self) {
            Ok(serde_json::Value::Object(mut m)) => m.remove("data").unwrap_or_default(),
            _ => serde_json::Value::Null,
        }
    }

    /// The typed event inside a verified envelope.
    pub fn from_envelope(env: &Envelope) -> Result<Event, DecodeError> {
        Ok(serde_json::from_value(serde_json::json!({
            "type": env.r#type.as_str(),
            "data": env.data,
        }))?)
    }
}

/// The narrowest scope a type's consumers need in order, inside its tenant (docs/events.md
/// rule 6): the publisher's FIFO group. `Tenant` where a consumer relies on order across entities.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderKey {
    Tenant,
    Approval(Uuid),
    Conversation(Uuid),
    Installation(Uuid),
    Trigger(Uuid),
    Item(Uuid),
    Schedule(Uuid),
    Request(Uuid),
    Task(Uuid),
    Thread(Uuid),
}

impl OrderKey {
    /// The scope's name and id; `None` for the tenant itself.
    pub fn scope(self) -> Option<(&'static str, Uuid)> {
        Some(match self {
            OrderKey::Tenant => return None,
            OrderKey::Approval(id) => ("approval", id),
            OrderKey::Conversation(id) => ("conversation", id),
            OrderKey::Installation(id) => ("installation", id),
            OrderKey::Trigger(id) => ("trigger", id),
            OrderKey::Item(id) => ("item", id),
            OrderKey::Schedule(id) => ("schedule", id),
            OrderKey::Request(id) => ("request", id),
            OrderKey::Task(id) => ("task", id),
            OrderKey::Thread(id) => ("thread", id),
        })
    }
}

impl Event {
    /// Exhaustive, so a new type must choose; the tenant unless its consumers only need order
    /// within one entity.
    pub fn order_key(&self) -> OrderKey {
        use OrderKey as K;
        match self {
            Event::ApprovalRequested { approval, .. }
            | Event::ApprovalDecided { approval, .. }
            | Event::ApprovalExpired { approval } => K::Approval(*approval),
            Event::ConversationStarted { conversation, .. }
            | Event::ConversationSessionReplaced { conversation }
            | Event::ConversationJoined { conversation, .. }
            | Event::ConversationTurnCompleted { conversation, .. }
            | Event::ConversationFinished { conversation }
            | Event::ConversationChanged { conversation, .. }
            | Event::ConversationShared { conversation, .. }
            | Event::ConversationUnshared { conversation, .. }
            | Event::ConversationAdminAccessed { conversation, .. }
            | Event::DocumentRecorded { conversation, .. }
            | Event::TodayPrepLinked { conversation, .. } => K::Conversation(*conversation),
            Event::ChannelInstalled { installation, .. }
            | Event::ChannelUpdated { installation, .. }
            | Event::ChannelRemoved { installation, .. } => K::Installation(*installation),
            // A trigger's runs start in the order its events arrived.
            Event::ToolTriggerCreated { trigger, .. }
            | Event::ToolTriggerRemoved { trigger, .. }
            | Event::ToolTriggerFired { trigger, .. } => K::Trigger(*trigger),
            Event::InboxItemAdded { item, .. }
            | Event::InboxItemUpdated { item, .. }
            | Event::InboxItemDone { item, .. }
            | Event::InboxItemHanded { item, .. } => K::Item(*item),
            Event::ScheduleCreated { schedule, .. }
            | Event::ScheduleUpdated { schedule, .. }
            | Event::ScheduleRemoved { schedule, .. }
            | Event::ScheduleFired { schedule, .. } => K::Schedule(*schedule),
            Event::MemberRequestCreated { request, .. }
            | Event::MemberRequestDelegated { request, .. }
            | Event::MemberRequestAnswered { request, .. }
            | Event::MemberRequestHeld { request, .. }
            | Event::MemberRequestDeclined { request, .. }
            | Event::MemberRequestExpired { request }
            | Event::MemberRequestCancelled { request, .. } => K::Request(*request),
            Event::ToolTaskCreated { task, .. }
            | Event::ToolTaskCompleted { task, .. }
            | Event::ToolTaskUpdated { task } => K::Task(*task),
            Event::AgentThreadOpened { thread, .. }
            | Event::AgentMessagePosted { thread, .. }
            | Event::AgentMessageHeld { thread, .. }
            | Event::AgentMessageReleased { thread, .. }
            | Event::AgentMessageDeclined { thread, .. }
            | Event::AgentThreadClosed { thread, .. } => K::Thread(*thread),
            // memory-purge takes memory.removed with member.removed; a learning pass merges
            // across its member's records; grants, members, teams and settings change in sequences
            // that span entities.
            Event::ChannelIdentityLinked { .. }
            | Event::ChannelIdentityUnlinked { .. }
            | Event::NotificationSent { .. }
            | Event::MessageWithheld { .. }
            | Event::GrantCreated { .. }
            | Event::GrantRevoked { .. }
            | Event::StandingSuggestionCreated { .. }
            | Event::StandingSuggestionConfirmed { .. }
            | Event::StandingSuggestionDeclined { .. }
            | Event::ToolAppEnabled { .. }
            | Event::ToolAppUpdated { .. }
            | Event::ToolAppDisabled { .. }
            | Event::ToolConnectionCreated { .. }
            | Event::ToolConnectionRemoved { .. }
            | Event::MemberCreated { .. }
            | Event::MemberUpdated { .. }
            | Event::MemberRemoved { .. }
            | Event::MemberRoleChanged { .. }
            | Event::OrganizationCreated { .. }
            | Event::MemberSignedUp { .. }
            | Event::MemberSignedIn { .. }
            | Event::OrganizationChosen { .. }
            | Event::SettingChanged { .. }
            | Event::EmailSent { .. }
            | Event::EmailBounced { .. }
            | Event::EmailComplained { .. }
            | Event::MemoryWritten { .. }
            | Event::MemoryRemoved { .. }
            | Event::MemoryTeamAdded { .. }
            | Event::MemoryLearnRequested { .. }
            | Event::MemoryLearned { .. }
            | Event::MemoryMerged { .. }
            | Event::MemorySuperseded { .. }
            | Event::MemoryRetired { .. }
            | Event::MemoryRestored { .. }
            | Event::InviteSent { .. }
            | Event::InviteResent { .. }
            | Event::InviteRevoked { .. }
            | Event::DirectoryPickConfirmed { .. }
            | Event::AgentRenamed { .. }
            | Event::AgentCreated { .. }
            | Event::AgentUpdated { .. }
            | Event::AgentDisabled { .. }
            | Event::AgentStateChanged { .. }
            | Event::TeamCreated { .. }
            | Event::TeamUpdated { .. }
            | Event::TeamDeleted { .. }
            | Event::TeamMemberAdded { .. }
            | Event::TeamMemberRemoved { .. }
            | Event::TeamDigestReady { .. }
            | Event::ToolCalled { .. }
            | Event::ToolFailed { .. } => K::Tenant,
        }
    }
}

impl Event {
    /// The member and actor of a people-lifecycle event, which `publish` also records in
    /// `lifecycle_log`; `None` for every other event. Invites are not joins or leaves (the
    /// invitee is no member yet): the join is logged by `member.created.v1` on acceptance.
    fn lifecycle(&self) -> Option<(Option<&MemberId>, &Actor)> {
        match self {
            Event::MemberCreated { member, actor }
            | Event::MemberUpdated { member, actor }
            | Event::MemberRemoved { member, actor }
            | Event::MemberRoleChanged { member, actor, .. } => Some((Some(member), actor)),
            Event::OrganizationCreated { actor } => Some((None, actor)),
            _ => None,
        }
    }
}

/// Writes the event to the outbox (and a lifecycle event to `lifecycle_log`) in the caller's
/// transaction, so it is published exactly when the change commits. The tenant is the
/// transaction's; a transaction without one fails. The current span's `traceparent` goes with it.
pub async fn publish(tx: &mut Tx, event: Event) -> Result<(), StoreError> {
    let id = Uuid::new_v4();
    let traceparent = TraceParent::current();
    sqlx::query(
        "insert into outbox (tenant_id, id, type, data, traceparent) \
         values (nullif(current_setting('mandate.tenant', true), ''), $1, $2, $3, $4)",
    )
    .bind(id)
    .bind(event.event_type())
    .bind(sqlx::types::Json(event.data()))
    .bind(traceparent.as_ref().map(TraceParent::as_str))
    .execute(&mut **tx)
    .await?;
    if let Some((member, actor)) = event.lifecycle() {
        let (kind, actor_member) = match actor {
            Actor::Member(m) => ("member", Some(m.as_str())),
            Actor::Directory => ("directory", None),
            Actor::System => ("system", None),
        };
        sqlx::query(
            "insert into lifecycle_log (tenant_id, event_id, type, member, actor_kind, actor_member) \
             values (nullif(current_setting('mandate.tenant', true), ''), $1, $2, $3, $4, $5)",
        )
        .bind(id)
        .bind(event.event_type())
        .bind(member.map(MemberId::as_str))
        .bind(kind)
        .bind(actor_member)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// The wire form, for the checked-in JSON Schema only.
#[allow(dead_code)]
#[derive(JsonSchema)]
#[schemars(title = "mandate event v1")]
struct Wire {
    id: Uuid,
    /// `mandate.core`, or `mandate.app.<provider>`.
    source: String,
    tenant: String,
    /// RFC 3339.
    occurred_at: String,
    /// Names the Ed25519 key that signed the envelope; it belongs to one source.
    kid: String,
    /// Ed25519 over the canonical JSON (sorted keys, no whitespace) of every other field,
    /// base64url without padding.
    signature: String,
    /// W3C `traceparent` of the span that published the event (ids only); absent on events
    /// published outside a trace and on events from before it existed.
    traceparent: Option<String>,
    #[serde(flatten)]
    event: Event,
}

pub fn schema() -> serde_json::Value {
    serde_json::to_value(schemars::schema_for!(Wire)).unwrap_or_default()
}

#[cfg(test)]
pub(crate) fn samples() -> Vec<Event> {
    let m = MemberId::parse("m1").unwrap();
    let u = Uuid::nil();
    vec![
        Event::ApprovalRequested {
            approval: u,
            agent: AgentId::parse("a1").unwrap(),
            tool: Some(ToolId::parse("composio.gmail.send_email").unwrap()),
        },
        Event::ApprovalDecided {
            approval: u,
            decision: Decision::Approved,
            by: m.clone(),
            via: Some(ChannelKind::Slack),
        },
        Event::ApprovalExpired { approval: u },
        Event::ConversationStarted {
            conversation: u,
            channel: Some(ChannelKind::Whatsapp),
            handoff_from: Some(u),
        },
        Event::ConversationSessionReplaced { conversation: u },
        Event::ConversationJoined {
            conversation: u,
            member: m.clone(),
        },
        Event::ConversationTurnCompleted {
            conversation: u,
            member: Some(m.clone()),
            source: crate::assertion::ModelSource::LocalClaude,
            outcome: TurnOutcome::FellBack,
        },
        Event::ConversationFinished { conversation: u },
        Event::ConversationChanged {
            conversation: u,
            change: ConversationChange::Renamed,
            by: Some(m.clone()),
        },
        Event::ConversationShared {
            conversation: u,
            team: TeamId::parse("eng").unwrap(),
            by: m.clone(),
        },
        Event::ConversationUnshared {
            conversation: u,
            team: TeamId::parse("eng").unwrap(),
            by: m.clone(),
        },
        Event::ConversationAdminAccessed {
            conversation: u,
            access: u,
            by: m.clone(),
            owner: MemberId::parse("m2").unwrap(),
        },
        Event::ChannelInstalled {
            installation: u,
            kind: ChannelKind::Slack,
            by: m.clone(),
        },
        Event::ChannelUpdated {
            installation: u,
            kind: ChannelKind::Slack,
            by: m.clone(),
        },
        Event::ChannelRemoved {
            installation: u,
            kind: ChannelKind::Sms,
            actor: Actor::System,
        },
        Event::ChannelIdentityLinked {
            member: m.clone(),
            kind: ChannelKind::Whatsapp,
        },
        Event::ChannelIdentityUnlinked {
            member: m.clone(),
            kind: ChannelKind::Slack,
            actor: Actor::Directory,
        },
        Event::NotificationSent {
            kind: ChannelKind::Slack,
            cause: u,
            member: Some(m.clone()),
            approval: Some(u),
        },
        Event::MessageWithheld {
            agent: AgentId::parse("a1").unwrap(),
            kind: ChannelKind::Slack,
            reason: WithheldReason::GuardBlocked,
            member: Some(m.clone()),
            conversation: Some(u),
        },
        Event::GrantCreated { grant: u },
        Event::GrantRevoked { grant: u },
        Event::StandingSuggestionCreated {
            suggestion: u,
            approval: u,
            agent: AgentId::parse("a1").unwrap(),
            by: m.clone(),
        },
        Event::StandingSuggestionConfirmed {
            suggestion: u,
            grant: u,
            by: m.clone(),
        },
        Event::StandingSuggestionDeclined {
            suggestion: u,
            by: m.clone(),
        },
        Event::ToolAppEnabled {
            app: App::parse("gmail").unwrap(),
            mode: Mode::Member,
            actor: m.clone(),
        },
        Event::ToolAppUpdated {
            app: App::parse("gmail").unwrap(),
            actor: m.clone(),
        },
        Event::ToolAppDisabled {
            app: App::parse("gmail").unwrap(),
            actor: m.clone(),
        },
        Event::ToolConnectionCreated {
            connection: u,
            app: App::parse("gmail").unwrap(),
            member: Some(m.clone()),
        },
        Event::ToolConnectionRemoved {
            connection: u,
            app: App::parse("gmail").unwrap(),
            member: None,
        },
        Event::ToolTriggerCreated {
            trigger: u,
            app: App::parse("gmail").unwrap(),
        },
        Event::ToolTriggerRemoved {
            trigger: u,
            app: App::parse("gmail").unwrap(),
        },
        Event::ToolTriggerFired { trigger: u, run: u },
        Event::MemberCreated {
            member: m.clone(),
            actor: Actor::Member(m.clone()),
        },
        Event::MemberUpdated {
            member: m.clone(),
            actor: Actor::Directory,
        },
        Event::MemberRemoved {
            member: m.clone(),
            actor: Actor::System,
        },
        Event::MemberRoleChanged {
            member: m.clone(),
            role: Role::Owner,
            actor: Actor::Member(m.clone()),
        },
        Event::OrganizationCreated {
            actor: Actor::Member(m.clone()),
        },
        Event::MemberSignedUp {
            member: m.clone(),
            method: SignInMethod::Password,
        },
        Event::MemberSignedIn {
            member: m.clone(),
            method: SignInMethod::MagicCode,
        },
        Event::OrganizationChosen { member: m.clone() },
        Event::SettingChanged {
            by: m.clone(),
            setting: Setting::ThreadMultiplayer,
            space: Some(SpaceId::parse("sp-0123456789abcdef0123456789abcdef").unwrap()),
            kind: Some(ChannelKind::Slack),
            agent: Some(AgentId::parse("a1").unwrap()),
        },
        Event::EmailSent {
            member: m.clone(),
            template: EmailTemplate::ApprovalRequested,
            cause: u,
        },
        Event::EmailBounced {
            member: m.clone(),
            template: EmailTemplate::ApprovalRequested,
        },
        Event::EmailComplained {
            member: m.clone(),
            template: EmailTemplate::MemberRequest,
        },
        Event::DocumentRecorded {
            document: u,
            agent: AgentId::parse("a1").unwrap(),
            member: m.clone(),
            conversation: u,
        },
        Event::TodayPrepLinked {
            prep: u,
            agent: AgentId::parse("a1").unwrap(),
            member: m.clone(),
            conversation: u,
        },
        Event::InboxItemAdded {
            item: u,
            app: InboxApp::Gmail,
            agent: AgentId::parse("a1").unwrap(),
            member: m.clone(),
        },
        Event::InboxItemUpdated {
            item: u,
            app: InboxApp::Slack,
            agent: AgentId::parse("a1").unwrap(),
            member: m.clone(),
        },
        Event::InboxItemDone {
            item: u,
            app: InboxApp::Linear,
            member: m.clone(),
        },
        Event::InboxItemHanded {
            item: u,
            app: InboxApp::Github,
            agent: AgentId::parse("a1").unwrap(),
            member: m.clone(),
            conversation: u,
        },
        Event::MemoryWritten {
            record: u,
            scope: MemoryScope::Member,
            agent: AgentId::parse("a1").unwrap(),
            member: Some(m.clone()),
            space: Some(SpaceId::parse("sp-1").unwrap()),
        },
        Event::MemoryRemoved {
            record: u,
            actor: Actor::Member(m.clone()),
        },
        Event::MemoryTeamAdded {
            record: u,
            team: TeamId::parse("t1").unwrap(),
            actor: Actor::Member(m.clone()),
            from: Some(u),
        },
        Event::MemoryLearnRequested {
            pass: u,
            conversation: u,
        },
        Event::MemoryLearned { record: u, pass: u },
        Event::MemoryMerged {
            record: u,
            from: u,
            pass: u,
        },
        Event::MemorySuperseded {
            record: u,
            from: u,
            pass: u,
        },
        Event::MemoryRetired { record: u, pass: u },
        Event::MemoryRestored {
            record: u,
            actor: Actor::Member(m.clone()),
        },
        Event::ScheduleCreated {
            schedule: u,
            agent: AgentId::parse("a1").unwrap(),
            by: m.clone(),
            run_mode: RunMode::ReadOnly,
            target: ChannelKind::Web,
        },
        Event::ScheduleUpdated {
            schedule: u,
            by: m.clone(),
            state: Some(ScheduleState::Paused),
            run_mode: Some(RunMode::WritesAsk),
        },
        Event::ScheduleRemoved {
            schedule: u,
            actor: Actor::System,
        },
        Event::ScheduleFired {
            schedule: u,
            run: u,
        },
        Event::MemberRequestCreated {
            request: u,
            agent: AgentId::parse("a1").unwrap(),
            from: m.clone(),
            to: MemberId::parse("m2").unwrap(),
            hop: 2,
        },
        Event::MemberRequestDelegated {
            request: u,
            by: m.clone(),
        },
        Event::MemberRequestAnswered {
            request: u,
            by: m.clone(),
            via: AnswerVia::Operator,
            audience: Audience::Thread,
            path: Some(AnswerPath::Auto),
        },
        Event::MemberRequestHeld {
            request: u,
            by: m.clone(),
        },
        Event::MemberRequestDeclined {
            request: u,
            by: m.clone(),
        },
        Event::MemberRequestExpired { request: u },
        Event::MemberRequestCancelled {
            request: u,
            actor: Actor::Member(m.clone()),
        },
        Event::ToolTaskCreated {
            task: u,
            kind: TaskKind::BrowserHandoff,
            agent: AgentId::parse("a1").unwrap(),
        },
        Event::ToolTaskCompleted {
            task: u,
            outcome: TaskOutcome::Expired,
        },
        Event::ToolTaskUpdated { task: u },
        Event::ToolTaskCreated {
            task: u,
            kind: TaskKind::Helper,
            agent: AgentId::parse("a1").unwrap(),
        },
        Event::AgentThreadOpened {
            thread: u,
            agent: AgentId::parse("a1").unwrap(),
            target: AgentId::parse("a2").unwrap(),
            hop: 1,
        },
        Event::AgentMessagePosted {
            thread: u,
            message: u,
            side: ThreadSide::Target,
        },
        Event::AgentMessageHeld {
            thread: u,
            message: u,
        },
        Event::AgentMessageReleased {
            thread: u,
            message: u,
            by: m.clone(),
            path: AnswerPath::Edit,
        },
        Event::AgentMessageDeclined {
            thread: u,
            message: u,
            by: m.clone(),
        },
        Event::AgentThreadClosed {
            thread: u,
            reason: ThreadEnd::Expired,
        },
        Event::InviteSent {
            invitation: InvitationId::parse("invitation_01HXYZ").unwrap(),
            role: Role::Admin,
            actor: Actor::Member(m.clone()),
        },
        Event::InviteResent {
            invitation: InvitationId::parse("invitation_01HXYZ").unwrap(),
            actor: Actor::Member(m.clone()),
        },
        Event::InviteRevoked {
            invitation: InvitationId::parse("invitation_01HXYZ").unwrap(),
            actor: Actor::Member(m.clone()),
        },
        Event::DirectoryPickConfirmed {
            asker: m.clone(),
            target_kind: crate::directory::Kind::Member,
            target: "m2".into(),
        },
        Event::AgentRenamed {
            agent: AgentId::parse("a1").unwrap(),
            actor: Actor::Member(m.clone()),
        },
        Event::AgentCreated {
            agent: AgentId::parse("a1").unwrap(),
            team: TeamId::parse("eng").unwrap(),
            actor: Actor::Member(m.clone()),
        },
        Event::AgentUpdated {
            agent: AgentId::parse("a1").unwrap(),
            change: AgentChange::Resumed,
            actor: Actor::Member(m.clone()),
        },
        Event::AgentDisabled {
            agent: AgentId::parse("a1").unwrap(),
            reason: AgentOff::Removed,
            actor: Actor::Member(m.clone()),
        },
        Event::AgentStateChanged {
            agent: AgentId::parse("a1").unwrap(),
            state: AgentState::Working,
        },
        Event::TeamCreated {
            team: TeamId::parse("eng").unwrap(),
            source: TeamSource::Manual,
            actor: Actor::Member(m.clone()),
        },
        Event::TeamUpdated {
            team: TeamId::parse("eng").unwrap(),
            member: Some(m.clone()),
            actor: Actor::Member(m.clone()),
        },
        Event::TeamDeleted {
            team: TeamId::parse("eng").unwrap(),
            actor: Actor::Directory,
        },
        Event::TeamMemberAdded {
            team: TeamId::parse("eng").unwrap(),
            member: m.clone(),
            actor: Actor::Directory,
        },
        Event::TeamMemberRemoved {
            team: TeamId::parse("eng").unwrap(),
            member: m.clone(),
            actor: Actor::Member(m.clone()),
        },
        Event::TeamDigestReady {
            digest: u,
            team: TeamId::parse("eng").unwrap(),
        },
        Event::ToolCalled {
            tool: ToolId::parse("composio.gmail.fetch_emails").unwrap(),
            effect: Effect::External,
            outcome: CallOutcome::Refused,
            agent: AgentId::parse("a1").unwrap(),
            principal: CallPrincipal::Member,
            member: Some(m.clone()),
            refusal: Some("no_grant".into()),
            approval: Some(u),
        },
        Event::ToolFailed {
            tool: ToolId::parse("composio.gmail.fetch_emails").unwrap(),
            agent: AgentId::parse("a1").unwrap(),
            principal: CallPrincipal::Member,
            member: Some(m),
            reason: "backend".into(),
            approval: Some(u),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn type_names_are_versioned() {
        let all = samples();
        assert_eq!(all.len(), 97, "add every new variant to samples()");
        for e in &all {
            let t = e.event_type();
            assert!(EventType::parse(t).is_ok(), "{t}");
            assert!(t.ends_with(".v1"), "{t}");
            // The name in code and the serde tag on the wire agree.
            assert_eq!(serde_json::to_value(e).unwrap()["type"], t);
        }
        for bad in [
            "approval.decided",
            "approval.decided.v0",
            "approval.decided.v01",
            "Approval.decided.v1",
            "a.b.c.v1",
            "approval..v1",
            "approval.decided.vx",
        ] {
            assert!(EventType::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn sources_are_core_or_app() {
        assert!(Source::parse("mandate.core").is_ok());
        assert!(Source::parse("mandate.app.gmail").is_ok());
        for bad in [
            "mandate",
            "mandate.app.",
            "mandate.app.Gmail",
            "other.core",
            "mandate.app.a.b",
        ] {
            assert!(Source::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn data_carries_ids_only() {
        const FIELDS: &[&str] = &[
            "approval",
            "agent",
            "decision",
            "by",
            "conversation",
            "grant",
            "member",
            "actor",
            "kind",
            "id",
            "method",
            "setting",
            // member.role_changed: the new role (an enum).
            "role",
            // email.*: which template (an enum) and the event that caused the send (an id).
            "template",
            "cause",
            // invite.*: the WorkOS invitation id.
            "invitation",
            // Channels (docs/channels.md, section 10): ids and the ChannelKind and reason enums.
            "installation",
            "channel",
            "handoff_from",
            "via",
            "space",
            "reason",
            // Agent tools (docs/tools.md, section 8): ids, enums and the hop count.
            "record",
            "scope",
            "schedule",
            "run_mode",
            "target",
            "state",
            "run",
            "request",
            "from",
            "to",
            "hop",
            "audience",
            "task",
            "outcome",
            // Composio app tools (docs/tools.md, section 18.5): the app slug, its mode, ids.
            "app",
            "mode",
            "connection",
            "trigger",
            // The identity resolver (ORY-110): who confirmed a pick, and the node's kind and id.
            "asker",
            "target_kind",
            "target",
            // Teams (ORY-93 step 4): the team id and where it comes from.
            "team",
            "source",
            // Documents (ORY-147): the document's id; never its title, address or text.
            "document",
            // tool.called and tool.failed (ORY-142): the tool id, enums and a reason code.
            "tool",
            "effect",
            "principal",
            "refusal",
            // conversation.changed (ORY-177): what changed, as an enum; never the title.
            "change",
            // Brokered answers (ORY-212): which way an answer went, as an enum; never its text.
            "path",
            // conversation.admin_accessed (ORY-213): the access and the chat's owner; never the reason.
            "access",
            "owner",
            // Standing-grant suggestions (ORY-210): the suggestion's id.
            "suggestion",
            // team.digest_ready (ORY-218): the digest's id; its counts stay on the row.
            "digest",
            // Memory that learns (ORY-230): the learning pass's id; never text or reasons.
            "pass",
            // today.prep_linked (ORY-242): the link's id; its note stays on the row.
            "prep",
            // inbox_item.* (ORY-243): the item's id; its text stays on the row.
            "item",
            // Agent threads (ORY-232): the thread's and the message's ids and which side spoke.
            "thread",
            "message",
            "side",
        ];
        fn walk(v: &Value) {
            match v {
                Value::Object(m) => m.iter().for_each(|(k, v)| {
                    assert!(FIELDS.contains(&k.as_str()), "unexpected field {k}");
                    // The one number: a small count, never an amount or a time.
                    if k == "hop" {
                        assert!(v.as_u64().is_some_and(|h| h <= 2), "{v}");
                        return;
                    }
                    walk(v)
                }),
                // Ids and enum names: short, no spaces, nothing that could be text.
                Value::String(s) => assert!(s.len() <= 64 && !s.contains(' '), "{s:?}"),
                other => panic!("not an id: {other}"),
            }
        }
        for e in samples() {
            let d = e.data();
            assert!(d.is_object(), "{}", e.event_type());
            walk(&d);
        }
    }

    #[test]
    fn data_decodes_by_type() {
        for e in samples() {
            let env = Envelope {
                id: Uuid::nil(),
                source: Source::core(),
                r#type: EventType::parse(e.event_type()).unwrap(),
                tenant: TenantId::parse("t1").unwrap(),
                occurred_at: OffsetDateTime::UNIX_EPOCH,
                data: e.data(),
                traceparent: None,
            };
            assert_eq!(Event::from_envelope(&env).unwrap(), e);
        }
    }

    #[test]
    fn data_from_before_the_optional_fields_still_decodes() {
        let u = Uuid::nil();
        let old = [
            (
                "approval.requested.v1",
                serde_json::json!({"approval": u, "agent": "a1"}),
            ),
            (
                "approval.decided.v1",
                serde_json::json!({"approval": u, "decision": "denied", "by": "m1"}),
            ),
            (
                "conversation.started.v1",
                serde_json::json!({"conversation": u}),
            ),
            (
                "setting.changed.v1",
                serde_json::json!({"by": "m1", "setting": "two_step"}),
            ),
        ];
        for (t, data) in old {
            let env = Envelope {
                id: u,
                source: Source::core(),
                r#type: EventType::parse(t).unwrap(),
                tenant: TenantId::parse("t1").unwrap(),
                occurred_at: OffsetDateTime::UNIX_EPOCH,
                data: data.clone(),
                traceparent: None,
            };
            let e = Event::from_envelope(&env).unwrap();
            // Absent optional fields stay absent on the way back out.
            assert_eq!(e.data(), data, "{t}");
        }
    }

    /// Rule 6's table in docs/events.md, against `order_key`: the table says what each type is
    /// ordered by, so it can't drift from the code.
    #[test]
    fn order_keys_match_the_docs_table() {
        let doc = include_str!("../../../docs/events.md");
        let rule = &doc[doc.find("6. **Order").unwrap()..doc.find("7. **Every").unwrap()];
        let mut rows: Vec<(&str, Vec<&str>)> = Vec::new();
        for line in rule.lines().map(str::trim) {
            let cells: Vec<&str> = line.split('|').map(str::trim).collect();
            let [_, key, types, _] = cells[..] else {
                continue;
            };
            let Some(key) = key.strip_prefix('`').and_then(|k| k.strip_suffix('`')) else {
                continue;
            };
            rows.push((key, types.split('`').skip(1).step_by(2).collect()));
        }
        assert!(rows.len() > 5, "rule 6's table not found");
        for e in samples() {
            let t = e.event_type();
            let matches = |p: &&str| match p.strip_suffix('*') {
                Some(prefix) => t.starts_with(prefix),
                None => *p == t,
            };
            let listed = rows
                .iter()
                .find(|(_, types)| types.iter().any(matches))
                .map_or("tenant", |(k, _)| *k);
            let got = e.order_key().scope().map_or("tenant", |(k, _)| k);
            assert_eq!(got, listed, "{t}");
        }
    }

    #[test]
    fn cross_entity_consumers_stay_on_the_tenant() {
        let m = MemberId::parse("m1").unwrap();
        // memory-purge takes both, and a member's removal spans their records.
        for e in [
            Event::MemberRemoved {
                member: m.clone(),
                actor: Actor::Directory,
            },
            Event::MemoryRemoved {
                record: Uuid::from_u128(1),
                actor: Actor::System,
            },
            Event::GrantRevoked {
                grant: Uuid::from_u128(2),
            },
        ] {
            assert_eq!(e.order_key(), OrderKey::Tenant, "{}", e.event_type());
        }
    }

    #[test]
    fn an_entitys_events_share_its_key() {
        let a = Uuid::from_u128(3);
        let m = MemberId::parse("m1").unwrap();
        assert_eq!(
            Event::ApprovalExpired { approval: a }.order_key(),
            Event::ApprovalDecided {
                approval: a,
                decision: Decision::Approved,
                by: m,
                via: None,
            }
            .order_key()
        );
        assert_eq!(
            Event::ConversationFinished { conversation: a }.order_key(),
            OrderKey::Conversation(a)
        );
        assert_eq!(
            Event::AgentMessagePosted {
                thread: a,
                message: Uuid::from_u128(4),
                side: ThreadSide::Asker,
            }
            .order_key(),
            Event::AgentThreadClosed {
                thread: a,
                reason: ThreadEnd::Closed,
            }
            .order_key()
        );
    }

    #[test]
    fn every_event_type_is_in_the_catalog_and_nothing_else_is() {
        let doc = include_str!("../../../docs/events.md");
        let catalog = &doc[doc.find("## Catalog").unwrap()..doc.find("## Adding").unwrap()];
        let listed: std::collections::BTreeSet<&str> = catalog
            .lines()
            .filter_map(|l| l.strip_prefix("| `")?.split('`').next())
            .collect();
        let published: std::collections::BTreeSet<&str> =
            samples().iter().map(Event::event_type).collect();
        assert_eq!(
            listed, published,
            "docs/events.md's catalog and Event disagree"
        );
    }

    /// Every (type, consumer) the catalog's Subscribers column names, against what `local.consumers`
    /// in infra/envs/dev/events.tf routes. Conditional consumers count as routed.
    #[test]
    fn the_catalog_subscribers_match_the_routing_in_infra() {
        use std::collections::BTreeSet;
        // ponytail: line-based text parsing of our own HCL layout, not an HCL parser.
        let tf = include_str!("../../../infra/envs/dev/events.tf");
        let quoted = |l: &'static str| l.split('"').skip(1).step_by(2);
        let request_ends: Vec<&str> = tf
            .lines()
            .find(|l| l.trim_start().starts_with("member_request_ends ="))
            .map(|l| quoted(l).collect())
            .unwrap_or_default();
        assert!(
            !request_ends.is_empty(),
            "local.member_request_ends not found"
        );
        let block = &tf[tf.find("consumers = merge(").unwrap()..tf.find("receive_limits").unwrap()];
        let mut routed = BTreeSet::new();
        let mut consumer = "";
        for line in block.lines().filter(|l| !l.trim_start().starts_with('#')) {
            let parts: Vec<&str> = line.split('"').collect();
            for (i, s) in parts.iter().enumerate().skip(1).step_by(2) {
                if s.contains('.') {
                    routed.insert((*s, consumer));
                } else if parts
                    .get(i + 1)
                    .is_some_and(|n| n.trim_start().starts_with('='))
                {
                    consumer = s;
                }
            }
            if line.contains("local.member_request_ends") {
                routed.extend(request_ends.iter().map(|t| (*t, consumer)));
            }
        }

        let doc = include_str!("../../../docs/events.md");
        let catalog = &doc[doc.find("## Catalog").unwrap()..doc.find("## Adding").unwrap()];
        let mut listed = BTreeSet::new();
        for line in catalog.lines() {
            let Some(t) = line.strip_prefix("| `").and_then(|l| l.split('`').next()) else {
                continue;
            };
            let cell = line
                .trim_end()
                .trim_end_matches('|')
                .rsplit('|')
                .next()
                .unwrap();
            let parts: Vec<&str> = cell.split('`').collect();
            for (i, name) in parts.iter().enumerate().skip(1).step_by(2) {
                // "`posthog` maps it; not routed ..." names a consumer that doesn't take it yet.
                if !parts[i + 1].starts_with(" maps it") {
                    listed.insert((t, *name));
                }
            }
        }

        let only = |a: &BTreeSet<(&str, &str)>, b: &BTreeSet<(&str, &str)>| {
            a.difference(b)
                .map(|(t, c)| format!("{t} -> {c}"))
                .collect::<Vec<_>>()
        };
        assert!(
            routed == listed,
            "events.tf routes but docs/events.md doesn't list: {:#?}\n\
             docs/events.md lists but events.tf doesn't route: {:#?}",
            only(&routed, &listed),
            only(&listed, &routed),
        );
    }

    #[test]
    fn schema_matches_checked_in_file() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../schema/events/v1.json");
        let generated = format!("{}\n", serde_json::to_string_pretty(&schema()).unwrap());
        if std::env::var("MANDATE_WRITE_SCHEMA").as_deref() == Ok("1") {
            std::fs::write(path, &generated).unwrap();
        }
        let checked_in = std::fs::read_to_string(path).unwrap_or_default();
        assert!(
            checked_in == generated,
            "schema/events/v1.json is stale: run with MANDATE_WRITE_SCHEMA=1"
        );
    }
}
