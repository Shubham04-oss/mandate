//! Sends the core's product events to PostHog (EU), so usage is counted where it happens rather
//! than in the browser. Ids and enums only: every property below is built field by field, never
//! by copying `data`, so a new field can't reach PostHog without being added here.
use super::{
    Actor, AnswerVia, Audience, BatchHandler, CallPrincipal, Decision, Envelope, Event,
    HandlerError, MemoryScope, ScheduleState, Source, TaskKind, TaskOutcome,
};
use crate::ids::{MemberId, ToolId};
use async_trait::async_trait;
use serde_json::{Map, Value, json};
use std::time::Duration;
use time::format_description::well_known::Rfc3339;
use url::Url;

const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, thiserror::Error)]
pub enum PosthogError {
    #[error("POSTHOG_HOST: {0}")]
    Host(String),
    #[error("PostHog client: {0}")]
    Client(#[source] reqwest::Error),
    #[error("posthog: {0}")]
    Send(#[source] reqwest::Error),
    #[error("posthog answered {0}")]
    Status(reqwest::StatusCode),
}

pub struct Posthog {
    http: reqwest::Client,
    batch: Url,
    key: String,
}

impl Posthog {
    /// `host` is PostHog's ingestion origin, e.g. `https://eu.i.posthog.com`; only https.
    pub fn new(host: &str, key: String) -> Result<Self, PosthogError> {
        let base = Url::parse(host).map_err(|e| PosthogError::Host(e.to_string()))?;
        if base.scheme() != "https" {
            return Err(PosthogError::Host("must be https".into()));
        }
        let batch = base
            .join("/batch/")
            .map_err(|e| PosthogError::Host(e.to_string()))?;
        Self::at(batch, key)
    }

    /// No scheme check: `new` is the way in; tests point this at a local fake.
    #[doc(hidden)]
    pub fn at(batch: Url, key: String) -> Result<Self, PosthogError> {
        let http = reqwest::Client::builder()
            .timeout(TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(PosthogError::Client)?;
        Ok(Self { http, batch, key })
    }
}

/// The agent, principal and approval of a tool call's event.
fn call_props(
    agent: &crate::ids::AgentId,
    principal: CallPrincipal,
    approval: &Option<uuid::Uuid>,
    props: &mut Map<String, Value>,
) {
    props.insert("agent_id".into(), agent.as_str().into());
    props.insert("principal".into(), principal.as_str().into());
    if let Some(approval) = approval {
        props.insert("approval_id".into(), approval.to_string().into());
    }
}

/// A schedule's run and a team bot count for the organization, not the speaker.
fn call_person(principal: CallPrincipal, member: &Option<crate::ids::MemberId>) -> Option<&str> {
    match principal {
        CallPrincipal::Member => member.as_ref().map(|m| m.as_str()),
        CallPrincipal::Agent | CallPrincipal::Team => None,
    }
}

/// The PostHog event for a core event: its name, who did it and its properties.
fn capture(env: &Envelope, event: &Event) -> Value {
    let id = |u: &uuid::Uuid| Value::String(u.to_string());
    let mut props = Map::new();
    // `None` is an event no one person did; it counts for the organization only.
    let (name, person) = match event {
        Event::ApprovalRequested {
            approval,
            agent,
            tool,
        } => {
            props.insert("approval_id".into(), id(approval));
            props.insert("agent_id".into(), agent.as_str().into());
            if let Some(tool) = tool {
                tool_props(tool, &mut props);
            }
            ("approval_requested", None)
        }
        Event::ToolCalled {
            tool,
            effect,
            outcome,
            agent,
            principal,
            member,
            refusal,
            approval,
        } => {
            tool_props(tool, &mut props);
            props.insert("effect".into(), effect.as_str().into());
            props.insert("outcome".into(), outcome.as_str().into());
            call_props(agent, *principal, approval, &mut props);
            if let Some(refusal) = refusal {
                props.insert("refusal".into(), refusal.as_str().into());
            }
            ("tool_called", call_person(*principal, member))
        }
        Event::ToolFailed {
            tool,
            agent,
            principal,
            member,
            reason,
            approval,
        } => {
            tool_props(tool, &mut props);
            props.insert("reason".into(), reason.as_str().into());
            call_props(agent, *principal, approval, &mut props);
            ("tool_failed", call_person(*principal, member))
        }
        Event::ApprovalDecided {
            approval,
            decision,
            by,
            via,
        } => {
            props.insert("approval_id".into(), id(approval));
            let outcome = match decision {
                Decision::Approved => "approved",
                Decision::Denied => "denied",
            };
            props.insert("outcome".into(), outcome.into());
            if let Some(via) = via {
                props.insert("channel".into(), via.as_str().into());
            }
            ("approval_decided", Some(by.as_str()))
        }
        Event::ApprovalExpired { approval } => {
            props.insert("approval_id".into(), id(approval));
            ("approval_expired", None)
        }
        Event::ConversationStarted {
            conversation,
            channel,
            handoff_from,
        } => {
            props.insert("conversation_id".into(), id(conversation));
            if let Some(channel) = channel {
                props.insert("channel".into(), channel.as_str().into());
            }
            if let Some(from) = handoff_from {
                props.insert("handoff_from_id".into(), id(from));
            }
            ("conversation_started", None)
        }
        Event::ConversationSessionReplaced { conversation } => {
            props.insert("conversation_id".into(), id(conversation));
            ("conversation_session_replaced", None)
        }
        Event::ConversationJoined {
            conversation,
            member,
        } => {
            props.insert("conversation_id".into(), id(conversation));
            ("conversation_joined", Some(member.as_str()))
        }
        Event::ConversationTurnCompleted {
            conversation,
            member,
            source,
            outcome,
        } => {
            props.insert("conversation_id".into(), id(conversation));
            props.insert("source".into(), source.as_str().into());
            props.insert("outcome".into(), outcome.as_str().into());
            (
                "conversation_turn_completed",
                member.as_ref().map(MemberId::as_str),
            )
        }
        Event::ChannelInstalled {
            installation,
            kind,
            by,
        }
        | Event::ChannelUpdated {
            installation,
            kind,
            by,
        } => {
            props.insert("installation_id".into(), id(installation));
            props.insert("channel".into(), kind.as_str().into());
            let name = match event {
                Event::ChannelInstalled { .. } => "channel_installed",
                _ => "channel_updated",
            };
            (name, Some(by.as_str()))
        }
        Event::ChannelRemoved {
            installation,
            kind,
            actor,
        } => {
            props.insert("installation_id".into(), id(installation));
            props.insert("channel".into(), kind.as_str().into());
            ("channel_removed", actor_member(actor, &mut props))
        }
        Event::ChannelIdentityLinked { member, kind } => {
            props.insert("channel".into(), kind.as_str().into());
            ("channel_linked", Some(member.as_str()))
        }
        Event::ChannelIdentityUnlinked {
            member,
            kind,
            actor,
        } => {
            props.insert("member_id".into(), member.as_str().into());
            props.insert("channel".into(), kind.as_str().into());
            ("channel_unlinked", actor_member(actor, &mut props))
        }
        Event::NotificationSent {
            kind,
            cause,
            member,
            approval,
        } => {
            props.insert("channel".into(), kind.as_str().into());
            props.insert("cause_event_id".into(), id(cause));
            if let Some(approval) = approval {
                props.insert("approval_id".into(), id(approval));
            }
            ("notification_sent", member.as_ref().map(|m| m.as_str()))
        }
        Event::MessageWithheld {
            agent,
            kind,
            reason,
            member,
            conversation,
        } => {
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("channel".into(), kind.as_str().into());
            props.insert("reason".into(), reason.as_str().into());
            if let Some(conversation) = conversation {
                props.insert("conversation_id".into(), id(conversation));
            }
            ("message_withheld", member.as_ref().map(|m| m.as_str()))
        }
        Event::ConversationFinished { conversation } => {
            props.insert("conversation_id".into(), id(conversation));
            ("conversation_finished", None)
        }
        Event::ConversationChanged {
            conversation,
            change,
            by,
        } => {
            props.insert("conversation_id".into(), id(conversation));
            props.insert("change".into(), change.as_str().into());
            ("conversation_changed", by.as_ref().map(|m| m.as_str()))
        }
        Event::ConversationShared {
            conversation,
            team,
            by,
        }
        | Event::ConversationUnshared {
            conversation,
            team,
            by,
        } => {
            props.insert("conversation_id".into(), id(conversation));
            props.insert("team_id".into(), team.as_str().into());
            let name = match event {
                Event::ConversationShared { .. } => "conversation_shared",
                _ => "conversation_unshared",
            };
            (name, Some(by.as_str()))
        }
        Event::ConversationAdminAccessed {
            conversation,
            access,
            by,
            owner,
        } => {
            props.insert("conversation_id".into(), id(conversation));
            props.insert("access_id".into(), id(access));
            props.insert("owner_id".into(), owner.as_str().into());
            ("conversation_admin_accessed", Some(by.as_str()))
        }
        Event::GrantCreated { grant } => {
            props.insert("grant_id".into(), id(grant));
            ("grant_created", None)
        }
        Event::GrantRevoked { grant } => {
            props.insert("grant_id".into(), id(grant));
            ("grant_revoked", None)
        }
        Event::StandingSuggestionCreated {
            suggestion,
            approval,
            agent,
            by,
        } => {
            props.insert("suggestion_id".into(), id(suggestion));
            props.insert("approval_id".into(), id(approval));
            props.insert("agent_id".into(), agent.as_str().into());
            ("standing_suggestion_created", Some(by.as_str()))
        }
        Event::StandingSuggestionConfirmed {
            suggestion,
            grant,
            by,
        } => {
            props.insert("suggestion_id".into(), id(suggestion));
            props.insert("grant_id".into(), id(grant));
            ("standing_suggestion_confirmed", Some(by.as_str()))
        }
        Event::StandingSuggestionDeclined { suggestion, by } => {
            props.insert("suggestion_id".into(), id(suggestion));
            ("standing_suggestion_declined", Some(by.as_str()))
        }
        Event::ToolAppEnabled { app, mode, actor } => {
            props.insert("app".into(), app.as_str().into());
            props.insert("mode".into(), mode.as_str().into());
            ("tool_app_enabled", Some(actor.as_str()))
        }
        Event::ToolAppUpdated { app, actor } | Event::ToolAppDisabled { app, actor } => {
            props.insert("app".into(), app.as_str().into());
            let name = match event {
                Event::ToolAppUpdated { .. } => "tool_app_updated",
                _ => "tool_app_disabled",
            };
            (name, Some(actor.as_str()))
        }
        Event::ToolTriggerCreated { trigger, app } | Event::ToolTriggerRemoved { trigger, app } => {
            props.insert("trigger_id".into(), id(trigger));
            props.insert("app".into(), app.as_str().into());
            let name = match event {
                Event::ToolTriggerCreated { .. } => "tool_trigger_created",
                _ => "tool_trigger_removed",
            };
            (name, None)
        }
        Event::ToolTriggerFired { trigger, run } => {
            props.insert("trigger_id".into(), id(trigger));
            props.insert("run_id".into(), id(run));
            ("tool_trigger_fired", None)
        }
        Event::ToolConnectionCreated {
            connection,
            app,
            member,
        }
        | Event::ToolConnectionRemoved {
            connection,
            app,
            member,
        } => {
            props.insert("connection_id".into(), id(connection));
            props.insert("app".into(), app.as_str().into());
            props.insert("shared".into(), member.is_none().into());
            let name = match event {
                Event::ToolConnectionCreated { .. } => "tool_connection_created",
                _ => "tool_connection_removed",
            };
            (name, member.as_ref().map(|m| m.as_str()))
        }
        Event::MemberCreated { member, actor }
        | Event::MemberUpdated { member, actor }
        | Event::MemberRemoved { member, actor } => {
            props.insert("member_id".into(), member.as_str().into());
            let name = match event {
                Event::MemberCreated { .. } => "member_created",
                Event::MemberUpdated { .. } => "member_updated",
                _ => "member_removed",
            };
            (name, actor_member(actor, &mut props))
        }
        Event::DirectoryPickConfirmed {
            asker,
            target_kind,
            target,
        } => {
            props.insert("target_kind".into(), target_kind.as_str().into());
            props.insert("target_id".into(), target.as_str().into());
            ("directory_pick_confirmed", Some(asker.as_str()))
        }
        Event::MemberRoleChanged {
            member,
            role,
            actor,
        } => {
            props.insert("member_id".into(), member.as_str().into());
            props.insert("role".into(), role.as_str().into());
            ("member_role_changed", actor_member(actor, &mut props))
        }
        Event::OrganizationCreated { actor } => {
            ("organization_created", actor_member(actor, &mut props))
        }
        Event::MemberSignedUp { member, method } | Event::MemberSignedIn { member, method } => {
            props.insert("method".into(), method.as_str().into());
            let name = match event {
                Event::MemberSignedUp { .. } => "signed_up",
                _ => "signed_in",
            };
            (name, Some(member.as_str()))
        }
        Event::OrganizationChosen { member } => ("org_chosen", Some(member.as_str())),
        Event::EmailSent {
            member,
            template,
            cause,
        } => {
            props.insert("template".into(), template.as_str().into());
            props.insert("cause_event_id".into(), id(cause));
            ("email_sent", Some(member.as_str()))
        }
        Event::EmailBounced { member, template } | Event::EmailComplained { member, template } => {
            props.insert("template".into(), template.as_str().into());
            let name = match event {
                Event::EmailBounced { .. } => "email_bounced",
                _ => "email_complained",
            };
            (name, Some(member.as_str()))
        }
        Event::SettingChanged {
            by,
            setting,
            space,
            kind,
            agent,
        } => {
            props.insert("setting".into(), setting.as_str().into());
            if let Some(space) = space {
                props.insert("space_id".into(), space.as_str().into());
            }
            if let Some(kind) = kind {
                props.insert("channel".into(), kind.as_str().into());
            }
            if let Some(agent) = agent {
                props.insert("agent_id".into(), agent.as_str().into());
            }
            ("settings_changed", Some(by.as_str()))
        }
        Event::DocumentRecorded {
            document,
            agent,
            member,
            conversation,
        } => {
            props.insert("document_id".into(), id(document));
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("conversation_id".into(), id(conversation));
            ("document_recorded", Some(member.as_str()))
        }
        Event::TodayPrepLinked {
            prep,
            agent,
            member,
            conversation,
        } => {
            props.insert("prep_id".into(), id(prep));
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("conversation_id".into(), id(conversation));
            ("today_prep_linked", Some(member.as_str()))
        }
        Event::InboxItemAdded {
            item,
            app,
            agent,
            member,
        }
        | Event::InboxItemUpdated {
            item,
            app,
            agent,
            member,
        } => {
            props.insert("item_id".into(), id(item));
            props.insert("app".into(), app.as_str().into());
            props.insert("agent_id".into(), agent.as_str().into());
            let name = if matches!(event, Event::InboxItemAdded { .. }) {
                "inbox_item_added"
            } else {
                "inbox_item_updated"
            };
            (name, Some(member.as_str()))
        }
        Event::InboxItemDone { item, app, member } => {
            props.insert("item_id".into(), id(item));
            props.insert("app".into(), app.as_str().into());
            ("inbox_item_done", Some(member.as_str()))
        }
        Event::InboxItemHanded {
            item,
            app,
            agent,
            member,
            conversation,
        } => {
            props.insert("item_id".into(), id(item));
            props.insert("app".into(), app.as_str().into());
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("conversation_id".into(), id(conversation));
            ("inbox_item_handed", Some(member.as_str()))
        }
        Event::MemoryWritten {
            record,
            scope,
            agent,
            member,
            space,
        } => {
            props.insert("record_id".into(), id(record));
            let scope = match scope {
                MemoryScope::Member => "member",
                MemoryScope::Space => "space",
            };
            props.insert("scope".into(), scope.into());
            props.insert("agent_id".into(), agent.as_str().into());
            if let Some(space) = space {
                props.insert("space_id".into(), space.as_str().into());
            }
            ("memory_written", member.as_ref().map(|m| m.as_str()))
        }
        Event::MemoryRemoved { record, actor } => {
            props.insert("record_id".into(), id(record));
            ("memory_removed", actor_member(actor, &mut props))
        }
        Event::MemoryTeamAdded {
            record,
            team,
            actor,
            from,
        } => {
            props.insert("record_id".into(), id(record));
            props.insert("team_id".into(), team.as_str().into());
            if let Some(from) = from {
                props.insert("from_record_id".into(), id(from));
            }
            ("memory_team_added", actor_member(actor, &mut props))
        }
        Event::MemoryRestored { record, actor } => {
            props.insert("record_id".into(), id(record));
            ("memory_restored", actor_member(actor, &mut props))
        }
        Event::MemoryLearnRequested { pass, conversation } => {
            props.insert("pass_id".into(), id(pass));
            props.insert("conversation_id".into(), id(conversation));
            ("memory_learn_requested", None)
        }
        Event::MemoryLearned { record, pass } | Event::MemoryRetired { record, pass } => {
            props.insert("record_id".into(), id(record));
            props.insert("pass_id".into(), id(pass));
            let name = match event {
                Event::MemoryLearned { .. } => "memory_learned",
                _ => "memory_retired",
            };
            (name, None)
        }
        Event::MemoryMerged { record, from, pass }
        | Event::MemorySuperseded { record, from, pass } => {
            props.insert("record_id".into(), id(record));
            props.insert("from_record_id".into(), id(from));
            props.insert("pass_id".into(), id(pass));
            let name = match event {
                Event::MemoryMerged { .. } => "memory_merged",
                _ => "memory_superseded",
            };
            (name, None)
        }
        Event::ScheduleCreated {
            schedule,
            agent,
            by,
            run_mode,
            target,
        } => {
            props.insert("schedule_id".into(), id(schedule));
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("run_mode".into(), run_mode.as_str().into());
            props.insert("channel".into(), target.as_str().into());
            ("schedule_created", Some(by.as_str()))
        }
        Event::ScheduleUpdated {
            schedule,
            by,
            state,
            run_mode,
        } => {
            props.insert("schedule_id".into(), id(schedule));
            if let Some(state) = state {
                let state = match state {
                    ScheduleState::Active => "active",
                    ScheduleState::Paused => "paused",
                };
                props.insert("state".into(), state.into());
            }
            if let Some(mode) = run_mode {
                props.insert("run_mode".into(), mode.as_str().into());
            }
            ("schedule_updated", Some(by.as_str()))
        }
        Event::ScheduleRemoved { schedule, actor } => {
            props.insert("schedule_id".into(), id(schedule));
            ("schedule_removed", actor_member(actor, &mut props))
        }
        Event::ScheduleFired { schedule, run } => {
            props.insert("schedule_id".into(), id(schedule));
            props.insert("run_id".into(), id(run));
            ("schedule_fired", None)
        }
        Event::MemberRequestCreated {
            request,
            agent,
            from,
            to,
            hop,
        } => {
            props.insert("request_id".into(), id(request));
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("to_member_id".into(), to.as_str().into());
            props.insert("hop".into(), (*hop).into());
            ("member_request_created", Some(from.as_str()))
        }
        Event::MemberRequestDelegated { request, by }
        | Event::MemberRequestDeclined { request, by } => {
            props.insert("request_id".into(), id(request));
            let name = match event {
                Event::MemberRequestDelegated { .. } => "member_request_delegated",
                _ => "member_request_declined",
            };
            (name, Some(by.as_str()))
        }
        Event::MemberRequestAnswered {
            request,
            by,
            via,
            audience,
            path,
        } => {
            props.insert("request_id".into(), id(request));
            let via = match via {
                AnswerVia::Direct => "direct",
                AnswerVia::Operator => "operator",
            };
            props.insert("answered_via".into(), via.into());
            let audience = match audience {
                Audience::Asker => "asker",
                Audience::Thread => "thread",
            };
            props.insert("audience".into(), audience.into());
            if let Some(path) = path {
                props.insert("answer_path".into(), path.as_str().into());
            }
            ("member_request_answered", Some(by.as_str()))
        }
        Event::MemberRequestHeld { request, by } => {
            props.insert("request_id".into(), id(request));
            ("member_request_held", Some(by.as_str()))
        }
        Event::MemberRequestExpired { request } => {
            props.insert("request_id".into(), id(request));
            ("member_request_expired", None)
        }
        Event::MemberRequestCancelled { request, actor } => {
            props.insert("request_id".into(), id(request));
            ("member_request_cancelled", actor_member(actor, &mut props))
        }
        Event::ToolTaskCreated { task, kind, agent } => {
            props.insert("task_id".into(), id(task));
            let kind = match kind {
                TaskKind::BrowserHandoff => "browser_handoff",
                TaskKind::Helper => "helper",
            };
            props.insert("task_kind".into(), kind.into());
            props.insert("agent_id".into(), agent.as_str().into());
            ("tool_task_created", None)
        }
        Event::ToolTaskCompleted { task, outcome } => {
            props.insert("task_id".into(), id(task));
            let outcome = match outcome {
                TaskOutcome::Done => "done",
                TaskOutcome::Cancelled => "cancelled",
                TaskOutcome::Expired => "expired",
                TaskOutcome::Failed => "failed",
            };
            props.insert("outcome".into(), outcome.into());
            ("tool_task_completed", None)
        }
        Event::ToolTaskUpdated { task } => {
            props.insert("task_id".into(), id(task));
            ("tool_task_updated", None)
        }
        Event::AgentThreadOpened {
            thread,
            agent,
            target,
            hop,
        } => {
            props.insert("thread_id".into(), id(thread));
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("target_agent_id".into(), target.as_str().into());
            props.insert("hop".into(), (*hop).into());
            ("agent_thread_opened", None)
        }
        Event::AgentMessagePosted {
            thread,
            message,
            side,
        } => {
            props.insert("thread_id".into(), id(thread));
            props.insert("message_id".into(), id(message));
            props.insert("side".into(), side.as_str().into());
            ("agent_message_posted", None)
        }
        Event::AgentMessageHeld { thread, message } => {
            props.insert("thread_id".into(), id(thread));
            props.insert("message_id".into(), id(message));
            ("agent_message_held", None)
        }
        Event::AgentMessageReleased {
            thread,
            message,
            by,
            path,
        } => {
            props.insert("thread_id".into(), id(thread));
            props.insert("message_id".into(), id(message));
            props.insert("answer_path".into(), path.as_str().into());
            ("agent_message_released", Some(by.as_str()))
        }
        Event::AgentMessageDeclined {
            thread,
            message,
            by,
        } => {
            props.insert("thread_id".into(), id(thread));
            props.insert("message_id".into(), id(message));
            ("agent_message_declined", Some(by.as_str()))
        }
        Event::AgentThreadClosed { thread, reason } => {
            props.insert("thread_id".into(), id(thread));
            props.insert("reason".into(), reason.as_str().into());
            ("agent_thread_closed", None)
        }
        Event::InviteSent {
            invitation,
            role,
            actor,
        } => {
            props.insert("invitation_id".into(), invitation.as_str().into());
            props.insert("role".into(), role.as_str().into());
            ("invite_sent", actor_member(actor, &mut props))
        }
        Event::InviteResent { invitation, actor } | Event::InviteRevoked { invitation, actor } => {
            props.insert("invitation_id".into(), invitation.as_str().into());
            let name = match event {
                Event::InviteResent { .. } => "invite_resent",
                _ => "invite_revoked",
            };
            (name, actor_member(actor, &mut props))
        }
        Event::AgentRenamed { agent, actor } => {
            props.insert("agent_id".into(), agent.as_str().into());
            ("agent_renamed", actor_member(actor, &mut props))
        }
        Event::AgentCreated { agent, team, actor } => {
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("team_id".into(), team.as_str().into());
            ("agent_created", actor_member(actor, &mut props))
        }
        Event::AgentUpdated {
            agent,
            change,
            actor,
        } => {
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("change".into(), change.as_str().into());
            ("agent_updated", actor_member(actor, &mut props))
        }
        Event::AgentDisabled {
            agent,
            reason,
            actor,
        } => {
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("reason".into(), reason.as_str().into());
            ("agent_disabled", actor_member(actor, &mut props))
        }
        Event::AgentStateChanged { agent, state } => {
            props.insert("agent_id".into(), agent.as_str().into());
            props.insert("state".into(), state.as_str().into());
            ("agent_state_changed", None)
        }
        Event::TeamCreated {
            team,
            source,
            actor,
        } => {
            props.insert("team_id".into(), team.as_str().into());
            props.insert("team_source".into(), source.as_str().into());
            ("team_created", actor_member(actor, &mut props))
        }
        Event::TeamUpdated {
            team,
            member,
            actor,
        } => {
            props.insert("team_id".into(), team.as_str().into());
            if let Some(m) = member {
                props.insert("member_id".into(), m.as_str().into());
            }
            ("team_updated", actor_member(actor, &mut props))
        }
        Event::TeamDeleted { team, actor } => {
            props.insert("team_id".into(), team.as_str().into());
            ("team_deleted", actor_member(actor, &mut props))
        }
        Event::TeamMemberAdded {
            team,
            member,
            actor,
        }
        | Event::TeamMemberRemoved {
            team,
            member,
            actor,
        } => {
            props.insert("team_id".into(), team.as_str().into());
            props.insert("member_id".into(), member.as_str().into());
            let name = match event {
                Event::TeamMemberAdded { .. } => "team_member_added",
                _ => "team_member_removed",
            };
            (name, actor_member(actor, &mut props))
        }
        Event::TeamDigestReady { digest, team } => {
            props.insert("digest_id".into(), id(digest));
            props.insert("team_id".into(), team.as_str().into());
            ("team_digest_ready", None)
        }
    };
    props.insert(
        "$groups".into(),
        json!({ "organization": env.tenant.as_str() }),
    );
    props.insert("source".into(), "core".into());
    // The same member id the web app identifies with, so both sides land on one person.
    let distinct_id = match person {
        Some(m) => m.to_owned(),
        None => {
            props.insert("$process_person_profile".into(), false.into());
            format!("organization:{}", env.tenant.as_str())
        }
    };
    json!({
        "event": name,
        "distinct_id": distinct_id,
        // PostHog drops a repeated uuid, so a redelivered event counts once.
        "uuid": env.id.to_string(),
        "timestamp": env.occurred_at.format(&Rfc3339).unwrap_or_default(),
        "properties": props,
    })
}

/// The tool id, and for a Composio action its app and action, from the validated id itself.
fn tool_props(tool: &ToolId, props: &mut Map<String, Value>) {
    props.insert("tool".into(), tool.as_str().into());
    if let Some((app, action)) = crate::composio::split(tool) {
        props.insert("app".into(), app.as_str().into());
        props.insert("action".into(), action.into());
    }
}

fn actor_member<'a>(actor: &'a Actor, props: &mut Map<String, Value>) -> Option<&'a str> {
    let (kind, member) = match actor {
        Actor::Member(m) => ("member", Some(m.as_str())),
        Actor::Directory => ("directory", None),
        Actor::System => ("system", None),
    };
    props.insert("actor_kind".into(), kind.into());
    member
}

/// The kit claims each received batch and calls with no transaction open (ORY-276).
#[async_trait]
impl BatchHandler for Posthog {
    async fn handle_batch(&self, envs: &[Envelope]) -> Result<(), HandlerError> {
        self.send(envs).await
    }
}

impl Posthog {
    /// The batch's product events in one `/batch/` call.
    async fn send(&self, envs: &[Envelope]) -> Result<(), HandlerError> {
        // App events and data that doesn't decode are not product usage; retrying won't change that.
        let batch: Vec<Value> = envs
            .iter()
            .filter(|env| env.source == Source::core())
            .filter_map(|env| Some(capture(env, &Event::from_envelope(env).ok()?)))
            .collect();
        if batch.is_empty() {
            return Ok(());
        }
        self.post(&batch)
            .await
            .map_err(|e| HandlerError::Retry(e.to_string()))
    }

