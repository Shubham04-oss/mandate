//! Schedules: the model, cron conversion and occurrences (docs/tools.md, section 4). EventBridge
//! Scheduler holds the timers; the `schedules` row is the authority the fire reader and the gate
//! read, so a removal or pause applies at commit.
pub mod fire;
pub mod run;
pub mod sync;

use crate::assertion::RENEW_GRACE;
use crate::events::{self, Actor, Event};
use crate::ids::{AgentId, MemberId, SpaceId};
use crate::policy::RunMode;
use crate::settings::{self, Switch};
use crate::store::{self, StoreError, Tx};
use croner::Cron;
use croner::parser::{CronParser, Seconds, Year};
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::BTreeSet;
use time::format_description::well_known::Rfc3339;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// At least this long between two runs of one schedule (tools.md 4.1).
pub const MIN_GAP: Duration = Duration::hours(1);
/// How many upcoming occurrences the minimum gap is checked over.
const CHECKED: usize = 50;
/// A one-time run is at most this far ahead.
pub const MAX_AHEAD: Duration = Duration::days(365);
/// Live (not removed) schedules per agent and per org.
pub const PER_AGENT: i64 = 20;
pub const PER_ORG: i64 = 100;
/// A run's calls, reports and renewals stop this long after it started.
pub const RUN_TTL: Duration = Duration::seconds(RENEW_GRACE);
/// A firing matches an occurrence within this much, and is stale after `STALE`.
pub const SLACK: Duration = Duration::minutes(1);
pub const STALE: Duration = Duration::hours(1);

const DAYS: [&str; 7] = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const MONTHS: [&str; 12] = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
];

/// Why a timing is refused; never echoes the input.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum WhenError {
    #[error("the cron is not a 5-field cron of numbers, ranges, steps and names")]
    Cron,
    #[error("the time zone is not an IANA zone")]
    Timezone,
    #[error("a cron may restrict the day of the month or the day of the week, not both")]
    BothDays,
    #[error("runs must be at least an hour apart")]
    TooFrequent,
    #[error("the time is in the past")]
    Past,
    #[error("the time is more than a year ahead")]
    TooFar,
    #[error("the schedule never runs")]
    Never,
}

/// One cron field: the values it allows, and whether that is all of them.
struct Field {
    values: BTreeSet<u8>,
    all: bool,
}

/// One field of a 5-field cron: `*`, values, ranges, `*/step` or `a-b/step`, comma-separated;
/// month and weekday also take three-letter names. Nothing else (`L`, `W`, `#`, `?`, `@`).
fn field(raw: &str, lo: u8, hi: u8, names: &[&str], offset: u8) -> Option<Field> {
    let value = |s: &str| -> Option<u8> {
        if !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()) {
            return s.parse::<u8>().ok().filter(|v| (lo..=hi).contains(v));
        }
        let i = names.iter().position(|n| n.eq_ignore_ascii_case(s))?;
        u8::try_from(i).ok().map(|i| i + offset)
    };
    let mut values = BTreeSet::new();
    for item in raw.split(',') {
        let (base, step) = match item.split_once('/') {
            Some((b, s)) => (b, Some(s.parse::<u8>().ok().filter(|s| *s >= 1)?)),
            None => (item, None),
        };
        let (from, to) = match base.split_once('-') {
            _ if base == "*" => (lo, hi),
            Some((a, b)) => (value(a)?, value(b)?),
            // A step needs `*` or a range (POSIX; EventBridge reads `5/15` differently).
            None if step.is_some() => return None,
            None => {
                let v = value(base)?;
                (v, v)
            }
        };
        if from > to {
            return None;
        }
        values.extend((from..=to).step_by(usize::from(step.unwrap_or(1))));
    }
    Some(Field {
        all: values.len() == usize::from(hi - lo) + 1,
        values,
    })
}

fn list(f: &Field, name: impl Fn(u8) -> String) -> String {
    if f.all {
        return "*".into();
    }
    f.values
        .iter()
        .map(|v| name(*v))
        .collect::<Vec<_>>()
        .join(",")
}

/// A checked cron: its normal form (what is stored and what croner reads) and EventBridge's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronSpec {
    pub cron: String,
    pub eventbridge: String,
}

