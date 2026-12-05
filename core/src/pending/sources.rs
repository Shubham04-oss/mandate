//! What a drafted answer used (ORY-212). The gate records every tool call that runs in a drafting
//! conversation, in the run's own transaction; the operator's answer goes out without the asked
//! member only if every one of them is public or shared with the whole org. Anything else,
//! including a tool this module does not know, holds the draft for them (fail closed).
use crate::ids::ToolId;
use crate::policy::Effect;
use crate::store::{StoreError, Tx};
use uuid::Uuid;

/// The answer itself, not a source of it.
const ANSWER_TOOL: &str = "member_request.answer";

/// What a person typed into the drafting conversation: it can carry anything, so it is a source
/// the core cannot classify (the core's own note is a notice, not a message).
pub const TYPED: &str = "conversation.message";

/// A tool the drafting conversation's own record shows ran but the gate never recorded: a call
/// served by a release before this one (during a rolling deploy or a rollback).
pub const UNRECORDED: &str = "conversation.tool";

/// A request delegated by a release that recorded no sources: nothing says what its draft used.
pub const UNTRACKED: &str = "request.untracked";

/// Tool names whose runs can be safe; any other name in the conversation's record holds the draft.
const SAFE_NAMES: &[&str] = &[
    ANSWER_TOOL,
    "web.search",
    "web.read_page",
    "directory.expand",
];

/// Tools that act with the asked member's own access: their connected accounts (Composio and
/// its skills), their memory, their browser sessions, their pending items, and the resolver.
const PRIVATE: &[&str] = &[
    "composio.",
    "skills.",
    "memory.",
    "web.session.",
    "pending.",
    RESOLVE,
];

/// The resolver ranks by whom the speaker works with: private to a drafting conversation's asked
/// member. A thread's answering side runs as no one, so the resolver refuses it and reads nothing.
const RESOLVE: &str = "directory.resolve";

/// What a conversation sends on to another member or agent. Sending brings nothing in, so the
/// `private_context` check leaves these out (the gate records the call before it runs).
pub const ASKING: &[&str] = &["agents.ask", "agents.reply", "ask_member"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// The public web, read with no one's credentials.
    Public,
    /// Org-wide data any member's agent reads as well (the directory).
    Shared,
    /// The asked member's own data or access.
    Private,
    /// Not known to be safe.
    Unknown,
}

impl Class {
    pub fn as_str(self) -> &'static str {
        match self {
            Class::Public => "public",
            Class::Shared => "shared",
            Class::Private => "private",
            Class::Unknown => "unknown",
        }
    }

    /// Whether an answer may use it and still go out unreviewed.
    pub fn safe(self) -> bool {
        matches!(self, Class::Public | Class::Shared)
    }
}

/// One tool and effect a drafting conversation ran, and how often.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    pub tool: String,
    pub effect: String,
    pub calls: i64,
}

impl Source {
    pub fn class(&self) -> Class {
        classify(&self.tool, &self.effect)
    }
}

/// Safe only by name and effect: a search, a read of an admin-allowlisted public page (an
/// External read asked for another host), or an org-wide directory read. Never by who else holds
/// the tool: the asker having the same app does not make the owner's data theirs.
pub fn classify(tool: &str, effect: &str) -> Class {
    match (tool, effect) {
        ("web.search" | "web.read_page", "read") => Class::Public,
        ("directory.expand", "read") => Class::Shared,
        _ if PRIVATE.iter().any(|p| tool.starts_with(p)) => Class::Private,
        _ => Class::Unknown,
    }
}

/// True when every source is safe; no sources at all is safe.
pub fn safe(sources: &[Source]) -> bool {
    sources.iter().all(|s| s.class().safe())
}

