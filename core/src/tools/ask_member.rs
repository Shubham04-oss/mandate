//! `ask_member`, `members.find` and `member_request.answer` (docs/tools.md 5.2). Asking is async:
//! the tool answers `Pending` at once, and the asked member's consent is the gate. Questions and
//! answers pass the injection screen and the output guard before they are stored.
use super::browser::{reject_nul, tool_id};
use super::{GrantRule, Standing, Tool, ToolError};
use crate::assertion::Assertion;
use crate::events::{AnswerVia, Audience};
use crate::guard::{self, Guard, Screen};
use crate::ids::{MemberId, ToolId};
use crate::pending::requests::{
    self, Answer, Ask, MAX_ANSWER_CHARS, MAX_HOP, MAX_QUESTION_CHARS, PER_HOUR, Refusal, TTL,
};
use crate::pending::{self, Kind};
use crate::policy::Effect;
use crate::settings::{self, Switch};
use crate::store::{self, Store};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use tracing::Instrument;
use tracing::field::Empty;
use uuid::Uuid;

const MAX_QUERY_CHARS: usize = 64;
const MAX_FOUND: i64 = 10;

/// What the three tools share: the store, and the screen and guard every stored text passes.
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
struct FindArgs {
    query: String,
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

fn find_args(args: &Value) -> Result<FindArgs, ToolError> {
    let a: FindArgs = parse(args)?;
    let n = a.query.trim().chars().count();
    if n == 0 || n > MAX_QUERY_CHARS {
        return Err(ToolError::InvalidArgs(
            "query must be 1 to 64 characters".into(),
        ));
    }
    Ok(a)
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

/// `%`, `_` and `\` match themselves in a name search.
fn like_pattern(q: &str) -> String {
    let mut s = String::from("%");
    for c in q.trim().chars() {
        if matches!(c, '%' | '_' | '\\') {
            s.push('\\');
        }
        s.push(c);
    }
    s.push('%');
    s
}

pub fn tools(asks: Arc<Asks>) -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(Find {
            id: tool_id("members.find"),
            asks: asks.clone(),
        }),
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

pub struct Find {
    id: ToolId,
    asks: Arc<Asks>,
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
impl Tool for Find {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Find a colleague's member id by name, to ask them something with ask_member. Returns \
         names and ids only."
    }
    fn effect(&self, _: &Value) -> Effect {
        Effect::Read
    }
    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": { "query": { "type": "string", "minLength": 1, "maxLength": MAX_QUERY_CHARS } },
            "required": ["query"],
            "additionalProperties": false
        })
    }
    fn grant(&self) -> GrantRule {
        GrantRule::Builtin(settings::Name::ToolsAskMember, Standing::Never)
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        find_args(args).map(drop)
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        let a = find_args(&args)?;
        let mut tx = self.asks.store.begin(&who.tenant).await.map_err(db)?;
        // Names only, from this tenant (RLS); never an email.
        let rows: Vec<(String, String)> = sqlx::query_as(
            "select id, name from members where tenant_id = current_setting('mandate.tenant', true) \
             and name ilike $1 order by name, id limit $2",
        )
        .bind(like_pattern(&a.query))
        .bind(MAX_FOUND)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        let members: Vec<Value> = rows
            .into_iter()
            .map(|(id, name)| json!({ "id": id, "name": name }))
            .collect();
        Ok(json!({ "members": members }))
    }
}