/// Parses a 5-field cron into the normal form both croner and EventBridge read the same way:
/// `*` for an unrestricted field, else the explicit list; weekdays 0 to 6 (7 is Sunday too).
pub fn normalize(cron: &str) -> Result<CronSpec, WhenError> {
    let parts: Vec<&str> = cron.split_whitespace().collect();
    let [m, h, dom, mon, dow] = parts.as_slice() else {
        return Err(WhenError::Cron);
    };
    let bad = WhenError::Cron;
    let m = field(m, 0, 59, &[], 0).ok_or(bad)?;
    let h = field(h, 0, 23, &[], 0).ok_or(bad)?;
    let dom = field(dom, 1, 31, &[], 0).ok_or(bad)?;
    let mon = field(mon, 1, 12, &MONTHS, 1).ok_or(bad)?;
    let mut dow = field(dow, 0, 7, &DAYS, 0).ok_or(bad)?;
    if dow.values.remove(&7) {
        dow.values.insert(0);
    }
    dow.all = dow.values.len() == 7;
    if !dom.all && !dow.all {
        return Err(WhenError::BothDays);
    }
    let num = |v: u8| v.to_string();
    let day = |v: u8| DAYS[usize::from(v % 7)].to_owned();
    let (m, h, dom_s, mon_s) = (
        list(&m, num),
        list(&h, num),
        list(&dom, num),
        list(&mon, num),
    );
    let dow_n = list(&dow, num);
    // EventBridge wants `?` in exactly one of the two day fields, and weekday names (its numbers
    // start at 1 for Sunday).
    let (eb_dom, eb_dow) = if dow.all {
        (dom_s.clone(), "?".to_owned())
    } else {
        ("?".to_owned(), list(&dow, day))
    };
    Ok(CronSpec {
        cron: format!("{m} {h} {dom_s} {mon_s} {dow_n}"),
        eventbridge: format!("cron({m} {h} {eb_dom} {mon_s} {eb_dow} *)"),
    })
}

fn zone(name: &str) -> Result<jiff::tz::TimeZone, WhenError> {
    let ok = !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/_-+".contains(&b));
    if !ok {
        return Err(WhenError::Timezone);
    }
    jiff::tz::TimeZone::get(name).map_err(|_| WhenError::Timezone)
}

fn parsed(cron: &str) -> Result<Cron, WhenError> {
    CronParser::builder()
        .seconds(Seconds::Disallowed)
        .year(Year::Disallowed)
        .build()
        .parse(cron)
        .map_err(|_| WhenError::Cron)
}

fn to_jiff(t: OffsetDateTime, tz: &jiff::tz::TimeZone) -> Option<jiff::ZonedDateTime> {
    Some(
        jiff::Timestamp::from_second(t.unix_timestamp())
            .ok()?
            .to_zoned_datetime(tz.clone()),
    )
}

fn from_jiff(z: &jiff::ZonedDateTime) -> Option<OffsetDateTime> {
    OffsetDateTime::from_unix_timestamp(z.timestamp().as_second()).ok()
}

/// When a schedule runs: a normalized cron in an IANA zone, or once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum When {
    Cron { cron: String, timezone: String },
    At(OffsetDateTime),
}

impl When {
    /// `{ "cron", "timezone" }` or `{ "at" }` (RFC 3339), checked against `now`: a cron is
    /// normalized and at least hourly over its next 50 runs, an `at` within the next year.
    pub fn parse(v: &Value, now: OffsetDateTime) -> Result<When, WhenError> {
        let obj = v.as_object().ok_or(WhenError::Cron)?;
        let s = |k: &str| obj.get(k).and_then(Value::as_str);
        let when = match (s("cron"), s("timezone"), s("at"), obj.len()) {
            (Some(cron), Some(tz), None, 2) => {
                zone(tz)?;
                When::Cron {
                    cron: normalize(cron)?.cron,
                    timezone: tz.to_owned(),
                }
            }
            (None, None, Some(at), 1) => {
                let at = OffsetDateTime::parse(at, &Rfc3339).map_err(|_| WhenError::Past)?;
                // EventBridge's `at()` has whole seconds.
                When::At(at.replace_nanosecond(0).map_err(|_| WhenError::Past)?)
            }
            _ => return Err(WhenError::Cron),
        };
        when.check(now)?;
        Ok(when)
    }

