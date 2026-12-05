//! `ask_member` and `member_request.answer` (docs/tools.md 5.2). Asking is async: the tool answers
//! `Pending` at once, and the asked member's consent is the gate. Questions and answers pass the
//! injection screen and the output guard before they are stored. An operator's answer goes to the
//! asker at once only if its draft used nothing private to the asked member; otherwise it is held
//! for them (ORY-212).
use super::browser::{reject_nul, tool_id};
use super::{GrantRule, Standing, Tool, ToolError};
use crate::assertion::Assertion;
use crate::events::Audience;
use crate::guard::{self, Guard, Screen};
use crate::ids::{MemberId, ToolId};
use crate::pending::requests::{
    self, Ask, Drafted, MAX_ANSWER_CHARS, MAX_HOP, MAX_QUESTION_CHARS, PER_HOUR, Refusal, TTL,
};
use crate::pending::{self, Kind, sources};
use crate::policy::Effect;
use crate::settings::{self, Switch};
use crate::store::{self, Store, Tx};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use tracing::Instrument;
use tracing::field::Empty;
use uuid::Uuid;

/// What the two tools share: the store, and the screen and guard every stored text passes.
pub struct Asks {
    pub store: Store,
    pub screen: Arc<dyn Screen>,
    pub guard: Arc<dyn Guard>,
}

fn db(e: impl std::fmt::Display) -> ToolError {
    ToolError::Backend(format!("database: {e}"))
}

fn parse<T: serde::de::DeserializeOwned>(args: &Value) -> Result<T, ToolError> {
    reject_nul(args)?;
    serde_json::from_value(args.clone())
        .map_err(|_| ToolError::InvalidArgs("arguments do not match the schema".into()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AskArgs {
    member: String,
    question: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AnswerArgs {
    request: Uuid,
    text: String,
    #[serde(default)]
    audience: Option<Audience>,
}

fn ask_args(args: &Value) -> Result<(MemberId, String), ToolError> {
    let a: AskArgs = parse(args)?;
    let member = MemberId::parse(&a.member)
        .map_err(|_| ToolError::InvalidArgs("member is not a member id".into()))?;
    let n = a.question.trim().chars().count();
    if n == 0 || a.question.chars().count() > MAX_QUESTION_CHARS {
        return Err(ToolError::InvalidArgs(
            "question must be 1 to 2000 characters".into(),
        ));
    }
    Ok((member, a.question))
}

fn answer_args(args: &Value) -> Result<AnswerArgs, ToolError> {
    let a: AnswerArgs = parse(args)?;
    if a.text.trim().is_empty() || a.text.chars().count() > MAX_ANSWER_CHARS {
        return Err(ToolError::InvalidArgs(
            "text must be 1 to 4000 characters".into(),
        ));
    }
    Ok(a)
}

pub fn tools(asks: Arc<Asks>) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(AskMember {
            id: tool_id("ask_member"),
            asks: asks.clone(),
        }),
        Arc::new(AnswerTool {
            id: tool_id("member_request.answer"),
            asks,
        }),
    ]
}

pub struct AskMember {
    id: ToolId,
    asks: Arc<Asks>,
}

pub struct AnswerTool {
    id: ToolId,
    asks: Arc<Asks>,
}

#[async_trait]
impl Tool for AskMember {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Ask a colleague something (find their id with directory.resolve). They answer later, on \
         their own terms: this returns pending at once, so tell the person you are waiting and \
         stop. Never put someone else's private information in a question."
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::Write
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "member": { "type": "string", "minLength": 1, "maxLength": 64 },
                "question": { "type": "string", "minLength": 1, "maxLength": MAX_QUESTION_CHARS }
            },
            "required": ["member", "question"],
            "additionalProperties": false
        })
    }
    fn grant(&self) -> GrantRule {
        GrantRule::Builtin(settings::Name::ToolsAskMember, Standing::Always)
    }
    fn recipients(&self, args: &Value) -> Vec<MemberId> {
        ask_args(args).map(|(m, _)| vec![m]).unwrap_or_default()
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        ask_args(args).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let span = tracing::info_span!("member_request.create", outcome = Empty);
        let out = self.ask(who, &args, &span).instrument(span.clone()).await;
        if let Err(e) = &out {
            span.record(
                "outcome",
                match e {
                    ToolError::Refused(
                        r @ ("hop_limit" | "not_accepting" | "screened_out" | "private_context"),
                    ) => r,
                    _ => "refused",
                },
            );
        }
        out
    }
}

