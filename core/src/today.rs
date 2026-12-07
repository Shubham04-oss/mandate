//! Home's "Today" (ORY-242): the person's meetings today, read live from their own calendar
//! through the gate as their own agent, and what an agent prepares for each. Nothing of the
//! calendar is stored; titles pass the output guard, and a guarded day is kept in memory for
//! five minutes.
use crate::assertion::{Assertion, TTL_SECS};
use crate::composio::{self, Action, App, Column, Composio};
use crate::gate::{self, Outcome};
use crate::guard::{self, Guard};
use crate::ids::{AgentId, MemberId, TenantId};
use crate::mcp::AppState;
use crate::store::{StoreError, Tx};
use crate::tools::ToolError;
use futures::future::join_all;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

/// Composio's Google Calendar toolkit, and the list read Today runs.
pub const CALENDAR: &str = "googlecalendar";
pub const LIST_SLUG: &str = "GOOGLECALENDAR_EVENTS_LIST";
/// How long a guarded day is reused before the calendar is read again.
const CACHE_FOR: Duration = Duration::from_secs(300);
/// How long a `needs_access` answer is reused, so a Home left open doesn't audit a refusal on
/// every load; a new tick shows within this.
const REFUSED_FOR: Duration = Duration::from_secs(60);
/// The cache is cleared whole past this many people, so it cannot grow without bound.
const CACHE_MAX: usize = 10_000;
/// The most events a day shows; the list read asks for no more.
pub const MAX_EVENTS: usize = 50;
/// A title is cut to this many characters before the guard reads it.
const MAX_TITLE: usize = 200;
/// An event id longer than this, or with other characters, is skipped.
const MAX_EVENT_ID: usize = 256;

/// Whether Today can show a calendar, and why not.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Calendar {
    /// Read: `events` is the day.
    Connected,
    /// No calendar connection for the person's own agent; the web hides the strip.
    NotConnected,
    /// Connected, but the list read would ask (not ticked or granted standing) or is refused.
    NeedsAccess,
    /// Composio or the app failed; try again later.
    Unavailable,
}

/// One meeting as Today shows it: the calendar's id, a guarded title, and its times.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Event {
    pub id: String,
    /// `None` when the output guard withheld it.
    pub title: Option<String>,
    pub withheld: bool,
    #[serde(with = "time::serde::rfc3339")]
    pub start: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    pub end: OffsetDateTime,
    pub all_day: bool,
}

/// The day being shown: its bounds in the person's zone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Day {
    pub date: jiff::civil::Date,
    pub zone: String,
    pub start: OffsetDateTime,
    pub end: OffsetDateTime,
}

/// The local day containing `now` in `zone` (an IANA name); `None` for an unknown zone.
pub fn day(zone: &str, now: OffsetDateTime) -> Option<Day> {
    let tz = jiff::tz::TimeZone::get(zone).ok()?;
    let ts = jiff::Timestamp::from_second(now.unix_timestamp()).ok()?;
    let date = ts.to_zoned_datetime(tz.clone()).date();
    let start = date.to_zoned_datetime(tz.clone()).ok()?;
    let end = date.tomorrow().ok()?.to_zoned_datetime(tz).ok()?;
    let at = |z: jiff::ZonedDateTime| {
        OffsetDateTime::from_unix_timestamp(z.timestamp().as_second()).ok()
    };
    Some(Day {
        date,
        zone: zone.to_owned(),
        start: at(start)?,
        end: at(end)?,
    })
}

/// A calendar event id as the core keeps it: 1 to 256 of `A-Z a-z 0-9 _ - @ .`.
pub fn event_id(s: &str) -> Option<&str> {
    let ok = !s.is_empty()
        && s.len() <= MAX_EVENT_ID
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '@' | '.'));
    ok.then_some(s)
}

/// One end of an event: `dateTime` (RFC 3339), or `date` for an all-day event in the day's zone.
fn edge(v: &Value, tz: &jiff::tz::TimeZone) -> Option<(OffsetDateTime, bool)> {
    if let Some(t) = v.get("dateTime").and_then(Value::as_str) {
        return Some((OffsetDateTime::parse(t, &Rfc3339).ok()?, false));
    }
    let d: jiff::civil::Date = v.get("date")?.as_str()?.parse().ok()?;
    let z = d.to_zoned_datetime(tz.clone()).ok()?;
    Some((
        OffsetDateTime::from_unix_timestamp(z.timestamp().as_second()).ok()?,
        true,
    ))
}

