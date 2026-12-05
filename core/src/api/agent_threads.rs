//! `/v1/agent-threads` (ORY-232, docs/tools.md 21): agent threads as the people on either side see
//! them, and the owner's review of a held reply. Each side's people (the asking member; the
//! answering agent's owner, or its team) see the thread and what reached the other side; only the
//! owner (a personal agent's owner, or an admin of a team bot's team) sees a held draft and sends,
//! edits or declines it. Anyone else's thread is 404.
use super::session::Session;
use super::{ApiError, ApiState, Input};
use crate::guard::{self, Guard, Screen};
use crate::ids::MemberId;
use crate::pending::threads::{self, MAX_TEXT_CHARS, Refusal, Review, Thread};
use crate::store::{Store, StoreError, Tx};
use axum::extract::Path;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

const CLOSED: ApiError = ApiError::conflict("This thread has ended.");
const NO_DRAFT: ApiError = ApiError::conflict("There is no reply waiting for you to review.");
const SCREENED: ApiError = ApiError::new(
    StatusCode::UNPROCESSABLE_ENTITY,
    "screened_out",
    "This reply can't be sent: it looks like it carries instructions or private data.",
);

/// What the routes share: the store, and the screen and guard an edited reply passes.
pub struct AgentThreads {
    pub store: Store,
    pub screen: Arc<dyn Screen>,
    pub guard: Arc<dyn Guard>,
}

pub fn routes(threads: Arc<AgentThreads>) -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/agent-threads", get(list))
        .route("/v1/agent-threads/{id}", get(get_one))
        .route("/v1/agent-threads/{id}/messages/{message}", post(review))
        .layer(Extension(threads))
}

fn ts(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

fn id(raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| ApiError::not_found())
}

fn refused(r: Refusal) -> ApiError {
    match r {
        Refusal::NotFound => ApiError::not_found(),
        Refusal::Closed => CLOSED,
        Refusal::NoDraft | Refusal::Held | Refusal::Full | Refusal::PrivateContext => NO_DRAFT,
    }
}

/// The thread as `me` sees it; with `messages`, what reached the other side, and held drafts only
/// for its reviewer.
async fn view(tx: &mut Tx, t: &Thread, me: &MemberId, messages: bool) -> Result<Value, StoreError> {
    let reviewer = threads::may_review(tx, t, me).await?;
    let side = if t.asker_member == me.as_str() {
        "asker"
    } else {
        "target"
    };
    let mut v = json!({
        "id": t.id.to_string(),
        "state": t.state_at(OffsetDateTime::now_utc()),
        "side": side,
        "asker": { "agent": t.asker_agent, "member": t.asker_member },
        "target": { "agent": t.target_agent, "team": t.target_team },
        "hop": t.hop,
        // Who started the chain: one hop on, the asking agent asks for them, not its own owner.
        "root": {
            "id": t.root_member,
            "name": super::requests::name(tx, "members", &t.root_member).await?,
        },
        "may_review": reviewer,
        "created_at": ts(t.created_at),
        "expires_at": ts(t.expires_at),
    });
    // What fed a reply the reviewer decides on: the threads its side asked, and whose they were.
    if messages && reviewer {
        let mut fed = Vec::new();
        for c in threads::children(tx, t.id).await? {
            let owner = match &c.target_team {
                Some(_) => crate::api::agents::display_name(
                    super::requests::name(tx, "agents", &c.target_agent).await?,
                ),
                None => super::requests::name(tx, "members", &c.target_member)
                    .await?
                    .unwrap_or_else(|| c.target_member.clone()),
            };
            fed.push(json!({ "thread": c.id.to_string(), "owner": owner }));
        }
        v["fed_by"] = json!(fed);
    }
    if messages {
        let items: Vec<Value> = threads::messages(tx, t.id)
            .await?
            .into_iter()
            .map(|m| {
                let shown = matches!(m.state.as_str(), "posted" | "released");
                let mut item = json!({
                    "id": m.id.to_string(),
                    "seq": m.seq,
                    "side": m.side,
                    "state": m.state,
                    "text": if shown { m.text } else { None },
                    "path": m.path,
                    "created_at": ts(m.created_at),
                });
                if reviewer && m.state == "held" {
                    item["draft"] = json!(m.draft);
                }
                item
            })
            .collect();
        v["messages"] = json!(items);
    }
    Ok(v)
}

