//! The MCP server: the only door from the agent to tools. Lists what the gate allows, gates every call.
use crate::api::ApiError;
use crate::assertion::{
    Assertion, Principal, Purpose, RENEW_GRACE, TTL_SECS, sign, verify, verify_with_grace,
};
use crate::gate::{Outcome, authorize_call, list_tools};
use crate::identity::{Workos, exchange};
use crate::ids::ToolId;
use crate::policy::{Decision, Effect, Policy};
use crate::store::{Store, StoreError};
use crate::tools::{Catalog, GrantRule, Tool, ToolError};
use axum::extract::connect_info::ConnectInfo;
use axum::extract::{Request, State};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use ed25519_dalek::{SigningKey, VerifyingKey};
use http::StatusCode;
use rmcp::model::{
    CacheScope, CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock,
    GetPromptRequestParams, GetPromptResponse, GetPromptResult, ListPromptsResult, ListToolsResult,
    MetaObject, PaginatedRequestParams, Prompt, PromptMessage, Role as PromptRole,
    ServerCapabilities, ServerConfig, Tool as McpTool, ToolAnnotations,
};
use rmcp::service::RequestContext;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use rmcp::{ErrorData, RoleServer, ServerHandler};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use time::OffsetDateTime;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::timeout::TimeoutLayer;
use tracing::Instrument;

const MAX_ARGS_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(60);
/// Where each listed tool carries the gate's decision for this caller; eve reads only this
/// (`agents/agent/lib/core.ts`).
pub const DECISION_META: &str = "mandate/decision";
const RENEW_BODY_BYTES: usize = 1024;
/// Where a pending tool result names its pending item (docs/tools.md 2.3).
pub const PENDING_META: &str = "mandate/pending";

pub struct AppState {
    pub store: Store,
    pub policy: Policy,
    pub catalog: Catalog,
    pub assertion_key: VerifyingKey,
    pub assertion_signing_key: SigningKey,
    /// `None` when WorkOS is not configured: the exchange route answers 503.
    pub workos: Option<Arc<Workos>>,
}

/// The verified assertion of this very request; never cached across requests.
fn caller(ctx: &RequestContext<RoleServer>) -> Result<Assertion, ErrorData> {
    ctx.extensions
        .get::<http::request::Parts>()
        .and_then(|p| p.extensions.get::<Assertion>())
        .cloned()
        .ok_or_else(|| ErrorData::internal_error("no verified assertion", None))
}

/// Standard hints from the tool's most conservative effect; the gate stays authoritative.
fn annotations(effect: Effect, idempotent: bool) -> ToolAnnotations {
    let mut a = ToolAnnotations::new();
    if idempotent {
        a = a.idempotent(true);
    }
    match effect {
        Effect::Read => a.read_only(true),
        Effect::Write => a.read_only(false).destructive(false).open_world(false),
        Effect::External => a.read_only(false).destructive(false).open_world(true),
        Effect::Delete => a.read_only(false).destructive(true),
    }
}

fn decision_meta(d: Decision) -> MetaObject {
    let v = if d == Decision::Ask { "ask" } else { "run" };
    let mut m = MetaObject::new();
    m.0.insert(DECISION_META.to_owned(), Value::String(v.to_owned()));
    m
}

#[derive(Clone)]
struct Mcp(Arc<AppState>);

impl ServerHandler for Mcp {
    fn get_info(&self) -> ServerConfig {
        let caps = ServerCapabilities::builder()
            .enable_tools()
            .enable_prompts()
            .build();
        ServerConfig::new(caps)
    }

