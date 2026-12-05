//! `/v1/inbox`: one server-side queue of everything that needs the signed-in member (ORY-184).
//! It reads the existing tables with the visibility rules their own endpoints use, and each item
//! settles itself: once decided, answered, ended or expired it moves to `done`. Summaries are
//! built from ids and tool words only, never from question text, prompts or arguments.
use crate::api::agents::{AGENT_COLS, AGENT_JOINS, display_name};
use crate::api::approvals::{MAY_DECIDE, PENDING, State as ApprovalState, state_of};
use crate::api::org::{PAGE, bounded, is_admin, person, ts};
use crate::api::session::Session;
use crate::api::standing;
use crate::api::{ApiError, ApiState};
use crate::ids::{MemberId, TeamId};
use crate::pending::State as PendingState;
use crate::pending::requests;
use crate::store::{StoreError, Tx};
use crate::team_digest;
use axum::Json;
use axum::extract::{Query, State};
use axum::routing::get;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// A grant ending within this long needs someone to renew it.
const GRANT_WARNING: Duration = Duration::days(3);
/// How long a settled item stays under `done`.
const DONE_FOR: Duration = Duration::days(7);
/// A team digest is news for a day, until the next one.
const DIGEST_NEWS_FOR: Duration = Duration::days(1);
/// The most rows read from each source; counts and pages are over what was read.
// ponytail: a member with more than this many items of one type in a week sees the newest only.
const PER_SOURCE: i64 = 200;

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/inbox", get(list))
        .route("/v1/inbox/count", get(count))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Tab {
    NeedsYou,
    Fyi,
    Done,
}

impl Tab {
    const ALL: [Tab; 3] = [Tab::NeedsYou, Tab::Fyi, Tab::Done];

    fn as_str(self) -> &'static str {
        match self {
            Tab::NeedsYou => "needs_you",
            Tab::Fyi => "fyi",
            Tab::Done => "done",
        }
    }

    fn parse(s: &str) -> Option<Tab> {
        Tab::ALL.into_iter().find(|t| t.as_str() == s)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Kind {
    Approval,
    Question,
    Handoff,
    RunBlocked,
    RunFailed,
    GrantEnding,
    /// "Always allow" asked for a standing grant (ORY-210).
    StandingSuggestion,
    /// An org admin opened one of the caller's chats as admin (ORY-213).
    AdminAccess,
    /// What one of the caller's teams' bots did yesterday (ORY-218).
    TeamDigest,
    /// A reply to another agent held for the caller to review (ORY-232).
    AgentReply,
}

impl Kind {
    const ALL: [Kind; 10] = [
        Kind::Approval,
        Kind::Question,
        Kind::Handoff,
        Kind::RunBlocked,
        Kind::RunFailed,
        Kind::GrantEnding,
        Kind::StandingSuggestion,
        Kind::AdminAccess,
        Kind::TeamDigest,
        Kind::AgentReply,
    ];

    fn as_str(self) -> &'static str {
        match self {
            Kind::Approval => "approval",
            Kind::Question => "question",
            Kind::Handoff => "handoff",
            Kind::RunBlocked => "run_blocked",
            Kind::RunFailed => "run_failed",
            Kind::GrantEnding => "grant_ending",
            Kind::StandingSuggestion => "standing_suggestion",
            Kind::AdminAccess => "admin_access",
            Kind::TeamDigest => "team_digest",
            Kind::AgentReply => "agent_reply",
        }
    }

    fn parse(s: &str) -> Option<Kind> {
        Kind::ALL.into_iter().find(|k| k.as_str() == s)
    }
}

/// How a `done` item settled: its final state, and who settled it when someone did.
#[derive(Debug, Clone)]
struct Resolution {
    how: &'static str,
    by: Option<String>,
    at: Option<OffsetDateTime>,
}

#[derive(Debug, Clone)]
struct Item {
    kind: Kind,
    source: String,
    tab: Tab,
    created_at: OffsetDateTime,
    expires_at: Option<OffsetDateTime>,
    agent: Option<String>,
    /// A team named directly (a team's grant); otherwise the agent's team.
    team: Option<String>,
    summary: String,
    tool: Option<String>,
    grant: Option<Uuid>,
    link: Option<String>,
    resolution: Option<Resolution>,
    /// The member who did it, when that is the news (an admin's access).
    by: Option<String>,
    /// A standing suggestion's exact grant and evidence.
    suggestion: Option<Value>,
    /// A team digest's day and counts.
    digest: Option<Value>,
}

impl Item {
    fn id(&self) -> String {
        format!("{}:{}", self.kind.as_str(), self.source)
    }
}

fn settled(
    how: &'static str,
    by: Option<String>,
    at: Option<OffsetDateTime>,
) -> Option<Resolution> {
    Some(Resolution { how, by, at })
}

/// Pending and decidable needs you; pending and only yours to wait on is FYI; the rest is done.
fn approval_tab(state: ApprovalState, may_decide: bool) -> Tab {
    match (state, may_decide) {
        (ApprovalState::Pending, true) => Tab::NeedsYou,
        (ApprovalState::Pending, false) => Tab::Fyi,
        _ => Tab::Done,
    }
}