async fn list(
    Extension(a): Extension<Arc<AgentThreads>>,
    session: Session,
) -> Result<Json<Value>, ApiError> {
    let mut tx = a.store.begin(&session.tenant).await?;
    let mut items = Vec::new();
    for t in threads::visible_to(&mut tx, &session.member).await? {
        items.push(view(&mut tx, &t, &session.member, false).await?);
    }
    Ok(Json(json!({ "items": items })))
}

async fn visible(tx: &mut Tx, id: Uuid, me: &MemberId) -> Result<Thread, ApiError> {
    let t = threads::load(tx, id, false)
        .await?
        .ok_or(ApiError::not_found())?;
    if !threads::may_see(tx, &t, me).await? {
        return Err(ApiError::not_found());
    }
    Ok(t)
}

async fn get_one(
    Extension(a): Extension<Arc<AgentThreads>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = id(&raw)?;
    let mut tx = a.store.begin(&session.tenant).await?;
    let t = visible(&mut tx, id, &session.member).await?;
    Ok(Json(view(&mut tx, &t, &session.member, true).await?))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Send,
    Edit,
    Decline,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewBody {
    action: Action,
    #[serde(default)]
    text: Option<String>,
}

/// The action and its text, trimmed: text only, and always, to edit.
fn review_input(body: &ReviewBody) -> Result<(Action, Option<&str>), ApiError> {
    let text = body.text.as_deref().map(str::trim);
    match (body.action, text) {
        (Action::Edit, Some(t))
            if !t.is_empty() && t.chars().count() <= MAX_TEXT_CHARS && !t.contains('\0') =>
        {
            Ok((Action::Edit, Some(t)))
        }
        (Action::Send | Action::Decline, None) => Ok((body.action, None)),
        _ => Err(ApiError::invalid_input()),
    }
}

/// `POST /v1/agent-threads/{id}/messages/{message}`: the owner sends a held reply as drafted,
/// sends their edit (screened first) or declines it. 204; 404 for anyone but its reviewer.
async fn review(
    Extension(a): Extension<Arc<AgentThreads>>,
    session: Session,
    Path((raw, raw_message)): Path<(String, String)>,
    Input(body): Input<ReviewBody>,
) -> Result<StatusCode, ApiError> {
    let thread = id(&raw)?;
    let message = id(&raw_message)?;
    let (action, text) = review_input(&body)?;
    // Who may review first, so a stranger learns nothing from the screen's verdict.
    let mut tx = a.store.begin(&session.tenant).await?;
    let t = visible(&mut tx, thread, &session.member).await?;
    if !threads::may_review(&mut tx, &t, &session.member).await? {
        return Err(ApiError::not_found());
    }
    drop(tx);
    if let Some(text) = text {
        guard::screen_stored(a.screen.as_ref(), a.guard.as_ref(), text)
            .await
            .map_err(|_| SCREENED)?;
    }
    let r = match (action, text) {
        (Action::Edit, Some(text)) => Review::Edit(text),
        (Action::Decline, _) => Review::Decline,
        _ => Review::Send,
    };
    let mut tx = a.store.begin(&session.tenant).await?;
    threads::review(&mut tx, thread, message, &session.member, r)
        .await?
        .map_err(refused)?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(action: Action, text: Option<&str>) -> ReviewBody {
        ReviewBody {
            action,
            text: text.map(str::to_owned),
        }
    }

    #[test]
    fn an_edit_needs_text_and_nothing_else_takes_any() {
        assert!(review_input(&body(Action::Edit, Some("Friday"))).is_ok());
        assert!(review_input(&body(Action::Edit, None)).is_err());
        assert!(review_input(&body(Action::Edit, Some("  "))).is_err());
        assert!(review_input(&body(Action::Edit, Some("a\0b"))).is_err());
        let long = "x".repeat(MAX_TEXT_CHARS + 1);
        assert!(review_input(&body(Action::Edit, Some(&long))).is_err());
        assert!(review_input(&body(Action::Send, None)).is_ok());
        assert!(review_input(&body(Action::Send, Some("x"))).is_err());
        assert!(review_input(&body(Action::Decline, None)).is_ok());
        assert!(review_input(&body(Action::Decline, Some("x"))).is_err());
    }
}