/// Records a run as a source of the request `conversation` was opened to draft; nothing for any
/// other conversation. In the gate's transaction, so a call never runs unrecorded.
pub async fn record(
    tx: &mut Tx,
    conversation: Uuid,
    tool: &ToolId,
    effect: Effect,
) -> Result<(), StoreError> {
    if tool.as_str() == ANSWER_TOOL {
        return Ok(());
    }
    // An agent thread's answering side (ORY-232): what its reply may have drawn on.
    if !THREAD_OWN.contains(&tool.as_str()) {
        sqlx::query(
            "insert into agent_thread_sources (tenant_id, thread, tool, effect) \
             select t.tenant_id, t.id, $2, $3 from agent_threads t \
             where t.tenant_id = current_setting('mandate.tenant', true) \
             and t.target_conversation = $1",
        )
        .bind(conversation)
        .bind(tool.as_str())
        .bind(effect.as_str())
        .execute(&mut **tx)
        .await?;
    }
    sqlx::query(
        "insert into member_request_sources (tenant_id, request, tool, effect) \
         select c.tenant_id, c.origin_request, $2, $3 from conversations c \
         where c.tenant_id = current_setting('mandate.tenant', true) and c.id = $1 \
         and c.origin_request is not null",
    )
    .bind(conversation)
    .bind(tool.as_str())
    .bind(effect.as_str())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// An agent thread's own tools (ORY-232): replying and closing are the thread itself, not a
/// source of what the reply says. Reading other threads is not among them: that is unknown.
const THREAD_OWN: &[&str] = &["agents.reply", "agents.close"];

/// Whether a thread's reply (or a question its answering side asks on) may go unreviewed: every
/// source public or org-wide, as for a brokered answer, or a resolver read (refused there).
/// Anything else, a team bot's memory included, holds it.
pub fn thread_safe(sources: &[Source]) -> bool {
    sources
        .iter()
        .all(|s| s.class().safe() || (s.tool == RESOLVE && s.effect == "read"))
}

/// Every tool and effect the answering side of `thread` ran, then anything its conversation's own
/// record shows that the gate did not record (a person typing, or a call an older release served).
pub async fn of_thread(tx: &mut Tx, thread: Uuid) -> Result<Vec<Source>, StoreError> {
    of_thread_but(tx, thread, &[]).await
}

/// `of_thread`, leaving out `skip` tools both where the gate recorded them and in the
/// conversation's own record.
pub async fn of_thread_but(
    tx: &mut Tx,
    thread: Uuid,
    skip: &[&str],
) -> Result<Vec<Source>, StoreError> {
    let rows: Vec<(String, String, i64)> = sqlx::query_as(
        "select tool, effect, count(*) from agent_thread_sources \
         where tenant_id = current_setting('mandate.tenant', true) and thread = $1 \
         group by tool, effect order by min(id)",
    )
    .bind(thread)
    .fetch_all(&mut **tx)
    .await?;
    let mut known: Vec<&str> = SAFE_NAMES.to_vec();
    known.push(RESOLVE);
    known.extend_from_slice(THREAD_OWN);
    known.extend_from_slice(skip);
    let (typed, unrecorded): (i64, i64) = sqlx::query_as(
        "select \
           (select count(*) from conversation_events e \
            where e.tenant_id = t.tenant_id and e.conversation = t.target_conversation \
            and e.kind = 'message' and e.data->>'role' = 'user'), \
           (select count(*) from conversation_events e \
            where e.tenant_id = t.tenant_id and e.conversation = t.target_conversation \
            and e.kind = 'tool' and not (coalesce(e.data->>'name', '') = any($2))) \
         from agent_threads t \
         where t.tenant_id = current_setting('mandate.tenant', true) and t.id = $1",
    )
    .bind(thread)
    .bind(&known)
    .fetch_optional(&mut **tx)
    .await?
    // No such thread: nothing says what it used, so it is not safe.
    .unwrap_or((0, 1));
    let mut out: Vec<Source> = rows
        .into_iter()
        .filter(|(tool, ..)| !skip.contains(&tool.as_str()))
        .map(|(tool, effect, calls)| Source {
            tool,
            effect,
            calls,
        })
        .collect();
    for (tool, calls) in [(TYPED, typed), (UNRECORDED, unrecorded)] {
        if calls > 0 {
            out.push(Source {
                tool: tool.to_owned(),
                effect: "read".to_owned(),
                calls,
            });
        }
    }
    Ok(out)
}

/// Whether a question or follow-up written in `conversation` may leave it unreviewed: yes, unless
/// the conversation answers for someone else (a thread's answering side or a member request's
/// drafting conversation) and used anything there but public or org-wide sources.
pub async fn may_ask_on(tx: &mut Tx, conversation: Uuid) -> Result<bool, StoreError> {
    if let Some(t) = super::threads::answering_in(tx, conversation).await? {
        return Ok(thread_safe(&of_thread_but(tx, t.id, ASKING).await?));
    }
    match super::requests::origin_of(tx, conversation).await? {
        Some((request, _)) => Ok(safe(&of_but(tx, request, ASKING).await?)),
        None => Ok(true),
    }
}

/// Every tool and effect recorded for `request`, first used first, then any messages a person
/// typed into its drafting conversation.
pub async fn of(tx: &mut Tx, request: Uuid) -> Result<Vec<Source>, StoreError> {
    of_but(tx, request, &[]).await
}

/// `of`, leaving out `skip` tools both where the gate recorded them and in the conversation's own
/// record.
pub async fn of_but(tx: &mut Tx, request: Uuid, skip: &[&str]) -> Result<Vec<Source>, StoreError> {
    let rows: Vec<(String, String, i64)> = sqlx::query_as(
        "select tool, effect, count(*) from member_request_sources \
         where tenant_id = current_setting('mandate.tenant', true) and request = $1 \
         group by tool, effect order by min(id)",
    )
    .bind(request)
    .fetch_all(&mut **tx)
    .await?;
    let mut known: Vec<&str> = SAFE_NAMES.to_vec();
    known.extend_from_slice(skip);
    // Every release writes the conversation's record, so these hold a draft whose calls an
    // older release served without recording them.
    let (typed, unrecorded, tracked): (i64, i64, bool) = sqlx::query_as(
        "select \
           (select count(*) from conversation_events e \
            where e.tenant_id = r.tenant_id and e.conversation = r.delegated_conversation \
            and e.kind = 'message' and e.data->>'role' = 'user'), \
           (select count(*) from conversation_events e \
            where e.tenant_id = r.tenant_id and e.conversation = r.delegated_conversation \
            and e.kind = 'tool' and not (coalesce(e.data->>'name', '') = any($2))), \
           r.sources_tracked or r.delegated_conversation is null \
         from member_requests r \
         where r.tenant_id = current_setting('mandate.tenant', true) and r.id = $1",
    )
    .bind(request)
    .bind(&known)
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or((0, 0, false));
    let mut out: Vec<Source> = rows
        .into_iter()
        .filter(|(tool, ..)| !skip.contains(&tool.as_str()))
        .map(|(tool, effect, calls)| Source {
            tool,
            effect,
            calls,
        })
        .collect();
    for (tool, calls) in [
        (TYPED, typed),
        (UNRECORDED, unrecorded),
        (UNTRACKED, i64::from(!tracked)),
    ] {
        if calls > 0 {
            out.push(Source {
                tool: tool.to_owned(),
                effect: "read".to_owned(),
                calls,
            });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(tool: &str, effect: &str) -> Source {
        Source {
            tool: tool.into(),
            effect: effect.into(),
            calls: 1,
        }
    }

    #[test]
    fn the_owners_accounts_memory_browser_and_items_are_private() {
        for tool in [
            "composio.gmail.gmail_fetch_emails",
            "composio.googledrive.find_file",
            "skills.find",
            "memory.recall",
            "memory.save",
            "web.session.read",
            "web.session.open",
            "pending.get",
            // In a drafting conversation it ranks by whom the asked member works with (ORY-289).
            "directory.resolve",
        ] {
            assert_eq!(classify(tool, "read"), Class::Private, "{tool}");
            assert!(!safe(&[source(tool, "read")]), "{tool}");
        }
    }

    #[test]
    fn public_web_reads_and_org_wide_directory_reads_are_safe() {
        assert_eq!(classify("web.search", "read"), Class::Public);
        assert_eq!(classify("web.read_page", "read"), Class::Public);
        assert_eq!(classify("directory.expand", "read"), Class::Shared);
        assert!(safe(&[]), "no tools at all");
        assert!(safe(&[
            source("web.search", "read"),
            source("directory.expand", "read")
        ]));
    }

    #[test]
    fn anything_unknown_or_not_a_plain_read_is_held() {
        // A page outside the read allowlist was approved as External: not a known public read.
        assert_eq!(classify("web.read_page", "external"), Class::Unknown);
        assert_eq!(classify("directory.expand", "write"), Class::Unknown);
        for tool in [
            TYPED,
            "web.submit_form",
            "ask_member",
            "schedule.list",
            "linear.read",
            "",
        ] {
            assert_eq!(classify(tool, "read"), Class::Unknown, "{tool}");
        }
        // One unsafe source holds the whole answer.
        assert!(!safe(&[
            source("web.search", "read"),
            source("something.new", "read")
        ]));
    }

    #[test]
    fn a_thread_reply_is_safe_only_on_public_or_org_wide_sources() {
        assert!(thread_safe(&[]));
        assert!(thread_safe(&[
            source("web.search", "read"),
            source("directory.expand", "read"),
            // The answering side runs as no one: the resolver refuses it.
            source("directory.resolve", "read")
        ]));
        // Memory, a team bot's included, is held.
        assert!(!thread_safe(&[source("memory.recall", "read")]));
        for tool in [
            "composio.gmail.gmail_fetch_emails",
            "web.session.read",
            "agents.ask",
            "agents.thread",
            TYPED,
            UNRECORDED,
        ] {
            assert!(!thread_safe(&[source(tool, "read")]), "{tool}");
        }
        assert!(!thread_safe(&[source("directory.resolve", "write")]));
    }

    #[test]
    fn sending_on_is_skipped_by_the_private_context_check_but_still_holds_an_answer() {
        for tool in ASKING {
            assert!(!SAFE_NAMES.contains(tool), "{tool} is skipped, never safe");
            assert_eq!(classify(tool, "read"), Class::Unknown, "{tool}");
        }
    }
}