    async fn list_prompts(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListPromptsResult, ErrorData> {
        let p = Prompt::new(
            AGENT_PROMPT,
            Some("How this Mandate agent works, and who it is, for this turn"),
            None,
        );
        Ok(ListPromptsResult::with_all_items(vec![p]))
    }

    async fn get_prompt(
        &self,
        req: GetPromptRequestParams,
        ctx: RequestContext<RoleServer>,
    ) -> Result<GetPromptResponse, ErrorData> {
        if req.name != AGENT_PROMPT {
            return Err(ErrorData::invalid_params("unknown prompt", None));
        }
        let who = caller(&ctx)?;
        let text = agent_prompt(&self.0, &who).await.map_err(|e| {
            tracing::warn!(error = %e, "agent prompt failed");
            ErrorData::internal_error("the prompt failed", None)
        })?;
        let text = text.ok_or_else(|| ErrorData::invalid_params("no agent for this turn", None))?;
        let msg = PromptMessage::new_text(PromptRole::User, text);
        Ok(GetPromptResult::new(vec![msg]).into())
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let who = caller(&ctx)?;
        let s = &self.0;
        // The core's own tools, then the Composio actions whose app and connection apply.
        let mut served: Vec<Arc<dyn Tool>> = s
            .catalog
            .ids()
            .iter()
            .filter_map(|id| s.catalog.get(id))
            .collect();
        if let Some(c) = s.catalog.composio() {
            served.extend(c.listing(&who).await);
        }
        // No args at listing time; Null gives each tool its most conservative effect.
        let catalog: Vec<(ToolId, Effect, GrantRule)> = served
            .iter()
            .map(|t| (t.id().clone(), t.effect(&Value::Null), t.grant()))
            .collect();
        let allowed = list_tools(
            &s.store,
            &s.policy,
            &who,
            &catalog,
            OffsetDateTime::now_utc(),
        )
        .await;
        let by_id: HashMap<&str, &Arc<dyn Tool>> =
            served.iter().map(|t| (t.id().as_str(), t)).collect();
        let tools = allowed
            .into_iter()
            .filter_map(|(id, d)| {
                let t = by_id.get(id.as_str())?;
                let Value::Object(schema) = t.input_schema() else {
                    return None;
                };
                Some(
                    McpTool::new(id.to_string(), t.description().to_owned(), schema)
                        .with_annotations(annotations(t.effect(&Value::Null), t.idempotent()))
                        .with_meta(decision_meta(d)),
                )
            })
            .collect();
        // Depends on the caller's grants, so no cache may keep or share it.
        Ok(ListToolsResult::with_all_items(tools)
            .with_cache_scope(CacheScope::Private)
            .with_ttl_ms(0))
    }

    async fn call_tool(
        &self,
        req: CallToolRequestParams,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let who = caller(&ctx)?;
        let s = &self.0;
        let args = Value::Object(req.arguments.unwrap_or_default());
        if serde_json::to_vec(&args).map_or(true, |b| b.len() > MAX_ARGS_BYTES) {
            return Err(ErrorData::invalid_params("arguments over 64 KiB", None));
        }
        let unknown = || ErrorData::invalid_params("unknown tool", None);
        let id = ToolId::parse(&req.name).map_err(|_| unknown())?;
        let tool = s.catalog.find(&who.tenant, &id).await.ok_or_else(unknown)?;
        tool.validate(&args)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        // The effect of these exact args: the same tool can be Read for one call and External for another.
        let effect = tool.effect(&args);
        // An action on a recipient the resolver only guessed confirms them first (ORY-110).
        if effect != Effect::Read
            && let Some(stop) = confirm_recipient(s, &who, &tool.recipients(&args)).await
        {
            tracing::info!(tool = %id, "recipient to confirm");
            return Ok(stop.into());
        }
        let now = OffsetDateTime::now_utc();
        let rule = tool.grant();
        let decided = authorize_call(&s.store, &s.policy, &who, &id, &rule, effect, &args, now);
        let (outcome, called) = decided.await;
        let result = match outcome {
            Outcome::Run => {
                let out = tool
                    .call(&who, args)
                    .instrument(tracing::info_span!("tool.call", tool = %id))
                    .await;
                // The run's one tool.called, now that its end is known (ORY-142).
                if let Some(called) = called {
                    called.ended(&s.store, &out).await;
                }
                ran(&id, out)
            }
            Outcome::Ask { approval } => CallToolResult::structured(
                json!({ "status": "needs_approval", "approval": approval.to_string() }),
            ),
            // A tool result, not a protocol error, so the model reads the reason and stops
            // retrying blindly; the gate has already audited it.
            Outcome::Refuse { reason } => {
                CallToolResult::error(vec![ContentBlock::text(format!("refused: {reason}"))])
            }
        };
        Ok(result.into())
    }
}

/// The agent's instructions, as eve runs them (ORY-304: a local AI app answers like eve).
const INSTRUCTIONS: &str = include_str!("../../agents/agent/instructions.md");
/// The one prompt: the agent's instructions and profile for the caller's turn.
pub const AGENT_PROMPT: &str = "agent";
/// What differs for a local AI app: it calls the core's tools directly, and has nothing else.
const LOCAL_NOTE: &str = "# In this app\n\nYou are running in the person's own AI app on their \
Mac, as their Mandate agent. Your only tools are the `mandate` MCP server's tools: call them \
directly. Where these instructions say `eve__search` or `eve__tool`, list and call the `mandate` \
tools instead. You have no shell, files or web access of your own.";

/// The instructions eve's agent runs with, the local-app note, and who this agent is: its name and
/// description, and for a team bot its team and the team admins' instructions. Only for a speaker
/// who may use the agent; `None` otherwise. Text the admins wrote is marked as theirs.
async fn agent_prompt(s: &AppState, who: &Assertion) -> Result<Option<String>, StoreError> {
    let Some(member) = who.speaker() else {
        return Ok(None);
    };
    let mut tx = s.store.begin(&who.tenant).await?;
    if !crate::store::may_use_agent(&mut tx, member, &who.agent).await? {
        return Ok(None);
    }
    let (name, description, team): (Option<String>, Option<String>, Option<String>) =
        sqlx::query_as(
            "select name, description, owner_team from agents \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(who.agent.as_str())
        .fetch_one(&mut *tx)
        .await?;
    let mut out = format!("{INSTRUCTIONS}\n{LOCAL_NOTE}\n\n# This agent\n\n");
    out += &format!("Name: {}\n", name.as_deref().unwrap_or(who.agent.as_str()));
    if let Some(d) = description.filter(|d| !d.trim().is_empty()) {
        out += &format!("Description: {d}\n");
    }
    if let Some(team) = team {
        let team = crate::ids::TeamId::parse(&team)?;
        let team_name: Option<Option<String>> = sqlx::query_scalar(
            "select name from teams where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1",
        )
        .bind(team.as_str())
        .fetch_optional(&mut *tx)
        .await?;
        let team_name = team_name.flatten().unwrap_or_else(|| team.to_string());
        out += &format!("You are a bot of the team {team_name}, answering one of its members.\n");
        if let Some(i) = crate::teams::instructions(&mut tx, &team).await? {
            out += &format!("\n# What the team's admins tell you\n\n{i}\n");
        }
    }
    tx.commit().await?;
    Ok(Some(out))
}

/// Whether a local AI app's token may still act: its turn open, its member still in the org.
/// Fails closed.
async fn local_live(s: &AppState, who: &Assertion) -> bool {
    let checked = async {
        let mut tx = s.store.begin(&who.tenant).await?;
        let live = crate::api::conversations::local::live(&mut tx, who).await?;
        tx.commit().await?;
        Ok::<_, StoreError>(live)
    };
    checked.await.unwrap_or_else(|error| {
        tracing::warn!(%error, "local turn check failed");
        false
    })
}

/// What the agent reads of a tool that ran.
fn ran(id: &ToolId, out: Result<Value, ToolError>) -> CallToolResult {
    match out {
        Ok(v) => {
            // A pending result names its item for the client (tools.md 2.3).
            let pending = crate::pending::pending_id(&v).map(str::to_owned);
            let mut r = CallToolResult::structured(v);
            if let Some(id) = pending {
                let mut m = MetaObject::new();
                m.0.insert(PENDING_META.to_owned(), Value::String(id));
                r.meta = Some(m);
            }
            r
        }
        Err(e @ (ToolError::InvalidArgs(_) | ToolError::Refused(_))) => {
            CallToolResult::error(vec![ContentBlock::text(e.to_string())])
        }
        // The agent is untrusted: backend detail goes to the operator log only.
        Err(ToolError::Backend(detail)) => {
            tracing::warn!(tool = %id, %detail, "tool backend failed");
            CallToolResult::error(vec![ContentBlock::text("the tool failed")])
        }
    }
}

/// `Some` answer to give instead of running the call: `confirm_recipient`, or a failure to check,
/// which fails closed.
async fn confirm_recipient(
    s: &AppState,
    who: &Assertion,
    recipients: &[crate::ids::MemberId],
) -> Option<CallToolResult> {
    let member = who.speaker()?;
    if recipients.is_empty() {
        return None;
    }
    let asker = crate::directory::Asker {
        member: member.clone(),
        agent: Some(who.agent.clone()),
        conversation: who.conversation,
        space: who.space.clone(),
    };
    let checked = async {
        let mut tx = s.store.begin(&who.tenant).await?;
        let v = crate::directory::confirm_recipient(&mut tx, &asker, recipients).await?;
        tx.commit().await?;
        Ok::<_, StoreError>(v)
    };
    match checked.await {
        Ok(v) => v.map(CallToolResult::structured),
        Err(error) => {
            tracing::warn!(%error, "recipient check failed");
            Some(CallToolResult::error(vec![ContentBlock::text(
                "the tool failed",
            )]))
        }
    }
}

async fn bearer(State(s): State<Arc<AppState>>, mut req: Request, next: Next) -> Response {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    // `verify` takes only live `turn` tokens: a `forward` or `answer` token is 401 here.
    let who = bearer_token(&req).and_then(|t| verify(t, &s.assertion_key, now).ok());
    match who {
        // A local AI app's token works only while its turn is open (ORY-304).
        Some(a) if a.source().is_local() && !local_live(&s, &a).await => {
            StatusCode::UNAUTHORIZED.into_response()
        }
        Some(a) => {
            crate::telemetry::record_tenant(a.tenant.as_str());
            req.extensions_mut().insert(a);
            next.run(req).await
        }
        None => StatusCode::UNAUTHORIZED.into_response(),
    }
}

pub(crate) fn bearer_token(req: &Request) -> Option<&str> {
    req.headers()
        .get(http::header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "))
}

/// A private route's peer: the tunnel's `cloudflared` runs on loopback and eve never does, so a
/// loopback peer (or none known) is refused (docs/channels.md, section 6.3).
pub fn private_peer(req: &Request) -> bool {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .is_some_and(|ConnectInfo(a)| !a.ip().to_canonical().is_loopback())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenewBody {
    session_id: String,
}

const NO_TURN: ApiError = ApiError::new(
    StatusCode::FORBIDDEN,
    "forbidden",
    "No open turn in a live conversation.",
);
const UNAUTHORIZED: ApiError =
    ApiError::new(StatusCode::UNAUTHORIZED, "unauthorized", "Not authorized.");

/// `POST /private/v1/assertions/renew`: a fresh `turn` token for a turn that is still open. The
/// presented token may be up to `RENEW_GRACE` past expiry, because a turn can wait an hour on an
/// approval; it must name a live conversation on this eve session with an open turn under 2 h old
/// by its member (or, for a scheduled run, its run still live), so a leaked token cannot outlive
/// its turn.
/// Writes nothing.
#[tracing::instrument(name = "assertion.renew", skip_all, fields(outcome))]
async fn renew(State(s): State<Arc<AppState>>, req: Request) -> Response {
    let out = renewed(&s, req).await;
    let outcome = match &out {
        Ok(_) => "renewed",
        Err(e) => e.code(),
    };
    tracing::Span::current().record("outcome", outcome);
    match out {
        Ok(v) => axum::Json(v).into_response(),
        Err(e) => e.into_response(),
    }
}

async fn renewed(s: &AppState, req: Request) -> Result<Value, ApiError> {
    if !private_peer(&req) {
        return Err(ApiError::forbidden());
    }
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let who = bearer_token(&req)
        .and_then(|t| verify_with_grace(t, &s.assertion_key, now, RENEW_GRACE).ok())
        .filter(|a| a.purpose() == Purpose::Turn)
        .ok_or(UNAUTHORIZED)?;
    let body = axum::body::to_bytes(req.into_body(), RENEW_BODY_BYTES)
        .await
        .map_err(|_| ApiError::invalid_input())?;
    let body: RenewBody = serde_json::from_slice(&body).map_err(|_| {
        ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_input",
            "Invalid input.",
        )
    })?;
    let conversation = who.conversation.ok_or(NO_TURN)?;
    let principal = who.principal().ok_or(NO_TURN)?;
    let mut tx = s.store.begin(&who.tenant).await?;
    let row: Option<(String, String, bool)> = sqlx::query_as(
        "select agent, eve_session, finished_at is not null from conversations \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(conversation)
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let Some((agent, session, finished)) = row else {
        return Err(NO_TURN);
    };
    if agent != who.agent.as_str() || finished {
        return Err(NO_TURN);
    }
    if session != body.session_id {
        return Err(ApiError::conflict(
            "This session belongs to another conversation.",
        ));
    }
    let (open, member) = match &principal {
        // A turn under 2 h old, as for a run: an eve that never reports it settled cannot renew
        // it forever (ORY-290).
        Principal::Member(member) => (
            sqlx::query_scalar(
                "select exists (select 1 from conversation_turns where tenant_id = current_setting('mandate.tenant', true) \
                 and conversation = $1 and principal_kind = 'member' and member = $2 and settled_at is null \
                 and started_at > now() - make_interval(secs => $3))",
            )
            .bind(conversation)
            .bind(member.as_str())
            .bind(RENEW_GRACE as f64)
            .fetch_one(&mut *tx)
            .await
            .map_err(StoreError::from)?,
            // Removed since the turn began: the open turn renews nothing.
            crate::store::is_member(&mut tx, member).await?,
        ),
        // A run's token renews only while the run may still act, in its own conversation, with
        // its turn open (tools.md 4.3). A removed creator's schedules are gone, so the run is not live.
        Principal::Agent { run } => {
            let at = OffsetDateTime::now_utc();
            let live = crate::schedules::live_run(&mut tx, &who.agent, *run, at).await?;
            let open = live.is_ok_and(|l| l.conversation == Some(conversation))
                && sqlx::query_scalar(
                    "select exists (select 1 from conversation_turns where tenant_id = current_setting('mandate.tenant', true) \
                     and conversation = $1 and principal_kind = 'agent' and settled_at is null)",
                )
                .bind(conversation)
                .fetch_one(&mut *tx)
                .await
                .map_err(StoreError::from)?;
            (open, true)
        }
    };
    tx.commit().await.map_err(StoreError::from)?;
    if !open || !member {
        return Err(NO_TURN);
    }
    let fresh = Assertion {
        purpose: Some(Purpose::Turn),
        expires_at: now + TTL_SECS,
        ..who
    };
    Ok(json!({
        "assertion": sign(&fresh, &s.assertion_signing_key),
        "expires_at": fresh.expires_at,
    }))
}

/// MCP streamable HTTP at `/mcp`, stateless: every request stands on its own bearer assertion.
/// `POST /v1/assertions` sits outside that check: its bearer is a WorkOS token, not an assertion.
/// `POST /private/v1/assertions/renew` checks its own (expired-within-grace) bearer.
pub fn router(state: Arc<AppState>) -> axum::Router {
    let handler = Mcp(state.clone());
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_sse_keep_alive(None)
        .with_max_request_body_bytes(MAX_BODY_BYTES)
        // DNS rebinding needs ambient credentials; every request here carries an explicit bearer.
        .disable_allowed_hosts();
    let mcp = StreamableHttpService::new(
        move || Ok(handler.clone()),
        Arc::new(NeverSessionManager::default()),
        config,
    );
    let unauthenticated = axum::Router::new()
        .route("/v1/assertions", axum::routing::post(exchange))
        .route("/private/v1/assertions/renew", axum::routing::post(renew))
        .with_state(state.clone());
    axum::Router::new()
        .nest_service("/mcp", mcp)
        .layer(middleware::from_fn_with_state(state, bearer))
        .merge(unauthenticated)
        .layer(RequestBodyLimitLayer::new(MAX_BODY_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            TIMEOUT,
        ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn annotations_follow_the_effect() {
        let r = annotations(Effect::Read, false);
        assert_eq!(r.read_only_hint, Some(true));
        let w = annotations(Effect::Write, false);
        assert_eq!(
            (w.read_only_hint, w.destructive_hint, w.open_world_hint),
            (Some(false), Some(false), Some(false))
        );
        let e = annotations(Effect::External, false);
        assert_eq!(
            (e.read_only_hint, e.destructive_hint, e.open_world_hint),
            (Some(false), Some(false), Some(true))
        );
        assert_eq!(
            annotations(Effect::Delete, false).destructive_hint,
            Some(true)
        );
        // Only a tool that keys its side effect claims to be idempotent.
        for e in [
            Effect::Read,
            Effect::Write,
            Effect::External,
            Effect::Delete,
        ] {
            assert_eq!(annotations(e, false).idempotent_hint, None);
            assert_eq!(annotations(e, true).idempotent_hint, Some(true));
        }
    }

    #[test]
    fn only_a_known_non_loopback_peer_is_private() {
        let req = |peer: Option<&str>| {
            let mut r = Request::new(axum::body::Body::empty());
            if let Some(p) = peer {
                r.extensions_mut()
                    .insert(ConnectInfo(p.parse::<SocketAddr>().unwrap()));
            }
            r
        };
        assert!(private_peer(&req(Some("10.0.3.7:5000"))));
        for bad in [
            None,
            Some("127.0.0.1:5000"),
            Some("[::1]:5000"),
            Some("[::ffff:127.0.0.1]:5000"),
        ] {
            assert!(!private_peer(&req(bad)), "{bad:?}");
        }
    }
}