/// The events list in Composio's result: `items` at the top, or under `response_data`; `None`
/// for a result of another shape, which is not an empty day.
fn items(data: &Value) -> Option<&[Value]> {
    [
        &data["items"],
        &data["response_data"]["items"],
        &data["events"],
    ]
    .into_iter()
    .find_map(|v| v.as_array())
    .map(Vec::as_slice)
}

/// Today's events from the list read's result, by start, at most `MAX_EVENTS`. Cancelled events,
/// ones outside the day and ones with a malformed id or time are skipped; titles are cut, not
/// yet guarded. Attendees, descriptions and links are never read. `None` when the result holds
/// no events list at all.
pub fn parse(data: &Value, day: &Day) -> Option<Vec<Event>> {
    let tz = jiff::tz::TimeZone::get(&day.zone).ok()?;
    let mut out: Vec<Event> = items(data)?
        .iter()
        .filter(|e| e["status"].as_str() != Some("cancelled"))
        .filter_map(|e| {
            let id = event_id(e["id"].as_str()?)?.to_owned();
            let (start, all_day) = edge(&e["start"], &tz)?;
            let (end, _) = edge(&e["end"], &tz)?;
            if end <= day.start || start >= day.end || end < start {
                return None;
            }
            let title = e["summary"]
                .as_str()
                .map(|t| t.chars().take(MAX_TITLE).collect::<String>())
                .filter(|t| !t.trim().is_empty());
            Some(Event {
                id,
                title,
                withheld: false,
                start,
                end,
                all_day,
            })
        })
        .collect();
    out.sort_by(|a, b| (a.start, &a.id).cmp(&(b.start, &b.id)));
    out.dedup_by(|a, b| a.id == b.id);
    out.truncate(MAX_EVENTS);
    Some(out)
}

/// Every title through the output guard: a pass keeps it, a mask keeps only the masked copy, and
/// a block or a guard error withholds it (fail closed).
pub async fn guarded(guard: &dyn Guard, events: Vec<Event>) -> Vec<Event> {
    let checks = events.iter().map(|e| async move {
        match &e.title {
            None => Ok(None),
            Some(t) => guard::screen(guard, t).await,
        }
    });
    let verdicts = join_all(checks).await;
    events
        .into_iter()
        .zip(verdicts)
        .map(|(e, v)| match v {
            Ok(None) => e,
            Ok(Some(masked)) => Event {
                title: Some(masked),
                ..e
            },
            Err(_) => Event {
                title: None,
                withheld: true,
                ..e
            },
        })
        .collect()
}

/// The person's own enabled personal agent, the only one Today reads as.
pub async fn personal_agent(tx: &mut Tx, member: &MemberId) -> Result<Option<AgentId>, StoreError> {
    let id: Option<String> = sqlx::query_scalar(
        "select id from agents where tenant_id = current_setting('mandate.tenant', true) \
         and kind = 'personal' and owner_member = $1 and not disabled",
    )
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    id.map(|a| AgentId::parse(&a))
        .transpose()
        .map_err(Into::into)
}

/// What an agent prepares for one meeting, as Today shows it under the event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Prep {
    pub agent: AgentId,
    pub agent_name: String,
    pub note: String,
    pub conversation: Uuid,
}

/// The person's live prep links for these events, by event id.
pub async fn preps(
    tx: &mut Tx,
    member: &MemberId,
    events: &[String],
    now: OffsetDateTime,
) -> Result<HashMap<String, Vec<Prep>>, StoreError> {
    let rows: Vec<(String, String, Option<String>, String, Uuid)> = sqlx::query_as(
        "select p.event, p.agent, a.name, p.note, p.conversation from today_preps p \
         join agents a on a.tenant_id = p.tenant_id and a.id = p.agent \
         where p.tenant_id = current_setting('mandate.tenant', true) and p.member = $1 \
         and p.event = any($2) and p.expires_at > $3 order by p.created_at, p.id",
    )
    .bind(member.as_str())
    .bind(events)
    .bind(now)
    .fetch_all(&mut **tx)
    .await?;
    let mut out: HashMap<String, Vec<Prep>> = HashMap::new();
    for (event, agent, name, note, conversation) in rows {
        let Ok(agent) = AgentId::parse(&agent) else {
            continue;
        };
        out.entry(event).or_default().push(Prep {
            agent_name: crate::api::agents::display_name(name),
            agent,
            note,
            conversation,
        });
    }
    Ok(out)
}