/// The `/v1/approvals` rule: the caller's own requests and what they may decide.
async fn approvals(
    tx: &mut Tx,
    me: &MemberId,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    // Open and settled are read apart, each with its own limit, so settled ones never crowd out
    // what still waits on a decision; a settled one counts from its latest settling time.
    let open = format!("{PENDING} and a.expires_at > $1");
    let closed = format!(
        "not ({PENDING} and a.expires_at > $1) and greatest(a.approved_at, a.denied_at, \
         a.used_at, a.expired_at, case when a.expires_at <= $1 then a.expires_at end) \
         > $1 - $3::interval"
    );
    let mut rows = Vec::new();
    for filter in [open, closed] {
        rows.extend(
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "select a.id, a.agent, a.tool, a.requested_at, a.expires_at, a.approved_by, \
                 a.denied_by, a.used_at, a.expired_at, \
                 coalesce(a.approved_at, a.denied_at) as decided_at, \
                 {MAY_DECIDE} as may_decide from approvals a \
                 where a.tenant_id = current_setting('mandate.tenant', true) \
                 and (a.requested_by = $2 or {MAY_DECIDE}) and {filter} \
                 order by a.requested_at desc, a.id desc limit {PER_SOURCE}"
            )))
            .bind(now)
            .bind(me.as_str())
            .bind(pg_interval(DONE_FOR))
            .fetch_all(&mut **tx)
            .await?,
        );
    }
    let mut out = Vec::with_capacity(rows.len());
    for r in &rows {
        let state = state_of(r, now)?;
        let tab = approval_tab(state, r.try_get("may_decide")?);
        let tool: String = r.try_get("tool")?;
        let id: Uuid = r.try_get("id")?;
        let decided_by: Option<String> = r
            .try_get::<Option<String>, _>("approved_by")?
            .or(r.try_get("denied_by")?);
        let expires_at: OffsetDateTime = r.try_get("expires_at")?;
        let summary = match tab {
            Tab::NeedsYou => format!("Approve {tool}"),
            Tab::Fyi => format!("Waiting for an approver: {tool}"),
            Tab::Done => format!("{tool} {}", state.as_str()),
        };
        let at = match state {
            ApprovalState::Expired => Some(expires_at),
            _ => r.try_get("decided_at")?,
        };
        let resolution = (tab == Tab::Done).then_some(Resolution {
            how: state.as_str(),
            by: decided_by,
            at,
        });
        out.push(Item {
            kind: Kind::Approval,
            source: id.to_string(),
            tab,
            created_at: r.try_get("requested_at")?,
            expires_at: Some(expires_at),
            agent: Some(r.try_get("agent")?),
            team: None,
            summary,
            tool: Some(tool),
            grant: None,
            link: Some(format!("/approvals/{id}")),
            resolution,
            by: None,
            suggestion: None,
            digest: None,
        });
    }
    Ok(out)
}

/// How a question asked of or by the caller shows (ORY-212): waiting, or a draft held for them,
/// needs them; their agent drafting, their agent's own open ask, or an answer their agent sent on
/// its own is FYI; anything else settled is done.
fn question_tab(state: PendingState, asked_me: bool, held: bool, auto: bool) -> Tab {
    match (state, asked_me) {
        (PendingState::Waiting, true) => Tab::NeedsYou,
        (PendingState::Working, true) if held => Tab::NeedsYou,
        (s, _) if s.is_open() => Tab::Fyi,
        (PendingState::Answered, true) if auto => Tab::Fyi,
        _ => Tab::Done,
    }
}

/// The `/v1/requests` boxes: asked of the caller and asked by the caller's agent. The question,
/// draft and sources are on `/v1/requests/{id}`, never in a summary.
async fn questions(
    tx: &mut Tx,
    me: &MemberId,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    let mut out = Vec::new();
    for asked_me in [true, false] {
        for r in requests::list(tx, me, asked_me).await? {
            let state = r.state_at(now);
            let held = r.draft.is_some();
            let auto = r.answer_path.as_deref() == Some("auto");
            let tab = question_tab(state, asked_me, held, auto);
            // A request settles within its day, so its asking time bounds how long it is done,
            // and how long an answer sent on its own stays FYI.
            if !state.is_open() && r.created_at <= now - DONE_FOR {
                continue;
            }
            let summary = match (tab, asked_me) {
                (Tab::NeedsYou, _) if held => "Your agent drafted an answer for you to review",
                (Tab::NeedsYou, _) => "A teammate asked you a question",
                (Tab::Fyi, true) if auto => "Your agent answered a teammate's question",
                (Tab::Fyi, true) => "Your agent is drafting an answer",
                (Tab::Fyi, false) => "Your agent asked a teammate a question",
                (_, true) => "A question to you",
                (_, false) => "A question your agent asked",
            };
            let link = match r.delegated_conversation {
                Some(c) if state == PendingState::Working && asked_me && !held => {
                    format!("/agent/{c}")
                }
                _ => format!("/requests/{}", r.id),
            };
            let resolution = (!state.is_open()).then(|| Resolution {
                how: state.as_str(),
                by: r.answered_by.clone(),
                at: None,
            });
            out.push(Item {
                kind: Kind::Question,
                source: r.id.to_string(),
                tab,
                created_at: r.created_at,
                expires_at: Some(r.expires_at),
                agent: Some(r.agent.clone()),
                team: None,
                summary: summary.to_owned(),
                tool: None,
                grant: None,
                link: Some(link),
                resolution,
                by: None,
                suggestion: None,
                digest: None,
            });
        }
    }
    Ok(out)
}