    pub fn check(&self, now: OffsetDateTime) -> Result<(), WhenError> {
        match self {
            When::At(at) if *at <= now => Err(WhenError::Past),
            When::At(at) if *at > now + MAX_AHEAD => Err(WhenError::TooFar),
            When::At(_) => Ok(()),
            When::Cron { cron, timezone } => {
                let c = parsed(cron)?;
                let start = to_jiff(now, &zone(timezone)?).ok_or(WhenError::Cron)?;
                let runs: Vec<OffsetDateTime> = c
                    .iter_after(start)
                    .take(CHECKED)
                    .filter_map(|z| from_jiff(&z))
                    .collect();
                if runs.is_empty() {
                    return Err(WhenError::Never);
                }
                if runs.windows(2).any(|w| w[1] - w[0] < MIN_GAP) {
                    return Err(WhenError::TooFrequent);
                }
                Ok(())
            }
        }
    }

    /// The first run strictly after `t`.
    pub fn next_after(&self, t: OffsetDateTime) -> Option<OffsetDateTime> {
        match self {
            When::At(at) => (*at > t).then_some(*at),
            When::Cron { cron, timezone } => {
                let start = to_jiff(t, &zone(timezone).ok()?)?;
                let next = parsed(cron)
                    .ok()?
                    .find_next_occurrence(&start, false)
                    .ok()?;
                from_jiff(&next)
            }
        }
    }

    /// Whether a firing for `t` is one of this schedule's runs (within a minute).
    pub fn produces(&self, t: OffsetDateTime) -> bool {
        let near = |o: OffsetDateTime| (o - t).abs() <= SLACK;
        match self {
            When::At(at) => near(*at),
            When::Cron { .. } => self
                .next_after(t - SLACK - Duration::seconds(1))
                .is_some_and(near),
        }
    }

    /// EventBridge's `ScheduleExpression` and `ScheduleExpressionTimezone`.
    pub fn eventbridge(&self) -> Result<(String, String), WhenError> {
        match self {
            When::Cron { cron, timezone } => Ok((normalize(cron)?.eventbridge, timezone.clone())),
            When::At(at) => {
                let f = time::macros::format_description!(
                    "at([year]-[month]-[day]T[hour]:[minute]:[second])"
                );
                let utc = at.to_offset(time::UtcOffset::UTC);
                Ok((utc.format(&f).map_err(|_| WhenError::Past)?, "UTC".into()))
            }
        }
    }

    pub fn to_json(&self) -> Value {
        match self {
            When::Cron { cron, timezone } => json!({ "cron": cron, "timezone": timezone }),
            When::At(at) => json!({ "at": at.format(&Rfc3339).unwrap_or_default() }),
        }
    }
}

/// A `schedules` row.
#[derive(Debug, Clone)]
pub struct Schedule {
    pub id: Uuid,
    pub agent: AgentId,
    pub created_by: MemberId,
    pub title: String,
    pub prompt: String,
    pub when: When,
    /// `None` on the web; the Slack space otherwise.
    pub space: Option<SpaceId>,
    pub run_mode: RunMode,
    pub state: String,
    pub generation: i32,
    pub created_at: OffsetDateTime,
}

pub(crate) const COLUMNS: &str = "id, agent, created_by, title, prompt, cron, timezone, run_at, \
     space, run_mode, state, generation, created_at";

/// A stored run mode; anything unknown is the strictest, `read_only`.
pub fn parse_mode(s: &str) -> RunMode {
    mode(s).unwrap_or(RunMode::ReadOnly)
}

fn mode(s: &str) -> Option<RunMode> {
    serde_json::from_value(Value::String(s.to_owned())).ok()
}

impl Schedule {
    pub(crate) fn from_row(r: &sqlx::postgres::PgRow) -> Result<Schedule, StoreError> {
        let cron: Option<String> = r.try_get("cron")?;
        let run_at: Option<OffsetDateTime> = r.try_get("run_at")?;
        let when = match (cron, run_at) {
            (Some(cron), _) => When::Cron {
                cron,
                timezone: r.try_get("timezone")?,
            },
            (None, Some(at)) => When::At(at),
            (None, None) => return Err(StoreError::Db(sqlx::Error::RowNotFound)),
        };
        let space: Option<String> = r.try_get("space")?;
        let run_mode: String = r.try_get("run_mode")?;
        Ok(Schedule {
            id: r.try_get("id")?,
            agent: AgentId::parse(r.try_get("agent")?)?,
            created_by: MemberId::parse(r.try_get("created_by")?)?,
            title: r.try_get("title")?,
            prompt: r.try_get("prompt")?,
            when,
            space: space.as_deref().map(SpaceId::parse).transpose()?,
            // Unknown cannot be stored (a check constraint); the strictest if it ever were.
            run_mode: mode(&run_mode).unwrap_or(RunMode::ReadOnly),
            state: r.try_get("state")?,
            generation: r.try_get("generation")?,
            created_at: r.try_get("created_at")?,
        })
    }

