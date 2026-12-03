//! `/v1/home/inbox` (ORY-243): the signed-in person's cross-app inbox on Home. Only their own
//! items, filed by their own agent; separate from `/v1/inbox`, which holds what needs them to
//! decide (owner's decision, 2026-12-03). Done settles an item; Hand to opens a chat with an agent
//! the person may use, with the item attached, which `agent-resume` starts.
use crate::api::conversations::{Conversations, Internal};
use crate::api::session::Session;
use crate::api::{ApiError, ApiState, Input, ratelimit};
use crate::events::{self, Event};
use crate::home_inbox::{InboxApp, hand_note};
use crate::ids::{AgentId, MemberId};
use crate::store::{self, StoreError, Tx};
use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

/// Done and Hand to, per person per minute.
const CHANGES_PER_MINUTE: i32 = 60;
/// The most items one list returns, newest first.
const LISTED: i64 = 200;

const SETTLED: ApiError = ApiError::conflict("This item is already settled.");
const NOT_YOUR_AGENT: ApiError = ApiError::new(
    StatusCode::FORBIDDEN,
    "no_access",
    "You can't hand this to that agent.",
);
const NO_EVE: ApiError = ApiError::new(
    StatusCode::SERVICE_UNAVAILABLE,
    "unavailable",
    "Agents are not available right now.",
);

/// The chats a Hand to opens; `None` while agents are off.
pub struct HomeInbox {
    pub conversations: Option<Arc<Conversations>>,
}

pub fn routes(inbox: Arc<HomeInbox>) -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/home/inbox", get(list))
        .route("/v1/home/inbox/{id}/done", post(done))
        .route("/v1/home/inbox/{id}/hand", post(hand))
        .layer(Extension(inbox))
}

fn ts(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    app: Option<String>,
    state: Option<String>,
}

type Row = (
    Uuid,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    Option<String>,
    Option<String>,
    String,
    OffsetDateTime,
    Option<Uuid>,
);

/// `GET /v1/home/inbox?app=gmail&state=open|done`: the caller's own items, newest first, and how
/// many open ones each app has.
async fn list(
    State(api): State<Arc<ApiState>>,
    session: Session,
    q: Result<Query<ListQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let app = q
        .app
        .as_deref()
        .map(|a| InboxApp::parse(a).ok_or_else(ApiError::invalid_input))
        .transpose()?;
    // `done` lists both settled states; a handed item links its chat.
    let states: &[&str] = match q.state.as_deref() {
        None | Some("open") => &["open"],
        Some("done") => &["done", "handed"],
        Some(_) => return Err(ApiError::invalid_input()),
    };
    let now = OffsetDateTime::now_utc();
    let mut tx = api.store.begin(&session.tenant).await?;
    let rows: Vec<Row> = sqlx::query_as(
        "select i.id, i.app, i.ref, i.agent, a.name, i.sender, i.subject, i.body, i.note, i.url, \
           i.state, i.received_at, i.conversation \
         from home_inbox_items i \
         left join agents a on a.tenant_id = i.tenant_id and a.id = i.agent \
         where i.tenant_id = current_setting('mandate.tenant', true) and i.member = $1 \
         and i.expires_at > $2 and i.state = any($3) and ($4::text is null or i.app = $4) \
         order by i.received_at desc, i.id limit $5",
    )
    .bind(session.member.as_str())
    .bind(now)
    .bind(states)
    .bind(app.map(InboxApp::as_str))
    .bind(LISTED)
    .fetch_all(&mut *tx)
    .await?;
    let counts: Vec<(String, i64)> = sqlx::query_as(
        "select app, count(*) from home_inbox_items \
         where tenant_id = current_setting('mandate.tenant', true) and member = $1 \
         and expires_at > $2 and state = 'open' group by app",
    )
    .bind(session.member.as_str())
    .bind(now)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(
            |(id, app, item, agent, name, sender, subject, body, note, url, state, at, conv)| {
                json!({
                    "id": id.to_string(),
                    "app": app,
                    "ref": item,
                    "agent": { "id": agent, "name": crate::api::agents::display_name(name) },
                    "from": sender,
                    "subject": subject,
                    "text": body,
                    "note": note,
                    "url": url,
                    "state": state,
                    "received_at": ts(at),
                    "conversation": conv.map(|c| c.to_string()),
                })
            },
        )
        .collect();
    let mut open = json!({});
    for a in InboxApp::ALL {
        open[a.as_str()] = json!(0);
    }
    for (app, n) in counts {
        open[app] = json!(n);
    }
    Ok(Json(json!({ "items": items, "open": open })))
}

fn item_id(raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| ApiError::not_found())
}