/// The `/v1/pending` rule for handoffs: a browser task asked by the caller, in a session they
/// opened. Open needs them; settled is done.
async fn handoffs(
    tx: &mut Tx,
    me: &MemberId,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    type HandoffRow = (
        Uuid,
        String,
        String,
        OffsetDateTime,
        OffsetDateTime,
        Option<OffsetDateTime>,
        Uuid,
    );
    let rows: Vec<HandoffRow> = sqlx::query_as(
        "select p.id, p.agent, p.state, p.created_at, p.expires_at, p.settled_at, b.id \
             from pending_items p \
             join tool_tasks t on t.tenant_id = p.tenant_id and t.id = p.id \
             join browser_sessions b on b.tenant_id = p.tenant_id \
               and b.id = t.browser_session and b.member = p.requested_by \
             where p.tenant_id = current_setting('mandate.tenant', true) and p.kind = 'tool_task' \
             and p.requested_by = $1 \
             and coalesce(p.settled_at, p.expires_at) > $2 - $3::interval \
             order by (p.state in ('waiting', 'working') and p.expires_at > $2) desc, \
               p.created_at desc, p.id desc limit $4",
    )
    .bind(me.as_str())
    .bind(now)
    .bind(pg_interval(DONE_FOR))
    .bind(PER_SOURCE)
    .fetch_all(&mut **tx)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (id, agent, state, created_at, expires_at, settled_at, session) in rows {
        let Some(state) = PendingState::parse(&state) else {
            continue;
        };
        let state = state.at(expires_at, now);
        let open = state.is_open();
        out.push(Item {
            kind: Kind::Handoff,
            source: id.to_string(),
            tab: if open { Tab::NeedsYou } else { Tab::Done },
            created_at,
            expires_at: Some(expires_at),
            agent: Some(agent),
            team: None,
            summary: if open {
                "Your agent handed you the browser".to_owned()
            } else {
                format!("Browser handoff {}", state.as_str())
            },
            tool: None,
            grant: None,
            link: Some(format!("/browser/{session}")),
            resolution: if open {
                None
            } else {
                settled(state.as_str(), None, settled_at.or(Some(expires_at)))
            },
            by: None,
            suggestion: None,
            digest: None,
        });
    }
    Ok(out)
}

/// How a reply the caller reviews shows (ORY-232): held in an open thread needs them; anything
/// else is done.
fn agent_reply_tab(state: &str, open: bool) -> Tab {
    if state == "held" && open {
        Tab::NeedsYou
    } else {
        Tab::Done
    }
}

/// Agent-thread replies held for the caller to review: their personal agent's, or a bot's of a
/// team they admin. Never the draft or the question here; those are on `/v1/agent-threads/{id}`.
async fn agent_replies(
    tx: &mut Tx,
    me: &MemberId,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    type ReplyRow = (
        Uuid,
        Uuid,
        String,
        OffsetDateTime,
        Option<OffsetDateTime>,
        Option<String>,
        String,
        bool,
        OffsetDateTime,
    );
    let rows: Vec<ReplyRow> = sqlx::query_as(
        "select m.id, m.thread, m.state, m.created_at, m.decided_at, m.decided_by, t.target_agent, \
           t.state = 'open' and t.expires_at > $2, t.expires_at \
         from agent_messages m join agent_threads t on t.tenant_id = m.tenant_id and t.id = m.thread \
         where m.tenant_id = current_setting('mandate.tenant', true) and m.side = 'target' \
         and m.state in ('held', 'released', 'declined', 'dropped') \
         and ((t.target_team is null and t.target_member = $1) or exists (select 1 from team_members tm \
           where tm.tenant_id = t.tenant_id and tm.team_id = t.target_team and tm.member_id = $1 \
           and tm.role = 'admin')) \
         and (m.state = 'held' or coalesce(m.decided_at, m.created_at) > $2 - $3::interval) \
         order by m.created_at desc, m.id desc limit $4",
    )
    .bind(me.as_str())
    .bind(now)
    .bind(pg_interval(DONE_FOR))
    .bind(PER_SOURCE)
    .fetch_all(&mut **tx)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for (id, thread, state, created_at, decided_at, decided_by, agent, open, expires_at) in rows {
        let tab = agent_reply_tab(&state, open);
        let how = match state.as_str() {
            "released" => "released",
            "declined" => "declined",
            // Held in a thread that ended, or dropped when it did.
            _ => "expired",
        };
        out.push(Item {
            kind: Kind::AgentReply,
            source: id.to_string(),
            tab,
            created_at,
            expires_at: Some(expires_at),
            agent: Some(agent),
            team: None,
            summary: match tab {
                Tab::NeedsYou => "Your agent drafted a reply to another agent for you to review",
                _ => "A reply to another agent",
            }
            .to_owned(),
            tool: None,
            grant: None,
            link: Some(format!("/agent-threads/{thread}")),
            resolution: (tab == Tab::Done).then_some(Resolution {
                how,
                by: decided_by,
                at: decided_at,
            }),
            by: None,
            suggestion: None,
            digest: None,
        });
    }
    Ok(out)
}