    pub fn next_run_at(&self, now: OffsetDateTime) -> Option<OffsetDateTime> {
        (self.state == "active")
            .then(|| self.when.next_after(now))
            .flatten()
    }
}

/// The schedule `id` in this tenant, `for update` when `lock`.
pub async fn load(tx: &mut Tx, id: Uuid, lock: bool) -> Result<Option<Schedule>, StoreError> {
    let lock = if lock { " for update" } else { "" };
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {COLUMNS} from schedules \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1{lock}"
    )))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    row.as_ref().map(Schedule::from_row).transpose()
}

/// Removes a live schedule and publishes `schedule.removed.v1` in the caller's transaction; false
/// if it was already removed (nothing published). The next firing and every later call of its
/// runs stop at commit (tools.md 4.1). Removing a one-time schedule its own firing already removed
/// ends that open run instead (bookkeeping, as a settle is), so the gate stops accepting it.
pub async fn remove(tx: &mut Tx, id: Uuid, actor: Actor) -> Result<bool, StoreError> {
    let done: Option<Uuid> = sqlx::query_scalar(
        "update schedules set state = 'removed', removed_at = now(), updated_at = now(), \
           generation = generation + 1 \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 \
         and state <> 'removed' returning id",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    if done.is_some() {
        events::publish(
            tx,
            Event::ScheduleRemoved {
                schedule: id,
                actor,
            },
        )
        .await?;
    } else {
        // The run `live_run` still accepts as `completed`: the one its firing removed it with.
        sqlx::query(
            "update schedule_runs r set finished_at = now() from schedules s \
             where r.tenant_id = current_setting('mandate.tenant', true) and r.schedule = $1 \
             and s.tenant_id = r.tenant_id and s.id = r.schedule and s.state = 'removed' \
             and s.run_at is not null and s.removed_at = r.started_at and r.finished_at is null",
        )
        .bind(id)
        .execute(&mut **tx)
        .await?;
    }
    Ok(done.is_some())
}

/// A member who leaves the org takes their schedules with them, in the removal's transaction.
pub async fn remove_for_member(tx: &mut Tx, member: &MemberId) -> Result<(), StoreError> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "select id from schedules where tenant_id = current_setting('mandate.tenant', true) \
         and created_by = $1 and state <> 'removed' order by id for update",
    )
    .bind(member.as_str())
    .fetch_all(&mut **tx)
    .await?;
    for id in ids {
        remove(tx, id, Actor::Directory).await?;
    }
    Ok(())
}

/// Whether `member` may see and change schedule `s`: its creator, a decider of its agent (the
/// personal operator's owner, or whoever may approve for the bot's team), or an org admin.
pub async fn may_manage(
    tx: &mut Tx,
    member: &MemberId,
    is_admin: bool,
    s: &Schedule,
) -> Result<bool, StoreError> {
    if is_admin || s.created_by == *member {
        return Ok(true);
    }
    decides(tx, member, &s.agent).await
}

/// A decider of `agent` for its schedules: the same people who decide its approvals, so a team
/// that chose approvers leaves its other members out (ORY-93 step 4).
pub async fn decides(tx: &mut Tx, member: &MemberId, agent: &AgentId) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(concat!(
        "select exists (select 1 from agents g where g.tenant_id = current_setting('mandate.tenant', true) \
           and g.id = $1 and (g.owner_member = $2 or ",
        store::team_approver!("$2"),
        "))",
    ))
    .bind(agent.as_str())
    .bind(member.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

/// A live run, as the gate, the registry and renewal accept it (tools.md 4.3, 18.8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveRun {
    pub run: Uuid,
    /// The schedule it fired from; `None` for a Composio trigger's run.
    pub schedule: Option<Uuid>,
    /// The accountable member: the schedule's creator, or whoever set the trigger.
    pub creator: MemberId,
    pub conversation: Option<Uuid>,
    /// The schedule's (or trigger's) own mode; the gate narrows it by the settings ceiling.
    pub run_mode: RunMode,
}

