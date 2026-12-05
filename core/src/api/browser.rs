//! `/v1/browser/sessions/...`: a session's state, its live view, takeover and release (docs/tools.md
//! 3.2 and 7). The live view URL is a bearer credential: it goes to the asking person's browser
//! only, `no-store`, and never to eve, a tool result, an event, a span or a log.
use super::session::Session;
use super::{ApiError, ApiState};
use crate::api::approvals::{PENDING, decider_members};
use crate::gate::args_hash;
use crate::ids::{AgentId, ToolId};
use crate::store::{self, AuditEntry, StoreError, Tx};
use crate::tools::session::{self as rows, Row, Sessions, lock};
use axum::extract::Path;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde_json::{Value, json};
use std::sync::Arc;
use time::format_description::well_known::Rfc3339;
use time::{Duration, OffsetDateTime};
use tracing::field::Empty;
use uuid::Uuid;

const LIVE_VIEW: Duration = Duration::seconds(300);
// A decider's link is opened at once; a short one cannot be kept to open after the opener takes over.
const DECIDER_LIVE_VIEW: Duration = Duration::seconds(30);
const CLOSED: ApiError = ApiError::conflict("This browser session has ended.");

pub fn routes(sessions: Arc<Sessions>) -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/browser/sessions/{id}", get(view))
        .route("/v1/browser/sessions/{id}/live", post(live))
        .route("/v1/browser/sessions/{id}/takeover", post(takeover))
        .route("/v1/browser/sessions/{id}/release", post(release))
        .layer(Extension(sessions))
}

/// Who may see a session: its opener, or a decider of a pending `web.session.act` approval that
/// the opener asked for from the session's conversation and that names it (so they can watch
/// before approving).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Viewer {
    Opener,
    Decider,
}

async fn viewer(tx: &mut Tx, row: &Row, session: &Session) -> Result<Option<Viewer>, StoreError> {
    if row.member == session.member.as_str() {
        return Ok(Some(Viewer::Opener));
    }
    let now = OffsetDateTime::now_utc();
    // Only the opener's own ask from the session's conversation: anyone can name a session id.
    let pending: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select a.id from approvals a where a.tenant_id = current_setting('mandate.tenant', true) \
         and a.tool = 'web.session.act' and a.args->>'session' = $1 and a.agent = $2 \
         and a.requested_by = $4 and a.conversation is not distinct from $5 \
         and {PENDING} and a.expires_at > $3"
    )))
    .bind(row.id.to_string())
    .bind(&row.agent)
    .bind(now)
    .bind(&row.member)
    .bind(row.conversation.map(|c| c.to_string()))
    .fetch_all(&mut **tx)
    .await?;
    for a in pending {
        if decider_members(tx, a, now).await?.contains(&session.member) {
            return Ok(Some(Viewer::Decider));
        }
    }
    Ok(None)
}

/// The row, unlocked, if this caller may see it; anything else is 404. While a person drives
/// (`human`), only the opener sees it (docs/tools.md 3.2), so a decider's page drops its stream.
async fn find(tx: &mut Tx, session: &Session, raw: &str) -> Result<(Row, Viewer), ApiError> {
    let id = Uuid::parse_str(raw).map_err(|_| ApiError::not_found())?;
    let row = rows::get(tx, id).await?.ok_or_else(ApiError::not_found)?;
    let v = viewer(tx, &row, session)
        .await?
        .ok_or_else(ApiError::not_found)?;
    if v == Viewer::Decider && row.state == "human" {
        return Err(ApiError::not_found());
    }
    Ok((row, v))
}

fn ended(row: &Row) -> bool {
    row.state == "closed" || row.lapsed(OffsetDateTime::now_utc())
}