/// A failed scheduled run of the caller's schedule needs them until a later run of it starts or
/// the schedule is removed.
// ponytail: `run_blocked` is not listed apart: a run waiting on a person already shows as its
// approval, question or handoff; failed trigger runs (no schedule) are not listed yet.
async fn failed_runs(
    tx: &mut Tx,
    me: &MemberId,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    type RunRow = (
        Uuid,
        Option<Uuid>,
        OffsetDateTime,
        String,
        String,
        Option<OffsetDateTime>,
        Option<OffsetDateTime>,
    );
    let rows: Vec<RunRow> = sqlx::query_as(
        "select r.id, r.conversation, r.started_at, s.agent, s.state, s.removed_at, \
         (select min(l.started_at) from schedule_runs l where l.tenant_id = r.tenant_id \
           and l.schedule = r.schedule and l.started_at > r.started_at and l.outcome = 'started') \
         from schedule_runs r join schedules s on s.tenant_id = r.tenant_id and s.id = r.schedule \
         where r.tenant_id = current_setting('mandate.tenant', true) and r.outcome = 'failed' \
         and s.created_by = $1 and r.started_at > $2 - $3::interval \
         order by r.started_at desc, r.id desc limit $4",
    )
    .bind(me.as_str())
    .bind(now)
    .bind(pg_interval(DONE_FOR))
    .bind(PER_SOURCE)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, conversation, started_at, agent, schedule, removed_at, later)| {
                let resolution = match (later, schedule.as_str()) {
                    (Some(at), _) => settled("later_run_started", None, Some(at)),
                    (None, "removed") => settled("schedule_removed", None, removed_at),
                    _ => None,
                };
                Item {
                    kind: Kind::RunFailed,
                    source: id.to_string(),
                    tab: if resolution.is_some() {
                        Tab::Done
                    } else {
                        Tab::NeedsYou
                    },
                    created_at: started_at,
                    expires_at: None,
                    agent: Some(agent),
                    team: None,
                    summary: "A scheduled run of your agent failed".to_owned(),
                    tool: None,
                    grant: None,
                    link: Some(
                        conversation
                            .map_or_else(|| "/activity".to_owned(), |c| format!("/agent/{c}")),
                    ),
                    resolution,
                    by: None,
                    suggestion: None,
                    digest: None,
                }
            },
        )
        .collect())
}

/// Grants ending within three days, for org admins only, who see and renew grants (`/v1/grants`).
/// An ended one is done.
// ponytail: renewing replaces the ended row (`POST /v1/grants`), so a renewed grant leaves the
// list instead of showing under done; revoking one does the same.
async fn grants_ending(
    tx: &mut Tx,
    admin: bool,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    if !admin {
        return Ok(vec![]);
    }
    // Ending soonest first, so the limit keeps what still needs renewing over what has ended.
    let rows: Vec<(Uuid, String, String, String, OffsetDateTime)> = sqlx::query_as(
        "select r.id, r.principal_kind, r.principal_id, r.tool, r.expires_at from grants r \
         where r.tenant_id = current_setting('mandate.tenant', true) \
         and r.expires_at > $1 - $2::interval and r.expires_at <= $1 + $3::interval \
         order by r.expires_at <= $1, r.expires_at, r.id limit $4",
    )
    .bind(now)
    .bind(pg_interval(DONE_FOR))
    .bind(pg_interval(GRANT_WARNING))
    .bind(PER_SOURCE)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, kind, principal, tool, expires_at)| {
            let ended = expires_at <= now;
            Item {
                kind: Kind::GrantEnding,
                source: id.to_string(),
                tab: if ended { Tab::Done } else { Tab::NeedsYou },
                // When it started needing someone: the warning window's start.
                created_at: expires_at - GRANT_WARNING,
                expires_at: Some(expires_at),
                agent: (kind == "agent").then(|| principal.clone()),
                team: (kind == "team").then_some(principal),
                summary: if ended {
                    format!("Grant for {tool} ended")
                } else {
                    format!("Grant for {tool} ends soon")
                },
                tool: Some(tool),
                grant: Some(id),
                link: Some("/?settings=tools".to_owned()),
                resolution: if ended {
                    settled("expired", None, Some(expires_at))
                } else {
                    None
                },
                by: None,
                suggestion: None,
                digest: None,
            }
        })
        .collect())
}