    /// Posts already-built PostHog events in one `/batch/` call.
    pub(crate) async fn post(&self, batch: &[Value]) -> Result<(), PosthogError> {
        let body = json!({ "api_key": self.key, "batch": batch });
        let res = self
            .http
            .post(self.batch.clone())
            .json(&body)
            .send()
            .await
            .map_err(|e| PosthogError::Send(e.without_url()))?;
        if !res.status().is_success() {
            return Err(PosthogError::Status(res.status()));
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::events::{EventType, Setting, samples};
    use crate::ids::TenantId;
    use time::OffsetDateTime;
    use uuid::Uuid;

    fn env(event: &Event) -> Envelope {
        Envelope {
            id: Uuid::from_u128(7),
            source: Source::core(),
            r#type: EventType::parse(event.event_type()).unwrap(),
            tenant: TenantId::parse("acme").unwrap(),
            occurred_at: OffsetDateTime::UNIX_EPOCH,
            data: event.data(),
            traceparent: None,
        }
    }

    #[test]
    fn every_event_is_ids_and_enums_grouped_by_organization() {
        for event in samples() {
            let c = capture(&env(&event), &event);
            assert_eq!(c["uuid"], Uuid::from_u128(7).to_string());
            assert_eq!(c["properties"]["$groups"]["organization"], "acme");
            assert_eq!(c["properties"]["source"], "core");
            for (k, v) in c["properties"].as_object().unwrap() {
                // Ids from the samples, uuids, enums and flags: nothing else may appear.
                let ok = match v {
                    // A tool id is the one value with dots (`composio.gmail.send_email`).
                    Value::String(s) => {
                        s.len() <= 64
                            && s.bytes().all(|b| {
                                b.is_ascii_alphanumeric()
                                    || b == b'-'
                                    || b == b'_'
                                    || (k == "tool" && b == b'.')
                            })
                    }
                    Value::Bool(_) | Value::Object(_) => true,
                    // The one number: a member request's hop count.
                    Value::Number(n) => k == "hop" && n.as_u64().is_some_and(|h| h <= 2),
                    _ => false,
                };
                assert!(ok, "{} {k}: {v}", event.event_type());
            }
        }
    }

    #[test]
    fn a_decision_is_its_deciders_and_a_system_event_no_ones() {
        let m = crate::ids::MemberId::parse("m1").unwrap();
        let decided = Event::ApprovalDecided {
            approval: Uuid::nil(),
            decision: Decision::Denied,
            by: m.clone(),
            via: None,
        };
        let c = capture(&env(&decided), &decided);
        assert_eq!(c["event"], "approval_decided");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["outcome"], "denied");
        assert!(c["properties"].get("$process_person_profile").is_none());

        let removed = Event::MemberRemoved {
            member: m,
            actor: Actor::Directory,
        };
        let c = capture(&env(&removed), &removed);
        assert_eq!(c["distinct_id"], "organization:acme");
        assert_eq!(c["properties"]["$process_person_profile"], false);
        assert_eq!(c["properties"]["actor_kind"], "directory");
    }

    #[test]
    fn auth_and_settings_events_are_the_members_own() {
        use crate::events::SignInMethod;
        let m = crate::ids::MemberId::parse("m1").unwrap();
        let cases = [
            (
                Event::MemberSignedUp {
                    member: m.clone(),
                    method: SignInMethod::Sso,
                },
                "signed_up",
                ("method", Some("sso")),
            ),
            (
                Event::MemberSignedIn {
                    member: m.clone(),
                    method: SignInMethod::MagicCode,
                },
                "signed_in",
                ("method", Some("magic_code")),
            ),
            (
                Event::OrganizationChosen { member: m.clone() },
                "org_chosen",
                ("method", None),
            ),
            (
                Event::SettingChanged {
                    by: m.clone(),
                    setting: Setting::TwoStep,
                    space: None,
                    kind: None,
                    agent: None,
                },
                "settings_changed",
                ("setting", Some("two_step")),
            ),
        ];
        for (event, name, (prop, value)) in cases {
            let c = capture(&env(&event), &event);
            assert_eq!(c["event"], name);
            assert_eq!(c["distinct_id"], "m1", "{name}");
            assert!(c["properties"].get("$process_person_profile").is_none());
            assert_eq!(c["properties"].get(prop).and_then(Value::as_str), value);
        }
    }

    #[test]
    fn invite_events_are_the_inviters_own() {
        let m = crate::ids::MemberId::parse("m1").unwrap();
        let inv = crate::ids::InvitationId::parse("invitation_01HX").unwrap();
        let sent = Event::InviteSent {
            invitation: inv.clone(),
            role: crate::events::Role::Owner,
            actor: Actor::Member(m.clone()),
        };
        let c = capture(&env(&sent), &sent);
        assert_eq!(c["event"], "invite_sent");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["invitation_id"], "invitation_01HX");
        assert_eq!(c["properties"]["role"], "owner");
        assert_eq!(c["properties"]["actor_kind"], "member");
        for (event, name) in [
            (
                Event::InviteResent {
                    invitation: inv.clone(),
                    actor: Actor::Member(m.clone()),
                },
                "invite_resent",
            ),
            (
                Event::InviteRevoked {
                    invitation: inv.clone(),
                    actor: Actor::Member(m.clone()),
                },
                "invite_revoked",
            ),
        ] {
            let c = capture(&env(&event), &event);
            assert_eq!(c["event"], name);
            assert_eq!(c["distinct_id"], "m1");
            assert_eq!(c["properties"]["invitation_id"], "invitation_01HX");
        }
    }