fn ts(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

async fn view(
    Extension(s): Extension<Arc<Sessions>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    let (row, _) = find(&mut tx, &session, &raw).await?;
    let state = if ended(&row) {
        "closed"
    } else {
        row.state.as_str()
    };
    Ok(Json(json!({
        "state": state,
        // `open` puts the opened host first, a read allowlist session's too.
        "host": row.hosts.first(),
        "expires_at": ts(row.expires_at),
    })))
}

/// A presigned live view URL (the opener's for 300 s, a decider's for 30 s); the transaction ends
/// before AgentCore is asked.
async fn live(
    Extension(s): Extension<Arc<Sessions>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<Response, ApiError> {
    let span = tracing::info_span!("browser.session", op = "live", outcome = Empty);
    let mut tx = s.store.begin(&session.tenant).await?;
    let (row, v) = find(&mut tx, &session, &raw).await?;
    drop(tx);
    // While a person drives (`human`), only the opener watches (docs/tools.md 3.2).
    if v == Viewer::Decider && row.state != "open" {
        return Err(ApiError::not_found());
    }
    if ended(&row) {
        span.record("outcome", "closed");
        return Err(CLOSED);
    }
    let lifetime = if v == Viewer::Opener {
        LIVE_VIEW
    } else {
        DECIDER_LIVE_VIEW
    };
    let url = s
        .backend
        .live_url(&row.backend_session, lifetime.unsigned_abs())
        .await
        .map_err(|e| {
            span.record("outcome", "error");
            // The error is ours (kind only), never the URL.
            tracing::warn!(error = %e, "live view failed");
            ApiError::internal()
        })?;
    span.record("outcome", "ok");
    let body = json!({ "url": url, "expires_at": ts(OffsetDateTime::now_utc() + lifetime) });
    let mut r = Json(body).into_response();
    r.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(r)
}

/// Audits a person's takeover or release as a call of `tool` on the session.
async fn audit(tx: &mut Tx, row: &Row, session: &Session, tool: &str) -> Result<(), ApiError> {
    let tool = ToolId::parse(tool).map_err(|_| ApiError::internal())?;
    let agent = AgentId::parse(&row.agent).map_err(|_| ApiError::internal())?;
    let e = AuditEntry {
        agent,
        member: session.member.clone(),
        tool,
        args_hash: args_hash(&json!({ "session": row.id.to_string() })),
        decision: "run".into(),
        reason: None,
        approval_id: None,
        approved_by: None,
    };
    store::audit(tx, &e).await?;
    Ok(())
}

/// Only the opener takes control: automation off, `state = human`; the agent is then refused
/// `human_in_control` until they release it.
async fn takeover(
    Extension(s): Extension<Arc<Sessions>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<StatusCode, ApiError> {
    switch(&s, &session, &raw, false).await
}

/// Only the opener gives control back: automation on, `state = open`; a waiting handoff task
/// becomes `done`.
async fn release(
    Extension(s): Extension<Arc<Sessions>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<StatusCode, ApiError> {
    switch(&s, &session, &raw, true).await
}

async fn switch(
    s: &Sessions,
    session: &Session,
    raw: &str,
    to_agent: bool,
) -> Result<StatusCode, ApiError> {
    let op = if to_agent { "release" } else { "takeover" };
    let span = tracing::info_span!("browser.session", op, outcome = Empty);
    let mut tx = s.store.begin(&session.tenant).await?;
    let (row, v) = find(&mut tx, session, raw).await?;
    drop(tx);
    if v != Viewer::Opener {
        return Err(ApiError::not_found());
    }
    // Waits for an agent call in flight; checked again once it is ours, as a handoff may have run.
    let _driver = s.driving.hold(row.id).await;
    let from = if to_agent { "human" } else { "open" };
    let check = |row: &Row| {
        if ended(row) {
            Err(CLOSED)
        } else if row.state != from {
            Err(ApiError::conflict(
                "The browser session is not in that state.",
            ))
        } else {
            Ok(())
        }
    };
    let mut tx = s.store.begin(&session.tenant).await?;
    let row = rows::get(&mut tx, row.id)
        .await?
        .ok_or_else(ApiError::not_found)?;
    drop(tx);
    if let Err(e) = check(&row) {
        span.record("outcome", "conflict");
        return Err(e);
    }
    // AgentCore first, then the writes: no transaction stays open across AgentCore.
    s.backend
        .set_automation(&row.backend_session, to_agent)
        .await
        .map_err(|e| {
            span.record("outcome", "error");
            tracing::warn!(error = %e, "browser stream update failed");
            ApiError::internal()
        })?;
    let written = async {
        let mut tx = s.store.begin(&session.tenant).await?;
        let row = lock(&mut tx, row.id)
            .await?
            .ok_or_else(ApiError::not_found)?;
        // Only the sweep or a member's removal can have changed it meanwhile.
        check(&row)?;
        let to = if to_agent { "open" } else { "human" };
        sqlx::query(
            "update browser_sessions set state = $2, last_used_at = now() \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(row.id)
        .bind(to)
        .execute(&mut *tx)
        .await?;
        let tool = if to_agent {
            "browser.release"
        } else {
            "browser.takeover"
        };
        audit(&mut tx, &row, session, tool).await?;
        if to_agent {
            // The person is done: a handoff waiting on them completes, and wakes the agent.
            crate::pending::end_handoff(&mut tx, row.id, crate::events::TaskOutcome::Done).await?;
        }
        tx.commit().await?;
        Ok::<_, ApiError>(())
    };
    if let Err(e) = written.await {
        span.record("outcome", "error");
        // The row kept its state: put AgentCore back the way it was.
        if let Err(undo) = s
            .backend
            .set_automation(&row.backend_session, !to_agent)
            .await
        {
            tracing::warn!(error = %undo, "browser stream not restored after a failed switch");
        }
        return Err(e);
    }
    span.record("outcome", "ok");
    Ok(StatusCode::NO_CONTENT)
}