/// Each time an org admin opened one of the caller's chats as admin (ORY-213): FYI, naming the
/// admin, the chat and when, while the access lasts; done once it has ended.
async fn admin_accesses(
    tx: &mut Tx,
    me: &MemberId,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    type AccessRow = (Uuid, Uuid, String, String, OffsetDateTime, OffsetDateTime);
    let rows: Vec<AccessRow> = sqlx::query_as(
        "select x.id, x.conversation, x.admin, c.agent, x.created_at, x.expires_at \
         from conversation_admin_access x join conversations c \
           on c.tenant_id = x.tenant_id and c.id = x.conversation \
         where x.tenant_id = current_setting('mandate.tenant', true) and c.member = $1 \
         and x.expires_at > $2 - $3::interval \
         order by x.created_at desc, x.id desc limit $4",
    )
    .bind(me.as_str())
    .bind(now)
    .bind(pg_interval(DONE_FOR))
    .bind(PER_SOURCE)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, conversation, admin, agent, created_at, expires_at)| {
            let ended = expires_at <= now;
            Item {
                kind: Kind::AdminAccess,
                source: id.to_string(),
                tab: if ended { Tab::Done } else { Tab::Fyi },
                created_at,
                expires_at: Some(expires_at),
                agent: Some(agent),
                team: None,
                summary: "An admin opened your chat to read it".to_owned(),
                tool: None,
                grant: None,
                link: Some(format!("/agent/{conversation}")),
                resolution: if ended {
                    settled("expired", None, Some(expires_at))
                } else {
                    None
                },
                by: Some(admin),
                suggestion: None,
                digest: None,
            }
        })
        .collect())
}

/// The daily digests of the teams the caller is on now (ORY-218), whatever their org role: FYI for
/// a day, then done.
async fn team_digests(
    tx: &mut Tx,
    me: &MemberId,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    let since = now - DIGEST_NEWS_FOR - DONE_FOR;
    let digests = team_digest::of_member(tx, me, since, PER_SOURCE).await?;
    Ok(digests
        .into_iter()
        .map(|d| {
            let expires_at = d.created_at + DIGEST_NEWS_FOR;
            let ended = expires_at <= now;
            Item {
                kind: Kind::TeamDigest,
                source: d.id.to_string(),
                tab: if ended { Tab::Done } else { Tab::Fyi },
                created_at: d.created_at,
                expires_at: Some(expires_at),
                agent: None,
                summary: d.counts.summary(d.day),
                tool: None,
                grant: None,
                link: Some(format!("/teams/{}", d.team)),
                team: Some(d.team),
                resolution: if ended {
                    settled("expired", None, Some(expires_at))
                } else {
                    None
                },
                by: None,
                suggestion: None,
                digest: Some(d.counts.json(d.day)),
            }
        })
        .collect())
}

/// Standing-grant suggestions: org admins, who confirm grants, decide open ones; the suggester
/// waits on theirs under FYI, then sees how it went under Done, since a decided one waits on no one.
// ponytail: a suggestion whose agent was since removed stays open until an admin declines it.
async fn standing_suggestions(
    tx: &mut Tx,
    me: &MemberId,
    admin: bool,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    // Open first, so the limit keeps what still needs deciding over what was settled.
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {} from standing_suggestions x \
         where x.tenant_id = current_setting('mandate.tenant', true) \
         and ($1 or x.suggested_by = $2) and (x.state = 'open' or x.decided_at > $3 - $4::interval) \
         order by x.state = 'open' desc, x.suggested_at desc, x.id desc limit $5",
        standing::COLS
    )))
    .bind(admin)
    .bind(me.as_str())
    .bind(now)
    .bind(pg_interval(DONE_FOR))
    .bind(PER_SOURCE)
    .fetch_all(&mut **tx)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in &rows {
        let id: Uuid = r.try_get("id")?;
        let tool: String = r.try_get("tool")?;
        let state: String = r.try_get("state")?;
        let kind: String = r.try_get("principal_kind")?;
        let principal: String = r.try_get("principal_id")?;
        let mine = r.try_get::<String, _>("suggested_by")? == me.as_str();
        let open = state == "open";
        let tab = match (open, admin, mine) {
            (true, true, _) => Tab::NeedsYou,
            (true, _, true) => Tab::Fyi,
            _ => Tab::Done,
        };
        let summary = if open && tab == Tab::NeedsYou {
            let (n, m): (i32, i32) = (r.try_get("approved")?, r.try_get("asked")?);
            let days: i32 = r.try_get("window_days")?;
            format!("Always allow {tool}? Approved {n} of {m} times in {days} days")
        } else if open {
            format!("Waiting for an admin: always allow {tool}")
        } else {
            format!("Always allow {tool} {state}")
        };
        let resolution = if open {
            None
        } else {
            let how = if state == "confirmed" {
                "confirmed"
            } else {
                "declined"
            };
            settled(how, r.try_get("decided_by")?, r.try_get("decided_at")?)
        };
        out.push(Item {
            kind: Kind::StandingSuggestion,
            source: id.to_string(),
            tab,
            created_at: r.try_get("suggested_at")?,
            expires_at: None,
            agent: Some(r.try_get("agent")?),
            team: (kind == "team").then_some(principal),
            summary,
            tool: Some(tool),
            grant: r.try_get("granted")?,
            link: Some("/?settings=tools".to_owned()),
            resolution,
            by: None,
            suggestion: Some(standing::detail(r)?),
            digest: None,
        });
    }
    Ok(out)
}

/// A duration as a Postgres interval literal, for `$n::interval`.
fn pg_interval(d: Duration) -> String {
    format!("{} seconds", d.whole_seconds())
}

