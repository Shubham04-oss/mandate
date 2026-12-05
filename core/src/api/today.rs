//! `GET /v1/today` (ORY-242): the signed-in person's meetings today from their own calendar,
//! with what their agents prepare for each. Read live through the gate (`today::Today`); the
//! web shows the strip only when `calendar` is `connected`.
use crate::api::session::Session;
use crate::api::{ApiError, ApiState, ratelimit};
use crate::today::{self, Today};
use axum::extract::Query;
use axum::routing::get;
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// Reads per person a minute: Home asks once per view, and each miss of the cache costs a
/// Composio call and a guard check per title.
pub const PER_MINUTE: i32 = 20;

pub fn routes(today: Arc<Today>) -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/today", get(get_today))
        .layer(Extension(today))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TodayQuery {
    /// The browser's IANA zone; the day is UTC's without one.
    tz: Option<String>,
}

async fn get_today(
    Extension(t): Extension<Arc<Today>>,
    session: Session,
    q: Result<Query<TodayQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let now = OffsetDateTime::now_utc();
    // Counted before the cache, so no spelling of the zone gets past it.
    let key = format!("today:{}:{}", session.tenant, session.member);
    if let Some(secs) = ratelimit::hit(&t.core.store, &key, PER_MINUTE, now).await? {
        return Err(ApiError::rate_limited(secs));
    }
    let zone = q.tz.as_deref().unwrap_or("UTC");
    let day = today::day(zone, now).ok_or_else(ApiError::invalid_input)?;
    let read = t.read(&session.tenant, &session.member, &day).await;
    let ids: Vec<String> = read.events.iter().map(|e| e.id.clone()).collect();
    let mut tx = t.core.store.begin(&session.tenant).await?;
    let mut preps = if ids.is_empty() {
        Default::default()
    } else {
        today::preps(&mut tx, &session.member, &ids, now).await?
    };
    tx.commit().await?;
    let events: Vec<Value> = read
        .events
        .into_iter()
        .map(|e| {
            let p = preps.remove(&e.id).unwrap_or_default();
            let mut v = json!(e);
            v["preps"] = json!(p);
            v
        })
        .collect();
    Ok(Json(json!({
        "calendar": read.calendar,
        "date": day.date.to_string(),
        "tz": day.zone,
        "now": now.format(&Rfc3339).unwrap_or_default(),
        "events": events,
    })))
}