/// A day read: how it went, and its guarded events.
#[derive(Debug, Clone)]
pub struct Read {
    pub calendar: Calendar,
    pub events: Vec<Event>,
}

impl Read {
    fn empty(calendar: Calendar) -> Read {
        Read {
            calendar,
            events: vec![],
        }
    }
}

/// One entry per person: a different day (or zone offset) replaces it, so nobody grows the cache.
type Key = (TenantId, MemberId);

/// Reads the calendar as people open Home: the gate, the guard, and the short cache.
pub struct Today {
    /// The core's store, policy and catalog (its Composio integration), as the gate uses them.
    pub core: Arc<AppState>,
    pub guard: Arc<dyn Guard>,
    cache: Mutex<HashMap<Key, Cached>>,
}

struct Cached {
    at: Instant,
    start: OffsetDateTime,
    end: OffsetDateTime,
    read: Read,
}

impl Today {
    pub fn new(core: Arc<AppState>, guard: Arc<dyn Guard>) -> Today {
        Today {
            core,
            guard,
            cache: Mutex::new(HashMap::new()),
        }
    }

    /// The person's day, from the cache while it is fresh: a `connected` day for five minutes,
    /// `needs_access` for one; anything else is read again at once.
    pub async fn read(&self, tenant: &TenantId, member: &MemberId, day: &Day) -> Read {
        let key = (tenant.clone(), member.clone());
        if let Ok(c) = self.cache.lock()
            && let Some(hit) = c.get(&key)
            // The day's bounds, not the zone's spelling: `UTC` and `Etc/UTC` share one entry.
            && (hit.start, hit.end) == (day.start, day.end)
            && hit.at.elapsed() < fresh_for(hit.read.calendar)
        {
            return hit.read.clone();
        }
        let r = self.fresh(tenant, member, day).await;
        if !fresh_for(r.calendar).is_zero()
            && let Ok(mut c) = self.cache.lock()
        {
            if c.len() >= CACHE_MAX {
                c.clear();
            }
            let entry = Cached {
                at: Instant::now(),
                start: day.start,
                end: day.end,
                read: r.clone(),
            };
            c.insert(key, entry);
        }
        r
    }

    #[tracing::instrument(name = "today.read", skip_all, fields(outcome))]
    async fn fresh(&self, tenant: &TenantId, member: &MemberId, day: &Day) -> Read {
        let r = self.attempt(tenant, member, day).await;
        let r = r.unwrap_or_else(|error| {
            tracing::warn!(%error, "today calendar read failed");
            Read::empty(Calendar::Unavailable)
        });
        tracing::Span::current().record("outcome", tracing::field::debug(r.calendar));
        r
    }