/// Everything for the caller, every tab and type, newest first; one read serves list and count,
/// so the badges always equal the list.
async fn gather(
    tx: &mut Tx,
    session: &Session,
    now: OffsetDateTime,
) -> Result<Vec<Item>, StoreError> {
    let me = &session.member;
    let admin = is_admin(tx, session).await?;
    let mut items = approvals(tx, me, now).await?;
    items.extend(questions(tx, me, now).await?);
    items.extend(handoffs(tx, me, now).await?);
    items.extend(failed_runs(tx, me, now).await?);
    items.extend(grants_ending(tx, admin, now).await?);
    items.extend(standing_suggestions(tx, me, admin, now).await?);
    items.extend(admin_accesses(tx, me, now).await?);
    items.extend(team_digests(tx, me, now).await?);
    items.extend(agent_replies(tx, me, now).await?);
    sort(&mut items);
    Ok(items)
}

fn sort(items: &mut [Item]) {
    items.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id().cmp(&a.id()))
    });
}

/// The agents the items name: display name, owner and team.
struct AgentInfo {
    name: String,
    owner: Option<Value>,
    team: Option<String>,
}

async fn agents(tx: &mut Tx, items: &[Item]) -> Result<HashMap<String, AgentInfo>, StoreError> {
    let mut ids: Vec<String> = items.iter().filter_map(|i| i.agent.clone()).collect();
    ids.sort();
    ids.dedup();
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {AGENT_COLS} from agents g {AGENT_JOINS} \
         where g.tenant_id = current_setting('mandate.tenant', true) and g.id = any($1)"
    )))
    .bind(&ids)
    .fetch_all(&mut **tx)
    .await?;
    let mut out = HashMap::with_capacity(rows.len());
    for r in &rows {
        let owner = match r.try_get::<Option<String>, _>("g_om")? {
            Some(m) => Some(person(
                &m,
                r.try_get("g_om_name")?,
                r.try_get("g_om_email")?,
            )),
            None => None,
        };
        out.insert(
            r.try_get("g_id")?,
            AgentInfo {
                name: display_name(r.try_get("g_name")?),
                owner,
                team: r.try_get("g_ot")?,
            },
        );
    }
    Ok(out)
}

/// `{id, name}` for each team and member the page names.
async fn names(
    tx: &mut Tx,
    table: &'static str,
    mut ids: Vec<String>,
) -> Result<HashMap<String, Option<String>>, StoreError> {
    ids.sort();
    ids.dedup();
    let q = format!(
        "select id, name from {table} where tenant_id = current_setting('mandate.tenant', true) and id = any($1)"
    );
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(sqlx::AssertSqlSafe(q))
        .bind(&ids)
        .fetch_all(&mut **tx)
        .await?;
    Ok(rows.into_iter().collect())
}

/// Fills in each item's team from its agent, so the team filter sees it.
fn with_teams(items: &mut [Item], agents: &HashMap<String, AgentInfo>) {
    for i in items {
        if i.team.is_none() {
            i.team = i
                .agent
                .as_ref()
                .and_then(|a| agents.get(a))
                .and_then(|a| a.team.clone());
        }
    }
}

fn named(id: &str, names: &HashMap<String, Option<String>>) -> Value {
    let name = names
        .get(id)
        .cloned()
        .flatten()
        .unwrap_or_else(|| id.to_owned());
    json!({ "id": id, "name": name })
}

fn view(
    i: &Item,
    agents: &HashMap<String, AgentInfo>,
    teams: &HashMap<String, Option<String>>,
    members: &HashMap<String, Option<String>>,
) -> Value {
    let agent = i.agent.as_deref().map(|a| match agents.get(a) {
        Some(info) => json!({ "id": a, "name": info.name }),
        // An agent since removed keeps its id, never a made-up name.
        None => json!({ "id": a, "name": display_name(None) }),
    });
    let owner = i
        .agent
        .as_deref()
        .and_then(|a| agents.get(a))
        .and_then(|a| a.owner.as_ref())
        .map(|o| json!({ "id": o["id"], "name": o["name"] }));
    let mut v = json!({
        "id": i.id(),
        "type": i.kind.as_str(),
        "tab": i.tab.as_str(),
        "created_at": ts(i.created_at),
        "expires_at": i.expires_at.map(ts),
        "agent": agent,
        "owner": owner,
        "team": i.team.as_deref().map(|t| named(t, teams)),
        "summary": i.summary,
        "tool": i.tool,
        "grant": i.grant.map(|g| g.to_string()),
        "link": i.link,
        "resolution": i.resolution.as_ref().map(|r| json!({
            "how": r.how,
            "by": r.by.as_deref().map(|m| named(m, members)),
            "at": r.at.map(ts),
        })),
    });
    // Only on its own type, so every other item keeps its shape.
    if let Some(x) = &i.suggestion {
        v["suggestion"] = x.clone();
    }
    if let Some(b) = &i.by {
        v["by"] = named(b, members);
    }
    if let Some(x) = &i.digest {
        v["digest"] = x.clone();
    }
    v
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    #[serde(default)]
    tab: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    team: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
}

fn parse_team(team: Option<String>) -> Result<Option<TeamId>, ApiError> {
    bounded(team, 128)?
        .map(|t| TeamId::parse(&t).map_err(|_| ApiError::invalid_input()))
        .transpose()
}