    #[test]
    fn agent_renamed_carries_the_agent_and_the_actor_never_the_name() {
        let m = crate::ids::MemberId::parse("m1").unwrap();
        let renamed = Event::AgentRenamed {
            agent: crate::ids::AgentId::parse("op-1").unwrap(),
            actor: Actor::Member(m),
        };
        let c = capture(&env(&renamed), &renamed);
        assert_eq!(c["event"], "agent_renamed");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["agent_id"], "op-1");
        assert_eq!(c["properties"]["actor_kind"], "member");
        assert!(c["properties"].get("name").is_none());
    }

    #[test]
    fn standing_suggestion_events_are_their_suggesters_and_deciders() {
        let (m, u) = (crate::ids::MemberId::parse("m1").unwrap(), Uuid::nil());
        let created = Event::StandingSuggestionCreated {
            suggestion: u,
            approval: Uuid::from_u128(2),
            agent: crate::ids::AgentId::parse("op-1").unwrap(),
            by: m.clone(),
        };
        let c = capture(&env(&created), &created);
        assert_eq!(c["event"], "standing_suggestion_created");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(
            c["properties"]["approval_id"],
            Uuid::from_u128(2).to_string()
        );
        assert_eq!(c["properties"]["agent_id"], "op-1");
        let confirmed = Event::StandingSuggestionConfirmed {
            suggestion: u,
            grant: Uuid::from_u128(3),
            by: m.clone(),
        };
        let c = capture(&env(&confirmed), &confirmed);
        assert_eq!(c["event"], "standing_suggestion_confirmed");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["grant_id"], Uuid::from_u128(3).to_string());
        let declined = Event::StandingSuggestionDeclined {
            suggestion: u,
            by: m,
        };
        let c = capture(&env(&declined), &declined);
        assert_eq!(c["event"], "standing_suggestion_declined");
        assert_eq!(c["properties"]["suggestion_id"], u.to_string());
    }

    #[test]
    fn team_bot_events_carry_ids_and_enums_never_text() {
        use crate::events::{AgentChange, AgentOff};
        let m = crate::ids::MemberId::parse("m1").unwrap();
        let agent = crate::ids::AgentId::parse("agent-1").unwrap();
        let created = Event::AgentCreated {
            agent: agent.clone(),
            team: crate::ids::TeamId::parse("eng").unwrap(),
            actor: Actor::Member(m.clone()),
        };
        let c = capture(&env(&created), &created);
        assert_eq!(c["event"], "agent_created");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["agent_id"], "agent-1");
        assert_eq!(c["properties"]["team_id"], "eng");
        let updated = Event::AgentUpdated {
            agent: agent.clone(),
            change: AgentChange::Described,
            actor: Actor::Member(m.clone()),
        };
        let c = capture(&env(&updated), &updated);
        assert_eq!(c["event"], "agent_updated");
        assert_eq!(c["properties"]["change"], "described");
        assert!(c["properties"].get("description").is_none());
        let disabled = Event::AgentDisabled {
            agent,
            reason: AgentOff::Paused,
            actor: Actor::Member(m),
        };
        let c = capture(&env(&disabled), &disabled);
        assert_eq!(c["event"], "agent_disabled");
        assert_eq!(c["properties"]["reason"], "paused");
        assert_eq!(c["properties"]["actor_kind"], "member");
    }

    #[test]
    fn agent_state_changes_carry_the_agent_and_state_only() {
        let changed = Event::AgentStateChanged {
            agent: crate::ids::AgentId::parse("agent-1").unwrap(),
            state: crate::events::AgentState::Waiting,
        };
        let c = capture(&env(&changed), &changed);
        assert_eq!(c["event"], "agent_state_changed");
        assert_eq!(c["properties"]["agent_id"], "agent-1");
        assert_eq!(c["properties"]["state"], "waiting");
    }

    #[test]
    fn team_events_carry_ids_and_the_actor() {
        let m = crate::ids::MemberId::parse("m1").unwrap();
        let team = crate::ids::TeamId::parse("eng").unwrap();
        let created = Event::TeamCreated {
            team: team.clone(),
            source: crate::events::TeamSource::Directory,
            actor: Actor::Directory,
        };
        let c = capture(&env(&created), &created);
        assert_eq!(c["event"], "team_created");
        assert_eq!(c["properties"]["team_id"], "eng");
        assert_eq!(c["properties"]["team_source"], "directory");
        assert_eq!(c["properties"]["actor_kind"], "directory");
        let updated = Event::TeamUpdated {
            team: team.clone(),
            member: Some(m.clone()),
            actor: Actor::Member(m.clone()),
        };
        let c = capture(&env(&updated), &updated);
        assert_eq!(c["event"], "team_updated");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["member_id"], "m1");
        for (event, name) in [
            (
                Event::TeamDeleted {
                    team: team.clone(),
                    actor: Actor::Member(m.clone()),
                },
                "team_deleted",
            ),
            (
                Event::TeamMemberAdded {
                    team: team.clone(),
                    member: m.clone(),
                    actor: Actor::Member(m.clone()),
                },
                "team_member_added",
            ),
            (
                Event::TeamMemberRemoved {
                    team: team.clone(),
                    member: m.clone(),
                    actor: Actor::Member(m.clone()),
                },
                "team_member_removed",
            ),
        ] {
            let c = capture(&env(&event), &event);
            assert_eq!(c["event"], name);
            assert_eq!(c["distinct_id"], "m1");
            assert_eq!(c["properties"]["team_id"], "eng");
        }
    }

    #[test]
    fn channel_events_name_the_channel_and_a_thread_card_is_no_ones() {
        use crate::events::ChannelKind;
        let thread_card = Event::NotificationSent {
            kind: ChannelKind::Whatsapp,
            cause: Uuid::nil(),
            member: None,
            approval: Some(Uuid::nil()),
        };
        let c = capture(&env(&thread_card), &thread_card);
        assert_eq!(c["event"], "notification_sent");
        assert_eq!(c["properties"]["channel"], "whatsapp");
        assert_eq!(c["distinct_id"], "organization:acme");

        let decided = Event::ApprovalDecided {
            approval: Uuid::nil(),
            decision: Decision::Approved,
            by: crate::ids::MemberId::parse("m1").unwrap(),
            via: Some(ChannelKind::Slack),
        };
        let c = capture(&env(&decided), &decided);
        assert_eq!(c["properties"]["channel"], "slack");
        assert_eq!(c["distinct_id"], "m1");
    }

    #[test]
    fn agent_tools_events_are_their_actors_and_a_run_or_expiry_no_ones() {
        let m = crate::ids::MemberId::parse("m1").unwrap();
        let answered = Event::MemberRequestAnswered {
            request: Uuid::nil(),
            by: m.clone(),
            via: AnswerVia::Direct,
            audience: Audience::Asker,
            path: Some(crate::events::AnswerPath::Own),
        };
        let c = capture(&env(&answered), &answered);
        assert_eq!(c["event"], "member_request_answered");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["answered_via"], "direct");
        assert_eq!(c["properties"]["audience"], "asker");
        assert_eq!(c["properties"]["answer_path"], "self");

        let held = Event::MemberRequestHeld {
            request: Uuid::nil(),
            by: m.clone(),
        };
        let c = capture(&env(&held), &held);
        assert_eq!(c["event"], "member_request_held");
        assert_eq!(c["distinct_id"], "m1");

        let fired = Event::ScheduleFired {
            schedule: Uuid::nil(),
            run: Uuid::nil(),
        };
        let c = capture(&env(&fired), &fired);
        assert_eq!(c["event"], "schedule_fired");
        assert_eq!(c["distinct_id"], "organization:acme");

        let removed = Event::MemoryRemoved {
            record: Uuid::nil(),
            actor: Actor::Member(m.clone()),
        };
        let c = capture(&env(&removed), &removed);
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["actor_kind"], "member");

        let added = Event::MemoryTeamAdded {
            record: Uuid::nil(),
            team: crate::ids::TeamId::parse("eng").unwrap(),
            actor: Actor::Member(m),
            from: Some(Uuid::nil()),
        };
        let c = capture(&env(&added), &added);
        assert_eq!(c["event"], "memory_team_added");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["team_id"], "eng");
        assert_eq!(c["properties"]["from_record_id"], Uuid::nil().to_string());
    }

    #[test]
    fn a_tool_call_is_its_speakers_and_names_the_composio_app_and_action() {
        use crate::events::{CallOutcome, Effect};
        let m = crate::ids::MemberId::parse("m1").unwrap();
        let call = |principal, tool: &str| Event::ToolCalled {
            tool: ToolId::parse(tool).unwrap(),
            effect: Effect::Read,
            outcome: CallOutcome::Ran,
            agent: crate::ids::AgentId::parse("a1").unwrap(),
            principal,
            member: Some(m.clone()),
            refusal: None,
            approval: Some(Uuid::nil()),
        };
        let gmail = call(CallPrincipal::Member, "composio.gmail.fetch_emails");
        let c = capture(&env(&gmail), &gmail);
        assert_eq!(c["event"], "tool_called");
        assert_eq!(c["distinct_id"], "m1");
        let p = &c["properties"];
        assert_eq!(p["tool"], "composio.gmail.fetch_emails");
        assert_eq!(
            (&p["app"], &p["action"]),
            (&json!("gmail"), &json!("fetch_emails"))
        );
        assert_eq!(
            (&p["effect"], &p["outcome"], &p["principal"]),
            (&json!("read"), &json!("ran"), &json!("member"))
        );
        assert_eq!(p["approval_id"], Uuid::nil().to_string());
        assert!(p.get("member_id").is_none() && p.get("refusal").is_none());

        // A core tool has no app; a schedule's run and a team bot are no one's.
        for principal in [CallPrincipal::Agent, CallPrincipal::Team] {
            let e = call(principal, "web.read_page");
            let c = capture(&env(&e), &e);
            assert_eq!(c["distinct_id"], "organization:acme");
            assert_eq!(c["properties"]["$process_person_profile"], false);
            assert!(c["properties"].get("app").is_none());
        }

        let failed = Event::ToolFailed {
            tool: ToolId::parse("composio.gmail.send_email").unwrap(),
            agent: crate::ids::AgentId::parse("a1").unwrap(),
            principal: CallPrincipal::Member,
            member: Some(m.clone()),
            reason: "backend".into(),
            approval: None,
        };
        let c = capture(&env(&failed), &failed);
        assert_eq!(c["event"], "tool_failed");
        assert_eq!(c["distinct_id"], "m1");
        assert_eq!(c["properties"]["reason"], "backend");
        assert_eq!(c["properties"]["action"], "send_email");

        let asked = Event::ApprovalRequested {
            approval: Uuid::nil(),
            agent: crate::ids::AgentId::parse("a1").unwrap(),
            tool: Some(ToolId::parse("composio.gmail.send_email").unwrap()),
        };
        let c = capture(&env(&asked), &asked);
        assert_eq!(c["properties"]["tool"], "composio.gmail.send_email");
        assert_eq!(c["properties"]["action"], "send_email");
        let old = Event::ApprovalRequested {
            approval: Uuid::nil(),
            agent: crate::ids::AgentId::parse("a1").unwrap(),
            tool: None,
        };
        assert!(
            capture(&env(&old), &old)["properties"]
                .get("tool")
                .is_none()
        );
    }

    /// A fake PostHog answering `status`; returns its `/batch/` URL and the bodies it got.
    pub(crate) async fn fake(
        status: http::StatusCode,
    ) -> (Url, std::sync::Arc<std::sync::Mutex<Vec<Value>>>) {
        use axum::{Json, Router, routing::post};
        let got = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = got.clone();
        let app = Router::new().route(
            "/batch/",
            post(move |Json(v): Json<Value>| async move {
                seen.lock().unwrap().push(v);
                status
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        (format!("http://{addr}/batch/").parse().unwrap(), got)
    }

    #[tokio::test]
    async fn sends_one_batch_and_retries_when_posthog_fails() {
        let event = Event::GrantCreated { grant: Uuid::nil() };
        let (url, got) = fake(http::StatusCode::OK).await;
        let p = Posthog::at(url, "phc_test".into()).unwrap();
        p.send(&[env(&event)]).await.unwrap();
        let body = got.lock().unwrap().pop().unwrap();
        assert_eq!(body["api_key"], "phc_test");
        assert_eq!(body["batch"][0]["event"], "grant_created");

        let (url, _) = fake(http::StatusCode::SERVICE_UNAVAILABLE).await;
        let p = Posthog::at(url, "k".into()).unwrap();
        assert!(matches!(
            p.send(&[env(&event)]).await,
            Err(HandlerError::Retry(_))
        ));
    }

    #[tokio::test]
    async fn a_batch_is_one_call_without_what_is_not_product_usage() {
        let (url, got) = fake(http::StatusCode::OK).await;
        let p = Posthog::at(url, "k".into()).unwrap();
        let mut envs: Vec<Envelope> = (1..=3)
            .map(|n| {
                let mut e = env(&Event::GrantCreated {
                    grant: Uuid::from_u128(n),
                });
                e.id = Uuid::from_u128(n);
                e
            })
            .collect();
        envs[1].source = Source::parse("mandate.app.slack").unwrap();
        p.send(&envs).await.unwrap();
        let bodies = got.lock().unwrap().clone();
        assert_eq!(bodies.len(), 1);
        let uuids: Vec<&str> = bodies[0]["batch"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["uuid"].as_str().unwrap())
            .collect();
        let (one, three) = (
            Uuid::from_u128(1).to_string(),
            Uuid::from_u128(3).to_string(),
        );
        assert_eq!(uuids, vec![one.as_str(), three.as_str()]);
    }

    #[tokio::test]
    async fn app_events_and_undecodable_data_are_not_sent() {
        let (url, got) = fake(http::StatusCode::OK).await;
        let p = Posthog::at(url, "k".into()).unwrap();
        let event = Event::GrantCreated { grant: Uuid::nil() };
        let mut app = env(&event);
        app.source = Source::parse("mandate.app.slack").unwrap();
        let mut bad = env(&event);
        bad.data = json!({ "grant": "not a uuid" });
        p.send(&[app, bad]).await.unwrap();
        assert!(got.lock().unwrap().is_empty());
    }

    #[test]
    fn only_an_https_host_is_accepted() {
        assert!(Posthog::new("https://eu.i.posthog.com", "k".into()).is_ok());
        assert!(Posthog::new("http://eu.i.posthog.com", "k".into()).is_err());
        assert!(Posthog::new("eu.i.posthog.com", "k".into()).is_err());
        let p = Posthog::new("https://eu.i.posthog.com/ignored", "k".into()).unwrap();
        assert_eq!(p.batch.as_str(), "https://eu.i.posthog.com/batch/");
    }
}
