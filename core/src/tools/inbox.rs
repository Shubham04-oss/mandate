//! `inbox.add` (ORY-243): the person's own agent files a message to them from their own Slack,
//! Gmail, Linear or GitHub into their Home inbox, with a short triage note; filing the same
//! message again updates it while it is open. A Read (owner's decision, 2026-12-03): it changes
//! nothing in any app, only the person's own inbox, so routines and trigger runs file unattended.
use super::browser::{reject_nul, tool_id};
use super::{GrantRule, Standing, Tool, ToolError};
use crate::assertion::{Assertion, Principal};
use crate::composio::{self, App};
use crate::events::{self, Event};
use crate::guard::{self, Guard, Screen};
use crate::home_inbox::{
    self, InboxApp, KEPT_FOR, MAX_BODY, MAX_ITEMS, MAX_NOTE, MAX_SENDER, MAX_SUBJECT, app_url,
    item_ref,
};
use crate::ids::{MemberId, ToolId};
use crate::policy::Effect;
use crate::schedules;
use crate::settings;
use crate::store::{Store, StoreError, Tx};
use crate::tools::memory::{self, Audience};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

fn db(e: impl std::fmt::Display) -> ToolError {
    ToolError::Backend(format!("database: {e}"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Args {
    app: String,
    #[serde(rename = "ref")]
    item: String,
    text: String,
    from: Option<String>,
    subject: Option<String>,
    note: Option<String>,
    url: Option<String>,
    received_at: Option<String>,
}

/// The arguments, validated and normalized; nothing screened yet.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Item {
    app: InboxApp,
    item: String,
    body: String,
    sender: Option<String>,
    subject: Option<String>,
    note: Option<String>,
    url: Option<String>,
    received_at: Option<OffsetDateTime>,
}

fn invalid(why: &str) -> ToolError {
    ToolError::InvalidArgs(why.into())
}

fn parse(args: &Value) -> Result<Item, ToolError> {
    reject_nul(args)?;
    let a: Args = serde_json::from_value(args.clone())
        .map_err(|_| invalid("arguments do not match the schema"))?;
    let app = InboxApp::parse(&a.app)
        .ok_or_else(|| invalid("app is not slack, gmail, linear or github"))?;
    let item = item_ref(&a.item)
        .ok_or_else(|| invalid("ref must be the app's id: 1 to 256 visible characters"))?
        .to_owned();
    let field = |v: Option<String>, max: usize, multiline: bool, what: &str| {
        v.map(|s| home_inbox::text(&s, max, multiline).ok_or_else(|| invalid(what)))
            .transpose()
    };
    let body = home_inbox::text(&a.text, MAX_BODY, true)
        .ok_or_else(|| invalid("text must be 1 to 2000 characters"))?;
    let received_at = a
        .received_at
        .map(|t| {
            OffsetDateTime::parse(&t, &Rfc3339).map_err(|_| invalid("received_at must be RFC 3339"))
        })
        .transpose()?;
    Ok(Item {
        app,
        item,
        body,
        sender: field(
            a.from,
            MAX_SENDER,
            false,
            "from must be one line of 1 to 80 characters",
        )?,
        subject: field(
            a.subject,
            MAX_SUBJECT,
            false,
            "subject must be one line of 1 to 200 characters",
        )?,
        note: field(
            a.note,
            MAX_NOTE,
            false,
            "note must be one line of 1 to 280 characters",
        )?,
        url: a
            .url
            .map(|u| {
                app_url(app, &u).ok_or_else(|| invalid("url must be an https link into the app"))
            })
            .transpose()?,
        received_at,
    })
}

pub struct InboxAdd {
    id: ToolId,
    store: Store,
    screen: Arc<dyn Screen>,
    guard: Arc<dyn Guard>,
}

impl InboxAdd {
    pub fn new(store: Store, screen: Arc<dyn Screen>, guard: Arc<dyn Guard>) -> InboxAdd {
        InboxAdd {
            id: tool_id("inbox.add"),
            store,
            screen,
            guard,
        }
    }

    /// Whose inbox this call files into, or why none: the speaker in their own chat, or a run's
    /// creator; either way only through their own personal agent and their own connection.
    async fn owner(
        &self,
        tx: &mut Tx,
        who: &Assertion,
        app: InboxApp,
        now: OffsetDateTime,
    ) -> Result<Result<MemberId, &'static str>, StoreError> {
        let member = match who.principal() {
            Some(Principal::Member(m)) => {
                // Never from a shared space: an item is the person's alone.
                if !matches!(memory::audience(tx, who).await?, Some(Audience::Member(a)) if a == m)
                {
                    return Ok(Err("shared_space"));
                }
                m
            }
            Some(Principal::Agent { run }) => {
                // An agent thread's answering side only reads and replies (ORY-232).
                if crate::pending::threads::load(tx, run, false)
                    .await?
                    .is_some()
                {
                    return Ok(Err("agent_thread"));
                }
                match schedules::live_run(tx, &who.agent, run, now).await? {
                    Ok(live) => live.creator,
                    Err(r) => return Ok(Err(r.reason)),
                }
            }
            None => return Ok(Err("agent_principal")),
        };
        if composio::access::personal_owner(tx, &who.agent)
            .await?
            .as_ref()
            != Some(&member)
        {
            return Ok(Err("not_personal_agent"));
        }
        let slug = App::parse(app.as_str())?;
        match composio::access::account_for(tx, &who.agent, &slug).await? {
            Some((_, Some(owner))) if owner == member => Ok(Ok(member)),
            _ => Ok(Err("not_connected")),
        }
    }

    /// Every text through the injection screen (once, together) and the output guard (each, so
    /// a mask keeps its field); a block or an error files nothing.
    async fn screened(&self, mut it: Item) -> Result<Item, &'static str> {
        let all: Vec<&str> = [&it.sender, &it.subject, &it.note]
            .into_iter()
            .flatten()
            .map(String::as_str)
            .chain([it.body.as_str()])
            .collect();
        guard::screen_input(&*self.screen, &all.join("\n"))
            .await
            .map_err(|_| "screened_out")?;
        let g = &*self.guard;
        // A mask can lengthen a field: its masked copy is clipped to the field's limit and checked
        // again, so what is stored always fits.
        let one = |t: String, max: usize, multiline: bool| async move {
            match guard::screen(g, &t).await {
                Ok(None) => Ok(t),
                Ok(Some(masked)) => {
                    let clipped: String = masked.chars().take(max).collect();
                    home_inbox::text(&clipped, max, multiline).ok_or("guard_blocked")
                }
                Err(_) => Err("guard_blocked"),
            }
        };
        it.body = one(it.body, MAX_BODY, true).await?;
        for (f, max) in [
            (&mut it.sender, MAX_SENDER),
            (&mut it.subject, MAX_SUBJECT),
            (&mut it.note, MAX_NOTE),
        ] {
            if let Some(t) = f.take() {
                *f = Some(one(t, max, false).await?);
            }
        }
        Ok(it)
    }
}