#[async_trait]
impl Tool for AskMember {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        "Ask a colleague something (find their id with members.find). They answer later, on their \
         own terms: this returns pending at once, so tell the person you are waiting and stop. \
         Never put someone else's private information in a question."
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
                    ToolError::Refused(r @ ("hop_limit" | "not_accepting" | "screened_out")) => r,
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

impl AskMember {
    /// Every refusal of docs/tools.md 5.2 before the screen, in the call's tenant.
    async fn check(
        &self,
        who: &Assertion,
        from: &MemberId,
        to: &MemberId,
        question: &str,
    ) -> Result<Checked, ToolError> {
        let mut tx = self.asks.store.begin(&who.tenant).await.map_err(db)?;
        // Another tenant's member, a removed one, or a made-up id: absent (RLS scopes the lookup).
        if !store::is_member(&mut tx, to).await.map_err(db)? {
            return Err(ToolError::Refused("not_found"));
        }
        if !store::may_use_agent(&mut tx, from, &who.agent)
            .await
            .map_err(db)?
        {
            return Err(ToolError::Refused("guest"));
        }
        let at = settings::At {
            member: Some(to),
            ..settings::At::default()
        };
        if settings::switch(&mut tx, settings::Name::AskMemberAccept, &at)
            .await
            .map_err(db)?
            == Switch::Off
        {
            return Err(ToolError::Refused("not_accepting"));
        }
        let (hop, parent) = match who.conversation {
            Some(c) => match requests::origin_of(&mut tx, c).await.map_err(db)? {
                Some((parent, hop)) => (hop + 1, Some(parent)),
                None => (0, None),
            },
            None => (0, None),
        };
        if hop > MAX_HOP {
            return Err(ToolError::Refused("hop_limit"));
        }
        let hash = requests::question_hash(question);
        let now = OffsetDateTime::now_utc();
        if let Some((id, state)) = requests::repeat_of(&mut tx, &who.agent, from, to, &hash, now)
            .await
            .map_err(db)?
        {
            return Ok(Checked::Repeat { id, state });
        }
        if requests::asked_last_hour(&mut tx, from).await.map_err(db)? >= PER_HOUR {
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
        let (hop, parent) = match self.check(who, from, &to, &question).await? {
            Checked::Ask { hop, parent } => (hop, parent),
            // Refused with the existing id: the agent can follow that one with pending.get.
            Checked::Repeat { id, state } => {
                span.record("outcome", "repeat");
                return Ok(json!({
                    "refused": "repeat",
                    "pending": id.to_string(),
                    "kind": Kind::MemberRequest.as_str(),
                    "state": state.as_str(),
                }));
            }
        };
        // Fail closed: nothing is stored unless the screen and the output guard both pass.
        guard::screen_stored(
            self.asks.screen.as_ref(),
            self.asks.guard.as_ref(),
            &question,
        )
        .await
        .map_err(ToolError::Refused)?;
        let id = Uuid::new_v4();
        let expires_at = OffsetDateTime::now_utc() + TTL;
        let mut tx = self.asks.store.begin(&who.tenant).await.map_err(db)?;
        // ponytail: two concurrent identical asks can both pass the repeat and hourly checks.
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
        "Answer the request this conversation was opened for, with text the person approves \
         exactly before it is sent. audience \"thread\" shows it in the thread it was asked in; \
         the default shows it to the asker only."
    }
    fn effect(&self, _: &Value) -> Effect {
        // External: it always asks, so the asked member approves the exact text.
        Effect::External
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
        GrantRule::Builtin(settings::Name::ToolsAskMember, Standing::Never)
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
        let answer = Answer {
            by,
            text: &a.text,
            audience: a.audience.unwrap_or(Audience::Asker),
            via: AnswerVia::Operator,
        };
        let mut tx = self.asks.store.begin(&who.tenant).await.map_err(db)?;
        match requests::answer(&mut tx, a.request, &answer)
            .await
            .map_err(db)?
        {
            Ok(()) => {}
            Err(Refusal::NotFound) => return Err(ToolError::Refused("not_found")),
            Err(Refusal::Settled(_)) => return Err(ToolError::Refused("settled")),
        }
        tx.commit().await.map_err(db)?;
        Ok(json!({ "answered": true }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_search_matches_wildcards_literally() {
        assert_eq!(like_pattern(" ana "), "%ana%");
        assert_eq!(like_pattern("100%_a\\b"), "%100\\%\\_a\\\\b%");
    }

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
        assert!(find_args(&json!({ "query": "" })).is_err());
        assert!(find_args(&json!({ "query": "a".repeat(65) })).is_err());
    }
}