/// Why a run may not act, and its creator when the run is this agent's (to account it to).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunRefusal {
    pub reason: &'static str,
    pub creator: Option<MemberId>,
}

/// Run `run` of `agent`, if it may still act now: started, not settled, under two hours old,
/// and its creator still may use the agent (which also needs the agent enabled). A scheduled
/// run also needs its schedule active (or the one-time schedule its own firing completed) and
/// `tools.schedules` on; a trigger's run needs its trigger active, its connection active and its
/// app enabled. A paused or removed schedule or trigger is `schedule_inactive`; any other miss
/// `agent_principal`.
pub async fn live_run(
    tx: &mut Tx,
    agent: &AgentId,
    run: Uuid,
    now: OffsetDateTime,
) -> Result<Result<LiveRun, RunRefusal>, StoreError> {
    if let Some(live) = source_run(tx, agent, run, now).await? {
        return Ok(live);
    }
    // Not a schedule's or a trigger's run: a helper's, whose id is its run (ORY-229), or an agent
    // thread's answering side, whose id is its run (ORY-232).
    match live_helper(tx, agent, run, now).await? {
        Some(live) => Ok(live),
        None => crate::pending::threads::live(tx, agent, run, now).await,
    }
}

/// Ends the run whose conversation `conv` is, once its turn settles (`close_run`).
pub async fn finish_run(tx: &mut Tx, conv: Uuid) -> Result<bool, StoreError> {
    let run: Option<Uuid> = sqlx::query_scalar(
        "select schedule_run from conversations \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(conv)
    .fetch_optional(&mut **tx)
    .await?
    .flatten();
    match run {
        Some(run) => close_run(tx, run, true).await,
        None => Ok(false),
    }
}

/// Ends `run` unless a turn of its own (not a member replying in its thread) is still going or a helper of it still works (ORY-229); with
/// `wakes`, also not while a helper that ended still has its wake to deliver, so a helper that
/// finishes mid-turn reaches the run. Nor while an agent thread it asked is open (ORY-232), so the
/// reply still wakes it. True when it ended.
// ponytail: a turn eve never settles holds the run until its two-hour deadline, which bounds its authority anyway.
pub async fn close_run(tx: &mut Tx, run: Uuid, wakes: bool) -> Result<bool, StoreError> {
    let n = sqlx::query(
        "update schedule_runs r set finished_at = now() \
         where r.tenant_id = current_setting('mandate.tenant', true) and r.id = $1 \
         and r.finished_at is null \
         and not exists (select 1 from conversation_turns t \
           where t.tenant_id = r.tenant_id and t.conversation = r.conversation \
           and t.principal_kind = 'agent' and t.settled_at is null) \
         and not exists (select 1 from helpers h join pending_items p \
           on p.tenant_id = h.tenant_id and p.id = h.id \
           where h.tenant_id = r.tenant_id and h.parent_run = r.id \
           and ((p.state in ('waiting', 'working') and p.expires_at > now()) \
             or ($2 and p.state in ('done', 'failed', 'expired') and p.resumed_at is null))) \
         and not exists (select 1 from agent_threads a \
           where a.tenant_id = r.tenant_id and a.asker_run = r.id \
           and a.state = 'open' and a.expires_at > now() \
           and not exists (select 1 from agent_messages m \
             where m.tenant_id = a.tenant_id and m.thread = a.id and m.side = 'target' \
             and m.delivered_at is not null))",
    )
    .bind(run)
    .bind(wakes)
    .execute(&mut **tx)
    .await?
    .rows_affected();
    Ok(n == 1)
}

/// When a schedule's or a trigger's `run` stops being able to act, whatever else happens.
pub async fn run_deadline(tx: &mut Tx, run: Uuid) -> Result<Option<OffsetDateTime>, StoreError> {
    let started: Option<OffsetDateTime> = sqlx::query_scalar(
        "select started_at from schedule_runs \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(started.map(|s| s + RUN_TTL))
}

/// A schedule's or a trigger's `run`, as `live_run` decides it; None when no such run exists.
async fn source_run(
    tx: &mut Tx,
    agent: &AgentId,
    run: Uuid,
    now: OffsetDateTime,
) -> Result<Option<Result<LiveRun, RunRefusal>>, StoreError> {
    let row = sqlx::query(
        "select r.trigger, r.conversation, r.outcome, r.finished_at is null as open, r.started_at, \
           r.schedule, s.agent as s_agent, s.created_by as s_creator, s.run_mode as s_mode, \
           s.state as s_state, \
           (s.state = 'removed' and s.run_at is not null and s.removed_at = r.started_at) as completed, \
           t.agent as t_agent, t.created_by as t_creator, t.run_mode as t_mode, t.state as t_state, \
           (c.status = 'active' and a.app is not null) as t_reachable \
         from schedule_runs r \
         left join schedules s on s.tenant_id = r.tenant_id and s.id = r.schedule \
         left join tool_triggers t on t.tenant_id = r.tenant_id and t.id = r.trigger \
         left join tool_connections c on c.tenant_id = t.tenant_id and c.id = t.connection \
         left join tool_apps a on a.tenant_id = t.tenant_id and a.app = t.app \
         where r.tenant_id = current_setting('mandate.tenant', true) and r.id = $1",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?;
    let none = RunRefusal {
        reason: "agent_principal",
        creator: None,
    };
    let Some(row) = row else {
        return Ok(None);
    };
    let scheduled = row.try_get::<Option<Uuid>, _>("schedule")?.is_some();
    let (owner_agent, creator, mode) = if scheduled {
        (
            row.try_get::<Option<String>, _>("s_agent")?,
            row.try_get::<Option<String>, _>("s_creator")?,
            row.try_get::<Option<String>, _>("s_mode")?,
        )
    } else {
        (
            row.try_get::<Option<String>, _>("t_agent")?,
            row.try_get::<Option<String>, _>("t_creator")?,
            row.try_get::<Option<String>, _>("t_mode")?,
        )
    };
    // A trigger removed since: its run belongs to no one now.
    let (Some(owner_agent), Some(creator)) = (owner_agent, creator) else {
        return Ok(Some(Err(none)));
    };
    let creator = MemberId::parse(&creator)?;
    let refuse = |reason| {
        Ok(Some(Err(RunRefusal {
            reason,
            // Another agent's run is not this call's to account to anyone.
            creator: (owner_agent == agent.as_str()).then(|| creator.clone()),
        })))
    };
    let started_at: OffsetDateTime = row.try_get("started_at")?;
    let outcome: String = row.try_get("outcome")?;
    let open: bool = row.try_get("open")?;
    if owner_agent != agent.as_str() || outcome != "started" || !open || now - started_at >= RUN_TTL
    {
        return refuse("agent_principal");
    }
    if scheduled {
        let state: Option<String> = row.try_get("s_state")?;
        let completed: Option<bool> = row.try_get("completed")?;
        if state.as_deref() != Some("active") && completed != Some(true) {
            return refuse("schedule_inactive");
        }
        if settings::switch(tx, settings::Name::ToolsSchedules, &settings::At::default()).await?
            == Switch::Off
        {
            return refuse("agent_principal");
        }
    } else {
        let state: Option<String> = row.try_get("t_state")?;
        let reachable: Option<bool> = row.try_get("t_reachable")?;
        if state.as_deref() != Some("active") || reachable != Some(true) {
            return refuse("schedule_inactive");
        }
    }
    if !store::may_use_agent(tx, &creator, agent).await? {
        return refuse("agent_principal");
    }
    Ok(Some(Ok(LiveRun {
        run,
        schedule: row.try_get("schedule")?,
        creator,
        conversation: row.try_get("conversation")?,
        run_mode: mode
            .as_deref()
            .and_then(self::mode)
            .unwrap_or(RunMode::ReadOnly),
    })))
}

/// A helper's owner agent, creator, mode, conversation, item state, whether open, start, and
/// its parent's run.
type HelperRow = (
    String,
    String,
    String,
    Option<Uuid>,
    String,
    bool,
    OffsetDateTime,
    Option<Uuid>,
);

/// Helper `run` of `agent`, if it may still act now: its task open and not finished, under two
/// hours old, helpers not turned off, and its accountable member still may use the agent. `None`
/// when no helper has this id.
async fn live_helper(
    tx: &mut Tx,
    agent: &AgentId,
    run: Uuid,
    now: OffsetDateTime,
) -> Result<Option<Result<LiveRun, RunRefusal>>, StoreError> {
    let row: Option<HelperRow> = sqlx::query_as(
        "select p.agent, p.requested_by, h.run_mode, h.conversation, p.state, \
               h.finished_at is null, h.started_at, h.parent_run \
             from helpers h join pending_items p on p.tenant_id = h.tenant_id and p.id = h.id \
             where h.tenant_id = current_setting('mandate.tenant', true) and h.id = $1",
    )
    .bind(run)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((owner_agent, creator, mode, conversation, state, open, started_at, parent)) = row
    else {
        return Ok(None);
    };
    let creator = MemberId::parse(&creator)?;
    let refuse = |reason| {
        Ok(Some(Err(RunRefusal {
            reason,
            creator: (owner_agent == agent.as_str()).then(|| creator.clone()),
        })))
    };
    let working = matches!(state.as_str(), "waiting" | "working");
    if owner_agent != agent.as_str() || !working || !open || now - started_at >= RUN_TTL {
        return refuse("agent_principal");
    }
    if settings::helpers_max(tx).await? == 0 || !store::may_use_agent(tx, &creator, agent).await? {
        return refuse("agent_principal");
    }
    let mut run_mode = self::mode(&mode).unwrap_or(RunMode::ReadOnly);
    // A run's helper lives only while that run may act (it stays open while it has helpers), and
    // never wider than it is now: pausing the schedule or cutting the trigger's connection stops
    // its helpers too.
    if let Some(parent) = parent {
        match source_run(tx, agent, parent, now).await? {
            Some(Ok(p)) if p.creator == creator => run_mode = run_mode.min(p.run_mode),
            Some(Err(r)) => return refuse(r.reason),
            _ => return refuse("agent_principal"),
        }
    }
    Ok(Some(Ok(LiveRun {
        run,
        schedule: None,
        creator,
        conversation,
        run_mode,
    })))
}

/// The mode a run's call is decided under: the strictest of the schedule's own and the
/// `schedules.run_mode` ceiling for its agent and org, read now (tools.md 4.5).
pub async fn effective_mode(
    tx: &mut Tx,
    agent: &AgentId,
    own: RunMode,
) -> Result<RunMode, StoreError> {
    Ok(own.min(settings::run_mode_ceiling(tx, agent).await?))
}

/// The thread key eve gives a Slack session started without `threadTs` and with idempotency
/// key `run:<run>` (docs/channels.md 6.2, spike 5).
pub fn run_thread_key(channel: &str, run: Uuid) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(format!("run:{run}").as_bytes());
    let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    format!("slack:{channel}:key-{}", &hex[..32])
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    #[test]
    fn crons_normalize_for_croner_and_eventbridge() {
        let rows = [
            (
                "0 9 * * 1-5",
                "0 9 * * 1,2,3,4,5",
                "cron(0 9 ? * MON,TUE,WED,THU,FRI *)",
            ),
            (
                "30 */6 * * *",
                "30 0,6,12,18 * * *",
                "cron(30 0,6,12,18 * * ? *)",
            ),
            ("0 8 1,15 * *", "0 8 1,15 * *", "cron(0 8 1,15 * ? *)"),
            (
                "0 7 * jan,Dec sun",
                "0 7 * 1,12 0",
                "cron(0 7 ? 1,12 SUN *)",
            ),
            ("15 10 * * 7", "15 10 * * 0", "cron(15 10 ? * SUN *)"),
            ("0 0 * * 0-6", "0 0 * * *", "cron(0 0 * * ? *)"),
            ("0 12 */1 * mon", "0 12 * * 1", "cron(0 12 ? * MON *)"),
        ];
        for (raw, cron, eb) in rows {
            let n = normalize(raw).unwrap();
            assert_eq!(
                (n.cron.as_str(), n.eventbridge.as_str()),
                (cron, eb),
                "{raw}"
            );
            // The normal form is a fixed point.
            assert_eq!(normalize(&n.cron).unwrap(), n);
        }
    }

    #[test]
    fn anything_but_plain_fields_is_refused() {
        for bad in [
            "",
            "* * * *",
            "0 0 * * * *",
            "0 9 L * *",
            "0 9 * * 5L",
            "0 9 * * 1#2",
            "0 9 15W * *",
            "0 9 ? * MON",
            "@hourly",
            "60 * * * *",
            "0 24 * * *",
            "0 9 0 * *",
            "0 9 * 13 *",
            "5/15 * * * *",
            "0 9-8 * * *",
            "0 9 * * FUNDAY",
            "0 9 * MON *",
            "0 */0 * * *",
        ] {
            assert_eq!(normalize(bad), Err(WhenError::Cron), "{bad:?}");
        }
        assert_eq!(normalize("0 9 1 * MON"), Err(WhenError::BothDays));
    }

    #[test]
    fn runs_must_be_an_hour_apart_and_one_time_within_a_year() {
        let now = datetime!(2026-11-28 10:00 UTC);
        let at = |v: Value| When::parse(&v, now);
        let cron = |c: &str| json!({ "cron": c, "timezone": "Asia/Kolkata" });
        assert!(at(cron("0 * * * *")).is_ok());
        assert_eq!(at(cron("*/30 * * * *")), Err(WhenError::TooFrequent));
        assert_eq!(at(cron("0,59 * * * *")), Err(WhenError::TooFrequent));
        assert_eq!(at(cron("0 9 31 2 *")), Err(WhenError::Never));
        assert_eq!(
            at(json!({ "cron": "0 9 * * *", "timezone": "Mars/Base" })),
            Err(WhenError::Timezone)
        );
        assert_eq!(
            at(json!({ "cron": "0 9 * * *", "timezone": "../../etc/passwd" })),
            Err(WhenError::Timezone)
        );
        assert!(at(json!({ "at": "2026-12-01T09:00:00Z" })).is_ok());
        assert_eq!(
            at(json!({ "at": "2026-11-28T09:00:00Z" })),
            Err(WhenError::Past)
        );
        assert_eq!(
            at(json!({ "at": "2028-01-01T09:00:00Z" })),
            Err(WhenError::TooFar)
        );
        // Both, neither, or something extra.
        for bad in [
            json!({ "cron": "0 9 * * *", "timezone": "UTC", "at": "2026-12-01T09:00:00Z" }),
            json!({ "cron": "0 9 * * *" }),
            json!({ "at": "2026-12-01T09:00:00Z", "timezone": "UTC" }),
            json!({}),
            json!("0 9 * * *"),
        ] {
            assert!(at(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn occurrences_follow_the_zone_across_dst() {
        // New York leaves DST on 2026-11-01: 09:00 local is 13:00 UTC before, 14:00 after.
        let w = When::Cron {
            cron: "0 9 * * *".into(),
            timezone: "America/New_York".into(),
        };
        let before = w.next_after(datetime!(2026-10-31 00:00 UTC)).unwrap();
        assert_eq!(before, datetime!(2026-10-31 13:00 UTC));
        let after = w.next_after(datetime!(2026-11-01 00:00 UTC)).unwrap();
        assert_eq!(after, datetime!(2026-11-01 14:00 UTC));
        assert!(w.produces(datetime!(2026-11-01 14:00:30 UTC)));
        assert!(w.produces(datetime!(2026-11-01 13:59:10 UTC)));
        assert!(!w.produces(datetime!(2026-11-01 13:00 UTC)));
        assert!(!w.produces(datetime!(2026-11-01 14:05 UTC)));
        // The hourly check holds across the change, where a naive one would see 23 or 25 hours.
        let hourly = When::Cron {
            cron: "30 * * * *".into(),
            timezone: "America/New_York".into(),
        };
        assert!(hourly.check(datetime!(2026-10-31 20:00 UTC)).is_ok());
    }

    #[test]
    fn one_time_runs_are_eventbridge_at_expressions_in_utc() {
        let w = When::At(datetime!(2026-12-01 09:30:05 +05:30));
        assert_eq!(
            w.eventbridge().unwrap(),
            ("at(2026-12-01T04:00:05)".into(), "UTC".into())
        );
        assert!(w.produces(datetime!(2026-12-01 04:00:50 UTC)));
        assert!(!w.produces(datetime!(2026-12-01 04:02 UTC)));
        assert_eq!(w.next_after(datetime!(2026-12-02 00:00 UTC)), None);
    }

    #[test]
    fn a_runs_thread_key_is_eves_key_form() {
        let run = Uuid::from_u128(7);
        let k = run_thread_key("C123", run);
        assert!(k.starts_with("slack:C123:key-"), "{k}");
        assert_eq!(k.len(), "slack:C123:key-".len() + 32);
        assert_ne!(k, run_thread_key("C123", Uuid::from_u128(8)));
    }
}
