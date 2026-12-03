//! `today.prepare` (ORY-242): the agent links the chat it is in to one of the speaker's meetings,
//! with a short note ("Prepped a one-pager", "Will take notes"), shown under that meeting on the
//! speaker's own Home. It writes only to the speaker's Home, like `memory.save` to their memory.
use super::browser::{reject_nul, tool_id};
use super::{GrantRule, Standing, Tool, ToolError};
use crate::assertion::Assertion;
use crate::events::{self, Event};
use crate::guard::{self, Guard};
use crate::ids::ToolId;
use crate::policy::Effect;
use crate::settings;
use crate::store::Store;
use crate::today::event_id;
use crate::tools::memory::{self, Audience};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::{Date, Duration, OffsetDateTime, Time};
use uuid::Uuid;

/// A note is at most this many characters.
pub const MAX_NOTE: usize = 140;
/// Live links per person; past this a new one is refused.
pub const MAX_LIVE: i64 = 200;
/// A meeting may be prepared at most this far ahead.
const AHEAD: Duration = Duration::days(60);

fn db(e: impl std::fmt::Display) -> ToolError {
    ToolError::Backend(format!("database: {e}"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Args {
    event: String,
    date: String,
    note: String,
}

/// The note as stored: one line, trimmed, 1 to 140 characters, with no control, bidi or
/// zero-width characters.
pub fn note(s: &str) -> Option<String> {
    let t = s.trim();
    let n = t.chars().count();
    let bad = |c: char| {
        c.is_control()
            || matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
    };
    ((1..=MAX_NOTE).contains(&n) && !t.chars().any(bad)).then(|| t.to_owned())
}

/// The meeting's day as `YYYY-MM-DD`, from yesterday (UTC) to `AHEAD` from now; its link lasts
/// until two days after that day starts (UTC), which covers the day in every zone.
fn expiry(date: &str, now: OffsetDateTime) -> Option<OffsetDateTime> {
    let fmt = time::macros::format_description!("[year]-[month]-[day]");
    let d = Date::parse(date, &fmt).ok()?;
    let start = d.with_time(Time::MIDNIGHT).assume_utc();
    let yesterday = now.date().previous_day()?;
    (d >= yesterday && start <= now + AHEAD).then(|| start + Duration::days(2))
}

pub struct Prepare {
    id: ToolId,
    store: Store,
    guard: Arc<dyn Guard>,
}

impl Prepare {
    pub fn new(store: Store, guard: Arc<dyn Guard>) -> Prepare {
        Prepare {
            id: tool_id("today.prepare"),
            store,
            guard,
        }
    }
}

#[async_trait]
impl Tool for Prepare {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &str {
        "Show what this chat prepares for one of the person's meetings on their Home timeline, \
         under that meeting: a short note such as \"Prepped a one-pager\" or \"Will take notes\". \
         `event` is the calendar event's id and `date` its day (YYYY-MM-DD), from the calendar's \
         own list read. Calling it again for the same meeting replaces your note. Only in the \
         person's own chat, not in a shared channel."
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::Write
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "event": { "type": "string", "minLength": 1, "maxLength": 256 },
                "date": { "type": "string", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
                "note": { "type": "string", "minLength": 1, "maxLength": MAX_NOTE }
            },
            "required": ["event", "date", "note"],
            "additionalProperties": false
        })
    }
    fn grant(&self) -> GrantRule {
        // Writes only the speaker's own Home, as memory.save writes only their memory.
        GrantRule::Builtin(settings::Name::ToolsMemory, Standing::Always)
    }
    fn idempotent(&self) -> bool {
        true
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        reject_nul(args)?;
        let a: Args = serde_json::from_value(args.clone())
            .map_err(|_| ToolError::InvalidArgs("arguments do not match the schema".into()))?;
        if event_id(&a.event).is_none() {
            return Err(ToolError::InvalidArgs(
                "event is not a calendar event id".into(),
            ));
        }
        if note(&a.note).is_none() {
            return Err(ToolError::InvalidArgs(
                "note must be one line of 1 to 140 characters".into(),
            ));
        }
        Ok(())
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        self.validate(&args)?;
        let a: Args = serde_json::from_value(args)
            .map_err(|_| ToolError::InvalidArgs("arguments do not match the schema".into()))?;
        let now = OffsetDateTime::now_utc();
        let Some(expires) = expiry(&a.date, now) else {
            return Err(ToolError::InvalidArgs(
                "date must be the meeting's day, from yesterday (UTC) to 60 days ahead".into(),
            ));
        };
        let (Some(me), Some(conversation)) = (who.speaker(), who.conversation) else {
            return Err(ToolError::Refused("agent_principal"));
        };
        let raw = note(&a.note).unwrap_or_default();
        // Shown on the web like a title; a block or a guard error links nothing (fail closed).
        let note = match guard::screen(&*self.guard, &raw).await {
            Ok(None) => raw,
            // A mask can lengthen the note; past the limit it is refused, not cut.
            Ok(Some(masked)) => note(&masked).ok_or(ToolError::Refused("note_too_long"))?,
            Err(_) => return Err(ToolError::Refused("guard_blocked")),
        };
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        // The person's own Home only: never from a shared channel, whose readers are others.
        if !matches!(memory::audience(&mut tx, who).await.map_err(db)?, Some(Audience::Member(m)) if &m == me)
        {
            return Err(ToolError::Refused("shared_space"));
        }
        // One link at a time per person, so the cap holds under parallel calls.
        sqlx::query("select pg_advisory_xact_lock(hashtextextended($1, 242))")
            .bind(format!("today_preps:{}:{}", who.tenant, me))
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        sqlx::query(
            "delete from today_preps where tenant_id = current_setting('mandate.tenant', true) \
             and member = $1 and expires_at <= $2",
        )
        .bind(me.as_str())
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let live: i64 = sqlx::query_scalar(
            "select count(*) from today_preps where tenant_id = current_setting('mandate.tenant', true) \
             and member = $1",
        )
        .bind(me.as_str())
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        let id: Uuid = sqlx::query_scalar(
            "insert into today_preps (tenant_id, id, member, event, agent, conversation, note, expires_at) \
             select current_setting('mandate.tenant', true), $1, $2, $3, $4, $5, $6, $7 \
             where $8 or exists (select 1 from today_preps where tenant_id = current_setting('mandate.tenant', true) \
               and member = $2 and event = $3 and agent = $4) \
             on conflict (tenant_id, member, event, agent) do update \
             set conversation = excluded.conversation, note = excluded.note, \
                 created_at = now(), expires_at = excluded.expires_at \
             returning id",
        )
        .bind(Uuid::new_v4())
        .bind(me.as_str())
        .bind(&a.event)
        .bind(who.agent.as_str())
        .bind(conversation)
        .bind(&note)
        .bind(expires)
        .bind(live < MAX_LIVE)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or(ToolError::Refused("too_many"))?;
        events::publish(
            &mut tx,
            Event::TodayPrepLinked {
                prep: id,
                agent: who.agent.clone(),
                member: me.clone(),
                conversation,
            },
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(json!({ "status": "linked", "prep": id.to_string() }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::macros::datetime;

    #[test]
    fn a_note_is_one_clean_line() {
        assert_eq!(
            note("  Prepped a one-pager "),
            Some("Prepped a one-pager".into())
        );
        for bad in [
            "",
            "   ",
            "a\nb",
            "a\u{202E}b",
            "a\u{200B}b",
            &"x".repeat(141),
        ] {
            assert_eq!(note(bad), None, "{bad:?}");
        }
        assert!(note(&"é".repeat(140)).is_some());
    }

    #[test]
    fn a_link_lasts_until_two_days_after_its_day() {
        let now = datetime!(2026-12-03 20:00 UTC);
        assert_eq!(
            expiry("2026-12-04", now),
            Some(datetime!(2026-12-06 00:00 UTC))
        );
        assert!(expiry("2026-12-02", now).is_some());
        assert_eq!(expiry("2026-12-01", now), None);
        assert_eq!(expiry("2027-03-01", now), None);
        assert_eq!(expiry("2026-13-01", now), None);
        assert_eq!(expiry("tomorrow", now), None);
    }
}