/// `<created_at as unix nanoseconds>.<item id>`: the position of the last item shown.
fn parse_cursor(c: &str) -> Result<(OffsetDateTime, String), ApiError> {
    let bad = ApiError::invalid_input;
    let (t, id) = c.split_once('.').ok_or_else(bad)?;
    let t = t.parse::<i128>().map_err(|_| bad())?;
    let (kind, source) = id.split_once(':').ok_or_else(bad)?;
    if Kind::parse(kind).is_none() || Uuid::parse_str(source).is_err() {
        return Err(bad());
    }
    Ok((
        OffsetDateTime::from_unix_timestamp_nanos(t).map_err(|_| bad())?,
        id.to_owned(),
    ))
}

fn cursor_of(i: &Item) -> String {
    format!("{}.{}", i.created_at.unix_timestamp_nanos(), i.id())
}

/// One page of the sorted items after `cursor`, and the cursor of the next page if there is one.
fn page<'a>(
    items: &'a [&'a Item],
    cursor: Option<&(OffsetDateTime, String)>,
) -> (&'a [&'a Item], Option<String>) {
    let start = match cursor {
        None => 0,
        Some((at, id)) => items
            .iter()
            .position(|i| (i.created_at, i.id()) < (*at, id.clone()))
            .unwrap_or(items.len()),
    };
    let rest = &items[start..];
    let n = rest.len().min(PAGE as usize);
    let next = (rest.len() > n).then(|| cursor_of(rest[n - 1]));
    (&rest[..n], next)
}