/// What the checks before a new request found.
enum Checked {
    Ask { hop: i16, parent: Option<Uuid> },
    Repeat { id: Uuid, state: pending::State },
}

/// Refused with the existing id: the agent can follow that one with pending.get.
fn repeated(id: Uuid, state: pending::State, span: &tracing::Span) -> Value {
    span.record("outcome", "repeat");
    json!({
        "refused": "repeat",
        "pending": id.to_string(),
        "kind": Kind::MemberRequest.as_str(),
        "state": state.as_str(),
    })
}

impl AskMember {
    /// Every refusal of docs/tools.md 5.2 before the screen, in the call's tenant and `tx`.
    async fn check(
        &self,
        tx: &mut Tx,
        who: &Assertion,
        from: &MemberId,
        to: &MemberId,
        question: &str,
    ) -> Result<Checked, ToolError> {
        // Another tenant's member, a removed one, or a made-up id: absent (RLS scopes the lookup).
        if !store::is_member(tx, to).await.map_err(db)? {
            return Err(ToolError::Refused("not_found"));
        }
        if !store::may_use_agent(tx, from, &who.agent)
            .await
            .map_err(db)?
        {
            return Err(ToolError::Refused("guest"));
        }
        let at = settings::At {
            member: Some(to),
            ..settings::At::default()
        };
        if settings::switch(tx, settings::Name::AskMemberAccept, &at)
            .await
            .map_err(db)?
            == Switch::Off
        {
            return Err(ToolError::Refused("not_accepting"));
        }
        let (hop, parent) = match who.conversation {
            Some(c) => match requests::origin_of(tx, c).await.map_err(db)? {
                Some((parent, hop)) => (hop + 1, Some(parent)),
                None => (0, None),
            },
            None => (0, None),
        };
        if hop > MAX_HOP {
            return Err(ToolError::Refused("hop_limit"));
        }
        // From a drafting conversation that used anything private, the question could carry it.
        if let Some(c) = who.conversation
            && !sources::may_ask_on(tx, c).await.map_err(db)?
        {
            return Err(ToolError::Refused("private_context"));
        }
        // One ask per member at a time, so two at once cannot both pass the repeat and hourly
        // checks.
        sqlx::query("select pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("member-request:{}", from.as_str()))
            .execute(&mut **tx)
            .await
            .map_err(db)?;
        let hash = requests::question_hash(question);
        let now = OffsetDateTime::now_utc();
        if let Some((id, state)) = requests::repeat_of(tx, &who.agent, from, to, &hash, now)
            .await
            .map_err(db)?
        {
            return Ok(Checked::Repeat { id, state });
        }
        if requests::asked_last_hour(tx, from).await.map_err(db)? >= PER_HOUR {
            return Err(ToolError::Refused("limit"));
        }
        Ok(Checked::Ask { hop, parent })
    }

    async fn ask(
        &self,
        who: &Assertion,
        args: &Value,
        span: &tracing::Span,
    ) -> Result<Value, ToolError> {
        let (to, question) = ask_args(args)?;
        // A scheduled run has no one to answer to: refused this phase (docs/tools.md 5.1).
        let from = who.speaker().ok_or(ToolError::Refused("agent_principal"))?;
        if *from == to {
            return Err(ToolError::InvalidArgs("you cannot ask yourself".into()));
        }
        let mut tx = self.asks.store.begin(&who.tenant).await.map_err(db)?;
        if let Checked::Repeat { id, state } =
            self.check(&mut tx, who, from, &to, &question).await?
        {
            return Ok(repeated(id, state, span));
        }
        drop(tx);
        // Fail closed: nothing is stored unless the screen and the output guard both pass.
        guard::screen_stored(
            self.asks.screen.as_ref(),
            self.asks.guard.as_ref(),
            &question,
        )
        .await
        .map_err(ToolError::Refused)?;
        // Checked again in the insert's transaction, so the screen's wait lets no repeat or extra
        // ask through.
        let mut tx = self.asks.store.begin(&who.tenant).await.map_err(db)?;
        let (hop, parent) = match self.check(&mut tx, who, from, &to, &question).await? {
            Checked::Ask { hop, parent } => (hop, parent),
            Checked::Repeat { id, state } => return Ok(repeated(id, state, span)),
        };
        let id = Uuid::new_v4();
        let expires_at = OffsetDateTime::now_utc() + TTL;
        let ask = Ask {
            id,
            agent: &who.agent,
            from,
            to: &to,
            conversation: who.conversation,
            space: who.space.as_ref(),
            question: &question,
            hop,
            parent,
            expires_at,
        };
        requests::create_request(&mut tx, &ask).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        span.record("outcome", "pending");
        Ok(pending::result(id, Kind::MemberRequest, expires_at))
    }
}

#[async_trait]
impl Tool for AnswerTool {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Answer the request this conversation was opened for. If nothing you used here was \
         private to the person (their accounts, memory, browser or pending items), it goes to the \
         asker at once; otherwise it is held for the person to send, edit or decline, and you \
         cannot draft again. audience \"thread\" shows it in the thread it was asked in; the \
         default shows it to the asker only."
    }
    fn effect(&self, _: &Value) -> Effect {
        // Write, run unattended: the call itself decides, from the conversation's recorded
        // sources, whether the answer goes or is held for the asked member (ORY-212).
        Effect::Write
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "request": { "type": "string", "format": "uuid" },
                "text": { "type": "string", "minLength": 1, "maxLength": MAX_ANSWER_CHARS },
                "audience": { "type": "string", "enum": ["asker", "thread"] }
            },
            "required": ["request", "text"],
            "additionalProperties": false
        })
    }
    fn grant(&self) -> GrantRule {
        GrantRule::Builtin(settings::Name::ToolsAskMember, Standing::Always)
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        answer_args(args).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let a = answer_args(&args)?;
        let by = who.speaker().ok_or(ToolError::Refused("agent_principal"))?;
        let mut tx = self.asks.store.begin(&who.tenant).await.map_err(db)?;
        let r = requests::load(&mut tx, a.request, false)
            .await
            .map_err(db)?;
        drop(tx);
        // Only the asked member, only in the conversation the core opened for this request.
        let ours = r.is_some_and(|r| {
            r.target == by.as_str()
                && r.delegated_conversation.is_some()
                && r.delegated_conversation == who.conversation
        });
        if !ours {
            return Err(ToolError::Refused("not_found"));
        }
        guard::screen_stored(self.asks.screen.as_ref(), self.asks.guard.as_ref(), &a.text)
            .await
            .map_err(ToolError::Refused)?;
        let audience = a.audience.unwrap_or(Audience::Asker);
        let mut tx = self.asks.store.begin(&who.tenant).await.map_err(db)?;
        let drafted = match requests::draft(&mut tx, a.request, by, &a.text, audience)
            .await
            .map_err(db)?
        {
            Ok(d) => d,
            Err(Refusal::NotFound) => return Err(ToolError::Refused("not_found")),
            Err(Refusal::Settled(_)) => return Err(ToolError::Refused("settled")),
            Err(Refusal::Held | Refusal::NoDraft) => return Err(ToolError::Refused("held")),
        };
        tx.commit().await.map_err(db)?;
        Ok(match drafted {
            Drafted::Sent => json!({ "answered": true, "held": false }),
            // What it used is the asked member's to see, in Mandate; the agent learns only why.
            Drafted::Held => json!({
                "answered": false,
                "held": true,
                "reason": "This draft used something private to the person, so it waits for \
                           them to send, edit or decline it in Mandate.",
            }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_are_closed_and_capped() {
        assert!(ask_args(&json!({ "member": "ana", "question": "Ready?" })).is_ok());
        assert!(ask_args(&json!({ "member": "Ana!", "question": "Ready?" })).is_err());
        assert!(ask_args(&json!({ "member": "ana", "question": "  " })).is_err());
        let long = "x".repeat(MAX_QUESTION_CHARS + 1);
        assert!(ask_args(&json!({ "member": "ana", "question": long })).is_err());
        assert!(ask_args(&json!({ "member": "ana", "question": "q", "to": "x" })).is_err());
        assert!(ask_args(&json!({ "member": "ana", "question": "a\u{0}b" })).is_err());
        let r = Uuid::nil();
        assert!(answer_args(&json!({ "request": r, "text": "Yes", "audience": "thread" })).is_ok());
        assert!(answer_args(&json!({ "request": r, "text": "Yes", "audience": "all" })).is_err());
    }
}