    async fn attempt(
        &self,
        tenant: &TenantId,
        member: &MemberId,
        day: &Day,
    ) -> Result<Read, StoreError> {
        let store = &self.core.store;
        let Some(composio) = self.core.catalog.composio() else {
            return Ok(Read::empty(Calendar::NotConnected));
        };
        let app = App::parse(CALENDAR)?;
        let mut tx = store.begin(tenant).await?;
        let Some(agent) = personal_agent(&mut tx, member).await? else {
            return Ok(Read::empty(Calendar::NotConnected));
        };
        // Only the person's own connection: an org calendar is not theirs to show (ORY-242).
        let own = composio::access::account_for(&mut tx, &agent, &app).await?;
        tx.commit().await?;
        if !matches!(own, Some((_, Some(ref m))) if m == member) {
            return Ok(Read::empty(Calendar::NotConnected));
        }
        let Some(action) = list_action(composio, &app).await else {
            return Ok(Read::empty(Calendar::Unavailable));
        };
        // Never a call Composio does not tag read, whatever the gate would allow.
        if action.column != Column::Read {
            return Ok(Read::empty(Calendar::NeedsAccess));
        }
        let who = Assertion {
            tenant: tenant.clone(),
            principal: None,
            member: Some(member.clone()),
            agent,
            run: None,
            space: None,
            conversation: None,
            thread: None,
            body: None,
            purpose: None,
            source: None,
            turn: None,
            expires_at: OffsetDateTime::now_utc().unix_timestamp() + TTL_SECS,
        };
        let args = json!({
            "calendarId": "primary",
            "timeMin": day.start.format(&Rfc3339).unwrap_or_default(),
            "timeMax": day.end.format(&Rfc3339).unwrap_or_default(),
            "singleEvents": true,
            "orderBy": "startTime",
            "maxResults": MAX_EVENTS,
            "timeZone": day.zone,
        });
        let rule = crate::tools::GrantRule::Composio {
            app: app.clone(),
            read: true,
        };
        let now = OffsetDateTime::now_utc();
        let (outcome, called) = gate::authorize_unasked(
            store,
            &self.core.policy,
            &who,
            &action.id,
            &rule,
            action.column.effect(),
            &args,
            now,
        )
        .await;
        if outcome != Outcome::Run {
            return Ok(Read::empty(Calendar::NeedsAccess));
        }
        // The account is looked up again for the call; it must still be this person's own.
        let out = composio::tools::execute(composio, &who, &action, args, Some(member)).await;
        if let Some(called) = called {
            let result = match &out {
                Ok(Ok(_)) => Ok(Value::Null),
                Ok(Err(_)) => Err(ToolError::Refused("app_refused")),
                Err(ToolError::Refused(r)) => Err(ToolError::Refused(r)),
                Err(_) => Err(ToolError::Backend(String::new())),
            };
            called.ended(store, &result).await;
        }
        let data = match out {
            Ok(Ok(data)) => data,
            Ok(Err(_)) | Err(ToolError::Refused(_)) => {
                return Ok(Read::empty(Calendar::NeedsAccess));
            }
            Err(_) => return Ok(Read::empty(Calendar::Unavailable)),
        };
        let Some(events) = parse(&data, day) else {
            tracing::warn!("today calendar result has no events list");
            return Ok(Read::empty(Calendar::Unavailable));
        };
        let events = guarded(&*self.guard, events).await;
        Ok(Read {
            calendar: Calendar::Connected,
            events,
        })
    }
}

/// How long a read with this outcome is reused.
fn fresh_for(c: Calendar) -> Duration {
    match c {
        Calendar::Connected => CACHE_FOR,
        Calendar::NeedsAccess => REFUSED_FOR,
        Calendar::NotConnected | Calendar::Unavailable => Duration::ZERO,
    }
}