#[async_trait]
impl Tool for InboxAdd {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &str {
        "File a message to the person from their own Slack, Gmail, Linear or GitHub into their Home \
         inbox, with a short triage note (what it is, what you did or suggest). `ref` is the app's \
         own id for the message, thread or notification; filing the same ref again updates its \
         text and note while it is open. `text` is the message itself, at most 2000 characters; \
         `url` an https link into the app. Only through the person's own agent and connection."
    }
    fn effect(&self, _: &Value) -> Effect {
        // Changes no app, only the person's own inbox in Mandate (owner's decision, 2026-12-03).
        Effect::Read
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "app": { "type": "string", "enum": ["slack", "gmail", "linear", "github"] },
                "ref": { "type": "string", "minLength": 1, "maxLength": 256 },
                "text": { "type": "string", "minLength": 1, "maxLength": MAX_BODY },
                "from": { "type": "string", "maxLength": MAX_SENDER },
                "subject": { "type": "string", "maxLength": MAX_SUBJECT },
                "note": { "type": "string", "maxLength": MAX_NOTE },
                "url": { "type": "string", "maxLength": 500 },
                "received_at": { "type": "string", "format": "date-time" }
            },
            "required": ["app", "ref", "text"],
            "additionalProperties": false
        })
    }
    fn grant(&self) -> GrantRule {
        // Like memory.recall: on with the memory setting, a Read the gate runs where granted.
        GrantRule::Builtin(settings::Name::ToolsMemory, Standing::Never)
    }
    fn idempotent(&self) -> bool {
        true
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        parse(args).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let it = parse(&args)?;
        let now = OffsetDateTime::now_utc();
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let member = match self.owner(&mut tx, who, it.app, now).await.map_err(db)? {
            Ok(m) => m,
            Err(r) => return Err(ToolError::Refused(r)),
        };
        // Screened outside the transaction: no row lock waits on the guardrail.
        tx.commit().await.map_err(db)?;
        let it = self.screened(it).await.map_err(ToolError::Refused)?;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        // One filing per person at a time, so parallel runs can't pass the cap together.
        sqlx::query("select pg_advisory_xact_lock(hashtextextended($1, 243))")
            .bind(format!("{}:{}", who.tenant, member))
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        // An item past its days is gone, swept or not: filing it again starts a new one.
        sqlx::query(
            "delete from home_inbox_items where tenant_id = current_setting('mandate.tenant', true) \
             and member = $1 and app = $2 and ref = $3 and expires_at <= $4",
        )
        .bind(member.as_str())
        .bind(it.app.as_str())
        .bind(&it.item)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let existing: Option<(Uuid, String)> = sqlx::query_as(
            "select id, state from home_inbox_items where tenant_id = current_setting('mandate.tenant', true) \
             and member = $1 and app = $2 and ref = $3 for update",
        )
        .bind(member.as_str())
        .bind(it.app.as_str())
        .bind(&it.item)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        if let Some((id, state)) = &existing
            && state != "open"
        {
            // The person settled it: filing it again changes nothing.
            return Ok(json!({ "status": "settled", "item": id.to_string() }));
        }
        if existing.is_none() {
            let held: i64 = sqlx::query_scalar(
                "select count(*) from home_inbox_items where tenant_id = current_setting('mandate.tenant', true) \
                 and member = $1 and state = 'open' and expires_at > $2",
            )
            .bind(member.as_str())
            .bind(now)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
            if held >= MAX_ITEMS {
                return Err(ToolError::Refused("inbox_full"));
            }
        }
        let received = it.received_at.map_or(now, |t| t.min(now));
        let (id, added): (Uuid, bool) = sqlx::query_as(
            "insert into home_inbox_items (tenant_id, id, member, app, ref, agent, sender, subject, \
               body, note, url, received_at, expires_at) \
             values (current_setting('mandate.tenant', true), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) \
             on conflict (tenant_id, member, app, ref) do update set agent = excluded.agent, \
               sender = excluded.sender, subject = excluded.subject, body = excluded.body, \
               note = coalesce(excluded.note, home_inbox_items.note), \
               url = coalesce(excluded.url, home_inbox_items.url), \
               received_at = excluded.received_at, updated_at = now() \
             returning id, (xmax = 0)",
        )
        .bind(Uuid::new_v4())
        .bind(member.as_str())
        .bind(it.app.as_str())
        .bind(&it.item)
        .bind(who.agent.as_str())
        .bind(&it.sender)
        .bind(&it.subject)
        .bind(&it.body)
        .bind(&it.note)
        .bind(&it.url)
        .bind(received)
        .bind(now + KEPT_FOR)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        let event = if added {
            Event::InboxItemAdded {
                item: id,
                app: it.app,
                agent: who.agent.clone(),
                member: member.clone(),
            }
        } else {
            Event::InboxItemUpdated {
                item: id,
                app: it.app,
                agent: who.agent.clone(),
                member: member.clone(),
            }
        };
        events::publish(&mut tx, event).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        let status = if added { "added" } else { "updated" };
        Ok(json!({ "status": status, "item": id.to_string() }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_are_validated_and_normalized() {
        let it = parse(&json!({
            "app": "gmail", "ref": "18c9", "text": "  Can you send the bands?\nThanks ",
            "from": " Ana ", "note": "Drafted a reply",
            "url": "https://mail.google.com/mail/u/0/#inbox/18c9",
            "received_at": "2026-12-03T09:00:00Z"
        }))
        .unwrap();
        assert_eq!(it.app, InboxApp::Gmail);
        assert_eq!(it.body, "Can you send the bands?\nThanks");
        assert_eq!(it.sender.as_deref(), Some("Ana"));
        assert!(it.received_at.is_some());
        let bad = [
            json!({ "app": "notion", "ref": "1", "text": "x" }),
            json!({ "app": "gmail", "ref": "a b", "text": "x" }),
            json!({ "app": "gmail", "ref": "1", "text": "" }),
            json!({ "app": "gmail", "ref": "1", "text": "x".repeat(2001) }),
            json!({ "app": "gmail", "ref": "1", "text": "x", "from": "a\nb" }),
            json!({ "app": "gmail", "ref": "1", "text": "x", "url": "https://evil.example/" }),
            json!({ "app": "gmail", "ref": "1", "text": "x", "received_at": "yesterday" }),
            json!({ "app": "gmail", "ref": "1", "text": "x", "extra": 1 }),
        ];
        for b in bad {
            assert!(parse(&b).is_err(), "{b}");
        }
    }
}