async fn limited(api: &ApiState, session: &Session) -> Result<(), ApiError> {
    let key = format!("home-inbox:{}:{}", session.tenant, session.member);
    match ratelimit::hit(
        &api.store,
        &key,
        CHANGES_PER_MINUTE,
        OffsetDateTime::now_utc(),
    )
    .await?
    {
        Some(secs) => Err(ApiError::rate_limited(secs)),
        None => Ok(()),
    }
}

/// The caller's own live item, locked; another person's or tenant's reads as not found.
async fn mine(tx: &mut Tx, id: Uuid, member: &MemberId) -> Result<Option<Locked>, StoreError> {
    type Held = (
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
    );
    let row: Option<Held> = sqlx::query_as(
        "select app, state, sender, subject, body, note from home_inbox_items \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and member = $2 \
         and expires_at > now() for update",
    )
    .bind(id)
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.and_then(|(app, state, sender, subject, body, note)| {
        Some(Locked {
            app: InboxApp::parse(&app)?,
            open: state == "open",
            sender,
            subject,
            body,
            note,
        })
    }))
}

/// The caller's own enabled operator.
async fn personal_agent(tx: &mut Tx, member: &MemberId) -> Result<Option<AgentId>, StoreError> {
    let id: Option<String> = sqlx::query_scalar(
        "select id from agents where tenant_id = current_setting('mandate.tenant', true) \
         and kind = 'personal' and owner_member = $1 and not disabled order by id limit 1",
    )
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    id.map(|a| AgentId::parse(&a))
        .transpose()
        .map_err(Into::into)
}

struct Locked {
    app: InboxApp,
    open: bool,
    sender: Option<String>,
    subject: Option<String>,
    body: String,
    note: Option<String>,
}

/// `POST /v1/home/inbox/{id}/done`.
async fn done(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = item_id(&raw)?;
    limited(&api, &session).await?;
    let mut tx = api.store.begin(&session.tenant).await?;
    let it = mine(&mut tx, id, &session.member)
        .await?
        .ok_or_else(ApiError::not_found)?;
    if !it.open {
        return Err(SETTLED);
    }
    sqlx::query(
        "update home_inbox_items set state = 'done', settled_at = now(), updated_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    let event = Event::InboxItemDone {
        item: id,
        app: it.app,
        member: session.member.clone(),
    };
    events::publish(&mut tx, event).await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": id.to_string(), "state": "done" })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HandBody {
    /// An agent the caller may use; their own operator when absent.
    agent: Option<String>,
}

/// `POST /v1/home/inbox/{id}/hand`: settles the item as handed and opens a chat of the caller's
/// with the agent, its first message the core's note carrying the item; `agent-resume` starts
/// it from `inbox_item.handed.v1`, so an eve outage is retried, not lost.
async fn hand(
    State(api): State<Arc<ApiState>>,
    Extension(h): Extension<Arc<HomeInbox>>,
    session: Session,
    Path(raw): Path<String>,
    Input(body): Input<HandBody>,
) -> Result<Response, ApiError> {
    let id = item_id(&raw)?;
    if h.conversations.is_none() {
        return Err(NO_EVE);
    }
    limited(&api, &session).await?;
    let mut tx = api.store.begin(&session.tenant).await?;
    let it = mine(&mut tx, id, &session.member)
        .await?
        .ok_or_else(ApiError::not_found)?;
    if !it.open {
        return Err(SETTLED);
    }
    let agent = match &body.agent {
        Some(raw) => AgentId::parse(raw).map_err(|_| NOT_YOUR_AGENT)?,
        None => personal_agent(&mut tx, &session.member)
            .await?
            .ok_or(NOT_YOUR_AGENT)?,
    };
    // The rule the gate applies: their own operator or a bot of a team they are on, enabled.
    if !store::may_use_agent(&mut tx, &session.member, &agent).await? {
        return Err(NOT_YOUR_AGENT);
    }
    let note = hand_note(
        it.app,
        it.sender.as_deref(),
        it.subject.as_deref(),
        &it.body,
        it.note.as_deref(),
    );
    let title = match &it.subject {
        Some(s) => format!("Inbox: {s}"),
        None => format!("Inbox: {}", it.app.as_str()),
    };
    let opened = Conversations::open_internal(
        &mut tx,
        &Internal {
            member: &session.member,
            agent: &agent,
            title: &title,
            note: &note,
            origin_request: None,
            run: None,
        },
    )
    .await?;
    sqlx::query(
        "update home_inbox_items set state = 'handed', settled_at = now(), updated_at = now(), \
         conversation = $2 where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .bind(opened.id)
    .execute(&mut *tx)
    .await?;
    let event = Event::InboxItemHanded {
        item: id,
        app: it.app,
        agent: agent.clone(),
        member: session.member.clone(),
        conversation: opened.id,
    };
    events::publish(&mut tx, event).await?;
    tx.commit().await?;
    let out =
        json!({ "id": id.to_string(), "state": "handed", "conversation": opened.id.to_string() });
    Ok((StatusCode::CREATED, Json(out)).into_response())
}
