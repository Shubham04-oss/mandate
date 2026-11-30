//! `/v1/directory`: the identity resolver for the web app's search box, pickers and @-mentions
//! (ORY-110). Read-only, as the signed-in member; never records a pick.
use crate::api::session::Session;
use crate::api::{ApiError, ApiState};
use crate::directory::{self, Asker, Kind, Mention};
use crate::store::StoreError;
use axum::Json;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, State};
use axum::routing::get;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/directory/search", get(search))
        .route("/v1/directory/resolve", get(resolve))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchQuery {
    q: String,
    #[serde(default)]
    kind: Option<Kind>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResolveQuery {
    mention: String,
    #[serde(default)]
    kind: Option<Kind>,
}

fn mention(s: &str) -> Result<Mention, ApiError> {
    Mention::parse(s).ok_or_else(ApiError::invalid_input)
}

/// `GET /v1/directory/search?q=&kind=`: up to 20 matches, best first for the signed-in member.
async fn search(
    State(s): State<Arc<ApiState>>,
    session: Session,
    q: Result<Query<SearchQuery>, QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let m = mention(&q.q)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let items = directory::search(&mut tx, &Asker::member(session.member), &m, q.kind).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(json!({ "items": items })))
}

/// `GET /v1/directory/resolve?mention=&kind=`: the answer `directory.resolve` gives an agent.
async fn resolve(
    State(s): State<Arc<ApiState>>,
    session: Session,
    q: Result<Query<ResolveQuery>, QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let m = mention(&q.mention)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let r = directory::resolve(&mut tx, &Asker::member(session.member), &m, q.kind).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(r.to_json()))
}
