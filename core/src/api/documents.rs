//! `/v1/documents/{id}` and `/v1/conversations/{id}/documents` (ORY-147): the pages the agent read
//! in a conversation, for the member whose call read it, while they take part in it. Anyone else,
//! another participant included, gets 404. The text is sent `no-store` and is shown as plain text;
//! a chart a code run saved comes as a base64 PNG in `image` (docs/tools.md 20).
use super::conversations::PARTICIPANT;
use super::session::Session;
use super::{ApiError, ApiState};
use axum::extract::{Path, State};
use axum::http::{HeaderValue, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use base64::Engine as _;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use uuid::Uuid;

/// How many documents a conversation lists, newest first.
const LIST: i64 = 100;

pub fn routes() -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/documents/{id}", get(get_one))
        .route("/v1/conversations/{id}/documents", get(list))
}

fn uuid(raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw).map_err(|_| ApiError::not_found())
}

fn ts(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

type Row = (
    Uuid,
    Uuid,
    String,
    Option<String>,
    String,
    OffsetDateTime,
    Option<String>,
);

fn meta((id, conversation, title, url, source, created, call): &Row) -> Value {
    json!({
        "id": id.to_string(),
        "conversation": conversation.to_string(),
        "title": title,
        "url": url,
        "source": source,
        "call": call,
        "created_at": ts(*created),
    })
}

/// One document with its text: only its reader's, since a page read with their access is unguarded.
async fn get_one(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<Response, ApiError> {
    let id = uuid(&raw)?;
    let mut tx = api.store.begin(&session.tenant).await?;
    type Content = (String, Option<String>, Option<Vec<u8>>);
    let found: Option<(Row, Content)> = sqlx::query_as::<
        _,
        (
            Uuid,
            Uuid,
            String,
            Option<String>,
            String,
            OffsetDateTime,
            Option<String>,
            String,
            Option<String>,
            Option<Vec<u8>>,
        ),
    >(sqlx::AssertSqlSafe(format!(
        "select d.id, d.conversation, d.title, d.url, d.source, d.created_at, d.call_id, d.body, \
               d.media_type, d.data \
             from documents d join conversations c \
               on c.tenant_id = d.tenant_id and c.id = d.conversation \
             where d.tenant_id = current_setting('mandate.tenant', true) and d.id = $1 \
               and d.member = $2 and {PARTICIPANT}"
    )))
    .bind(id)
    .bind(session.member.as_str())
    .fetch_optional(&mut *tx)
    .await?
    .map(|(a, b, c, d, e, f, g, body, media, data)| ((a, b, c, d, e, f, g), (body, media, data)));
    let (row, (body, media, data)) = found.ok_or(ApiError::not_found())?;
    let mut out = meta(&row);
    out["text"] = json!(body);
    // Only PNG is ever stored (0074's check), so the web shows it as an image and never as markup.
    if let (Some(media), Some(data)) = (media, data) {
        out["media_type"] = json!(media);
        out["image"] = json!(base64::engine::general_purpose::STANDARD.encode(data));
    }
    let mut res = Json(out).into_response();
    // a page read with the member's access: never kept by a cache on the way
    res.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(res)
}

/// The caller's own documents in a conversation, newest first, without their text.
async fn list(
    State(api): State<Arc<ApiState>>,
    session: Session,
    Path(raw): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let conversation = uuid(&raw)?;
    let mut tx = api.store.begin(&session.tenant).await?;
    let mine: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select exists (select 1 from conversations c \
         where c.tenant_id = current_setting('mandate.tenant', true) and c.id = $1 and {PARTICIPANT})"
    )))
    .bind(conversation)
    .bind(session.member.as_str())
    .fetch_one(&mut *tx)
    .await?;
    if !mine {
        return Err(ApiError::not_found());
    }
    let rows: Vec<Row> = sqlx::query_as(
        "select id, conversation, title, url, source, created_at, call_id from documents \
         where tenant_id = current_setting('mandate.tenant', true) and conversation = $1 \
         and member = $2 order by created_at desc, id limit $3",
    )
    .bind(conversation)
    .bind(session.member.as_str())
    .bind(LIST)
    .fetch_all(&mut *tx)
    .await?;
    Ok(Json(
        json!({ "documents": rows.iter().map(meta).collect::<Vec<_>>() }),
    ))
}