/// `GET /v1/inbox?tab=&type=&team=&cursor=`: one tab (default `needs_you`), newest first.
#[tracing::instrument(name = "inbox.list", skip_all, fields(member = %session.member))]
async fn list(
    State(s): State<Arc<ApiState>>,
    session: Session,
    q: Result<Query<ListQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let tab = match q.tab.as_deref() {
        None | Some("") => Tab::NeedsYou,
        Some(t) => Tab::parse(t).ok_or_else(ApiError::invalid_input)?,
    };
    let kind = match q.kind.as_deref() {
        None | Some("") => None,
        Some(k) => Some(Kind::parse(k).ok_or_else(ApiError::invalid_input)?),
    };
    let team = parse_team(q.team)?;
    let cursor = bounded(q.cursor, 160)?
        .map(|c| parse_cursor(&c))
        .transpose()?;
    let now = OffsetDateTime::now_utc();
    let mut tx = s.store.begin(&session.tenant).await?;
    let mut items = gather(&mut tx, &session, now).await?;
    let agents = agents(&mut tx, &items).await?;
    with_teams(&mut items, &agents);
    let shown: Vec<&Item> = items
        .iter()
        .filter(|i| i.tab == tab && kind.is_none_or(|k| i.kind == k))
        .filter(|i| {
            team.as_ref()
                .is_none_or(|t| i.team.as_deref() == Some(t.as_str()))
        })
        .collect();
    let (shown, next) = page(&shown, cursor.as_ref());
    let teams = names(
        &mut tx,
        "teams",
        shown.iter().filter_map(|i| i.team.clone()).collect(),
    )
    .await?;
    let by = shown
        .iter()
        .flat_map(|i| {
            let settled_by = i.resolution.as_ref().and_then(|r| r.by.clone());
            settled_by.into_iter().chain(i.by.clone())
        })
        .collect();
    let members = names(&mut tx, "members", by).await?;
    tx.commit().await.map_err(StoreError::from)?;
    let items: Vec<Value> = shown
        .iter()
        .map(|i| view(i, &agents, &teams, &members))
        .collect();
    Ok(Json(json!({ "items": items, "next": next })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CountQuery {
    #[serde(default)]
    team: Option<String>,
}

/// Per tab, and per type for `needs_you`; every type is present, zero or not.
fn counts(items: &[Item], team: Option<&TeamId>) -> Value {
    let mut tabs: BTreeMap<Tab, u64> = Tab::ALL.into_iter().map(|t| (t, 0)).collect();
    let mut kinds: BTreeMap<Kind, u64> = Kind::ALL.into_iter().map(|k| (k, 0)).collect();
    for i in items {
        if team.is_some_and(|t| i.team.as_deref() != Some(t.as_str())) {
            continue;
        }
        *tabs.entry(i.tab).or_default() += 1;
        if i.tab == Tab::NeedsYou {
            *kinds.entry(i.kind).or_default() += 1;
        }
    }
    let mut v = json!({});
    for (t, n) in tabs {
        v[t.as_str()] = json!(n);
    }
    v["needs_you_by_type"] = kinds
        .into_iter()
        .map(|(k, n)| (k.as_str().to_owned(), json!(n)))
        .collect::<serde_json::Map<_, _>>()
        .into();
    v
}

/// `GET /v1/inbox/count?team=`: the badges, over exactly what `/v1/inbox` lists.
#[tracing::instrument(name = "inbox.count", skip_all, fields(member = %session.member))]
async fn count(
    State(s): State<Arc<ApiState>>,
    session: Session,
    q: Result<Query<CountQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let team = parse_team(q.team)?;
    let now = OffsetDateTime::now_utc();
    let mut tx = s.store.begin(&session.tenant).await?;
    let mut items = gather(&mut tx, &session, now).await?;
    let agents = agents(&mut tx, &items).await?;
    with_teams(&mut items, &agents);
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(counts(&items, team.as_ref())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(kind: Kind, n: u128, at: i64, tab: Tab) -> Item {
        Item {
            kind,
            source: Uuid::from_u128(n).to_string(),
            tab,
            created_at: OffsetDateTime::from_unix_timestamp(at).unwrap(),
            expires_at: None,
            agent: None,
            team: None,
            summary: String::new(),
            tool: None,
            grant: None,
            link: None,
            resolution: None,
            by: None,
            suggestion: None,
            digest: None,
        }
    }

    #[test]
    fn every_tab_and_type_round_trips_and_nothing_else_parses() {
        for t in Tab::ALL {
            assert_eq!(Tab::parse(t.as_str()), Some(t));
        }
        for k in Kind::ALL {
            assert_eq!(Kind::parse(k.as_str()), Some(k));
        }
        assert_eq!(Tab::parse("you"), None);
        assert_eq!(Kind::parse("approvals"), None);
    }

    #[test]
    fn an_approval_needs_you_only_while_pending_and_yours_to_decide() {
        assert_eq!(approval_tab(ApprovalState::Pending, true), Tab::NeedsYou);
        assert_eq!(approval_tab(ApprovalState::Pending, false), Tab::Fyi);
        for s in [
            ApprovalState::Approved,
            ApprovalState::Denied,
            ApprovalState::Used,
            ApprovalState::Expired,
        ] {
            assert_eq!(approval_tab(s, true), Tab::Done);
            assert_eq!(approval_tab(s, false), Tab::Done);
        }
    }

    #[test]
    fn a_held_draft_needs_its_owner_and_an_answer_sent_on_its_own_is_fyi() {
        use PendingState::*;
        // (state, asked me, held, auto) -> tab
        let rows = [
            (Waiting, true, false, false, Tab::NeedsYou),
            (Working, true, false, false, Tab::Fyi),
            (Working, true, true, false, Tab::NeedsYou),
            (Answered, true, false, true, Tab::Fyi),
            (Answered, true, false, false, Tab::Done),
            (Declined, true, true, false, Tab::Done),
            (Expired, true, true, false, Tab::Done),
            // The asker's side never changes with how it was answered.
            (Working, false, true, false, Tab::Fyi),
            (Answered, false, false, true, Tab::Done),
        ];
        for (state, asked_me, held, auto, want) in rows {
            assert_eq!(
                question_tab(state, asked_me, held, auto),
                want,
                "{state:?} {asked_me} {held} {auto}"
            );
        }
    }

    #[test]
    fn a_held_reply_needs_its_reviewer_only_while_its_thread_is_open() {
        assert_eq!(agent_reply_tab("held", true), Tab::NeedsYou);
        assert_eq!(agent_reply_tab("held", false), Tab::Done);
        for s in ["released", "declined", "dropped"] {
            assert_eq!(agent_reply_tab(s, true), Tab::Done, "{s}");
        }
    }

    #[test]
    fn pages_walk_every_item_once_in_order() {
        let mut items: Vec<Item> = (0..(PAGE as u128 * 2 + 3))
            // Pairs share a time, so the id breaks ties.
            .map(|n| item(Kind::Approval, n, (n / 2) as i64, Tab::NeedsYou))
            .collect();
        sort(&mut items);
        let all: Vec<&Item> = items.iter().collect();
        let mut seen = vec![];
        let mut cursor = None;
        loop {
            let (p, next) = page(&all, cursor.as_ref());
            seen.extend(p.iter().map(|i| i.id()));
            match next {
                Some(c) => cursor = Some(parse_cursor(&c).unwrap()),
                None => break,
            }
        }
        let want: Vec<String> = items.iter().map(Item::id).collect();
        assert_eq!(seen, want);
    }

    #[test]
    fn a_cursor_must_name_an_item() {
        assert!(parse_cursor("1.approval:00000000-0000-0000-0000-000000000001").is_ok());
        assert!(parse_cursor("1.nope:00000000-0000-0000-0000-000000000001").is_err());
        assert!(parse_cursor("1.approval:x").is_err());
        assert!(parse_cursor("x.approval:00000000-0000-0000-0000-000000000001").is_err());
        assert!(parse_cursor("approval").is_err());
    }

    #[test]
    fn counts_cover_every_tab_and_type() {
        let mut a = item(Kind::Approval, 1, 1, Tab::NeedsYou);
        a.team = Some("eng".into());
        let items = vec![
            a,
            item(Kind::Question, 2, 2, Tab::NeedsYou),
            item(Kind::Handoff, 3, 3, Tab::Done),
            item(Kind::GrantEnding, 4, 4, Tab::Fyi),
        ];
        let c = counts(&items, None);
        assert_eq!(c["needs_you"], 2);
        assert_eq!(c["fyi"], 1);
        assert_eq!(c["done"], 1);
        assert_eq!(c["needs_you_by_type"]["approval"], 1);
        assert_eq!(c["needs_you_by_type"]["question"], 1);
        assert_eq!(c["needs_you_by_type"]["standing_suggestion"], 0);
        assert_eq!(c["needs_you_by_type"]["admin_access"], 0);
        assert_eq!(c["needs_you_by_type"]["team_digest"], 0);
        let eng = TeamId::parse("eng").unwrap();
        let c = counts(&items, Some(&eng));
        assert_eq!(c["needs_you"], 1);
        assert_eq!(c["done"], 0);
    }
}