/// The calendar's list read from the app's catalogue.
async fn list_action(composio: &Composio, app: &App) -> Option<Action> {
    let id = composio::tool_id(app, LIST_SLUG)?;
    composio.actions(app).await.ok()?.get(id.as_str()).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::guard::{GuardError, Verdict};
    use async_trait::async_trait;
    use time::macros::datetime;

    fn kolkata() -> Day {
        day("Asia/Kolkata", datetime!(2026-12-03 20:00 UTC)).unwrap()
    }

    #[test]
    fn the_day_is_the_persons_local_day() {
        let d = kolkata();
        // 20:00 UTC is already the 4th in Kolkata (UTC+5:30).
        assert_eq!(d.date.to_string(), "2026-12-04");
        assert_eq!(d.start, datetime!(2026-12-03 18:30 UTC));
        assert_eq!(d.end, datetime!(2026-12-04 18:30 UTC));
        assert!(day("Not/AZone", datetime!(2026-12-03 20:00 UTC)).is_none());
    }

    #[test]
    fn an_event_id_is_validated() {
        assert!(event_id("abc123_20261204T040000Z").is_some());
        assert!(event_id("x@google.com").is_some());
        for bad in ["", "a b", "a/b", "a\nb", &"a".repeat(257)] {
            assert!(event_id(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn parse_keeps_todays_events_in_order_and_reads_nothing_else() {
        let data = json!({ "items": [
            { "id": "late", "summary": "Acme review", "start": { "dateTime": "2026-12-04T14:00:00+05:30" },
              "end": { "dateTime": "2026-12-04T15:00:00+05:30" },
              "attendees": [{ "email": "priya@example.com" }], "description": "secret plans" },
            { "id": "early", "summary": "Growth standup", "start": { "dateTime": "2026-12-04T09:30:00+05:30" },
              "end": { "dateTime": "2026-12-04T09:45:00+05:30" } },
            { "id": "allday", "summary": "Offsite", "start": { "date": "2026-12-04" }, "end": { "date": "2026-12-05" } },
            { "id": "gone", "status": "cancelled", "summary": "x", "start": { "dateTime": "2026-12-04T10:00:00+05:30" },
              "end": { "dateTime": "2026-12-04T11:00:00+05:30" } },
            { "id": "yesterday", "summary": "x", "start": { "dateTime": "2026-12-03T10:00:00+05:30" },
              "end": { "dateTime": "2026-12-03T11:00:00+05:30" } },
            { "id": "bad id!", "summary": "x", "start": { "dateTime": "2026-12-04T10:00:00+05:30" },
              "end": { "dateTime": "2026-12-04T11:00:00+05:30" } },
            { "id": "notime", "summary": "x" },
            { "id": "untitled", "start": { "dateTime": "2026-12-04T16:00:00+05:30" },
              "end": { "dateTime": "2026-12-04T16:30:00+05:30" } }
        ]});
        let out = parse(&data, &kolkata()).unwrap();
        let ids: Vec<&str> = out.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, ["allday", "early", "late", "untitled"]);
        assert!(out[0].all_day);
        assert_eq!(out[1].title.as_deref(), Some("Growth standup"));
        assert_eq!(out[3].title, None);
        let shown = serde_json::to_string(&out).unwrap();
        assert!(
            !shown.contains("priya") && !shown.contains("secret"),
            "{shown}"
        );
    }

    #[test]
    fn parse_finds_items_under_response_data_and_caps_the_day() {
        let many: Vec<Value> = (0..80)
            .map(|i| {
                json!({ "id": format!("e{i:03}"), "summary": "m",
                "start": { "dateTime": "2026-12-04T10:00:00+05:30" },
                "end": { "dateTime": "2026-12-04T11:00:00+05:30" } })
            })
            .collect();
        let out = parse(&json!({ "response_data": { "items": many } }), &kolkata()).unwrap();
        assert_eq!(out.len(), MAX_EVENTS);
        assert_eq!(parse(&json!({ "items": [] }), &kolkata()), Some(vec![]));
        // Another shape is not an empty day.
        assert_eq!(parse(&json!({ "nothing": 1 }), &kolkata()), None);
    }

    #[test]
    fn a_long_title_is_cut_before_the_guard_reads_it() {
        let data = json!({ "items": [{ "id": "a", "summary": "é".repeat(500),
            "start": { "dateTime": "2026-12-04T10:00:00+05:30" },
            "end": { "dateTime": "2026-12-04T11:00:00+05:30" } }]});
        let out = parse(&data, &kolkata()).unwrap();
        assert_eq!(out[0].title.as_ref().unwrap().chars().count(), MAX_TITLE);
    }

    struct ByWord;
    #[async_trait]
    impl Guard for ByWord {
        async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
            if text.contains("block") {
                Ok(Verdict::Block)
            } else if text.contains("fail") {
                Err(GuardError("down".into()))
            } else if text.contains("Priya") {
                Ok(Verdict::Mask(text.replace("Priya", "{NAME}")))
            } else {
                Ok(Verdict::Pass)
            }
        }
    }

    #[tokio::test]
    async fn titles_pass_the_guard_masked_or_withheld() {
        let e = |id: &str, t: Option<&str>| Event {
            id: id.into(),
            title: t.map(Into::into),
            withheld: false,
            start: datetime!(2026-12-04 04:00 UTC),
            end: datetime!(2026-12-04 05:00 UTC),
            all_day: false,
        };
        let out = guarded(
            &ByWord,
            vec![
                e("a", Some("Standup")),
                e("b", Some("1:1 with Priya")),
                e("c", Some("block me")),
                e("d", Some("fail me")),
                e("e", None),
            ],
        )
        .await;
        let titles: Vec<_> = out
            .iter()
            .map(|e| (e.title.as_deref(), e.withheld))
            .collect();
        assert_eq!(
            titles,
            [
                (Some("Standup"), false),
                (Some("1:1 with {NAME}"), false),
                (None, true),
                (None, true),
                (None, false),
            ]
        );
    }
}
