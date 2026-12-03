//! Composio apps for the web app (docs/tools.md 18.4): the catalogue, enabling an app, its allow
//! list, and connecting accounts. Removing access deletes rows in the transaction, so the gate
//! stops at commit; the account at Composio is deleted after, best effort.
use crate::api::org::{is_admin, ts};
use crate::api::session::Session;
use crate::api::{ApiError, ApiState, Input};
use crate::composio::client::Toolkit;
use crate::composio::{App, Column, Composio, ComposioError, Mode, access, user_id};
use crate::events::{self, Event};
use crate::ids::{MemberId, ToolId};
use crate::store::{StoreError, Tx};
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::routing::{delete, get, post, put};
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::HashSet;
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

/// Composio's hosted link lasts 10 minutes; a pending connection gives up with it.
const PENDING_FOR: Duration = Duration::minutes(10);
const MAX_SEARCH_CHARS: usize = 100;
const MAX_CURSOR_CHARS: usize = 512;
/// The only hosts the browser is sent to for a link (docs/tools.md 18.6).
const LINK_HOSTS: [&str; 2] = ["connect.composio.dev", "backend.composio.dev"];

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/tools/apps", get(catalogue))
        .route("/v1/tools/apps/{app}", get(app).put(enable).delete(disable))
        .route("/v1/tools/apps/{app}/allowed", put(set_allowed))
        .route("/v1/tools/apps/{app}/access", put(set_access))
        .route("/v1/tools/apps/{app}/connect", post(connect))
        .route("/v1/tools/connections/{id}/confirm", post(confirm))
        .route("/v1/tools/connections/{id}", delete(disconnect))
}

const UNAVAILABLE: ApiError = ApiError::new(
    StatusCode::SERVICE_UNAVAILABLE,
    "unavailable",
    "Apps aren't set up yet.",
);
const UPSTREAM: ApiError = ApiError::new(
    StatusCode::BAD_GATEWAY,
    "unavailable",
    "The app catalogue could not be reached. Try again.",
);

pub(crate) fn composio(s: &ApiState) -> Result<&Arc<Composio>, ApiError> {
    s.catalog.composio().ok_or(UNAVAILABLE)
}

/// Composio's status goes to the operator log only; the browser sees a fixed message.
pub(crate) fn upstream(e: ComposioError) -> ApiError {
    tracing::warn!(error = %e, "composio call failed");
    UPSTREAM
}

pub(crate) fn store(e: impl Into<StoreError>) -> ApiError {
    ApiError::from(e.into())
}

pub(crate) fn parse_app(s: &str) -> Result<App, ApiError> {
    App::parse(s).map_err(|_| ApiError::not_found())
}

pub(crate) async fn admin(tx: &mut Tx, s: &Session) -> Result<(), ApiError> {
    if is_admin(tx, s).await? {
        Ok(())
    } else {
        Err(ApiError::forbidden())
    }
}

fn toolkit_view(t: &Toolkit) -> Value {
    json!({
        "slug": t.slug,
        "name": t.name,
        "logo": t.logo,
        "description": t.description,
        "actions": t.tools_count,
        "connectable": t.connectable,
    })
}

/// The viewer's state for every enabled app: its mode, and whether a connection applies to them.
async fn states(tx: &mut Tx, me: &MemberId) -> Result<Vec<(String, Mode, bool)>, StoreError> {
    let rows = sqlx::query(
        "select a.app, a.mode, exists (select 1 from tool_connections c \
           where c.tenant_id = a.tenant_id and c.app = a.app and c.status = 'active' \
           and ((a.mode = 'member' and c.owner_kind = 'member' and c.owner_id = $1) \
             or (a.mode = 'org' and c.owner_kind = 'org'))) as connected \
         from tool_apps a where a.tenant_id = current_setting('mandate.tenant', true) order by a.app",
    )
    .bind(me.as_str())
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            let mode = match r.get::<String, _>("mode").as_str() {
                "member" => Mode::Member,
                "org" => Mode::Org,
                _ => return None,
            };
            Some((r.get("app"), mode, r.get("connected")))
        })
        .collect())
}

#[derive(Deserialize)]
struct CatalogueQuery {
    #[serde(default)]
    search: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
}

/// `GET /v1/tools/apps`: the tenant's enabled apps, then a page of Composio's catalogue, each with
/// the tenant's mode and whether the viewer is connected.
async fn catalogue(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Query(q): Query<CatalogueQuery>,
) -> Result<Json<Value>, ApiError> {
    let c = composio(&s)?;
    let search = q.search.as_deref().map(str::trim).filter(|v| !v.is_empty());
    if search.is_some_and(|v| v.chars().count() > MAX_SEARCH_CHARS)
        || q.cursor.as_ref().is_some_and(|v| {
            v.len() > MAX_CURSOR_CHARS
                || !v
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || "+/=_-".contains(ch))
        })
    {
        return Err(ApiError::invalid_input());
    }
    let mut tx = s.store.begin(&session.tenant).await?;
    let mine = states(&mut tx, &session.member).await?;
    tx.commit().await.map_err(store)?;
    let state = |slug: &str| {
        mine.iter()
            .find(|(a, ..)| a == slug)
            .map(|(_, m, connected)| json!({ "mode": m.as_str(), "connected": connected }))
            .unwrap_or(Value::Null)
    };
    let page = c
        .api
        .toolkits(search, q.cursor.as_deref())
        .await
        .map_err(upstream)?;
    let items: Vec<Value> = page
        .items
        .iter()
        .map(|t| {
            let mut v = toolkit_view(t);
            v["state"] = state(&t.slug);
            v
        })
        .collect();
    // The enabled apps, named by Composio; one that can no longer be read keeps its slug.
    let enabled = futures::future::join_all(mine.iter().map(|(slug, ..)| async move {
        let app = App::parse(slug).ok()?;
        c.api.toolkit(&app).await.ok().flatten()
    }))
    .await;
    let enabled: Vec<Value> = mine
        .iter()
        .zip(enabled)
        .map(|((slug, ..), t)| {
            let mut v = match t {
                Some(t) => toolkit_view(&t),
                None => json!({ "slug": slug, "name": slug, "logo": null, "description": null,
                                "actions": 0, "connectable": true }),
            };
            v["state"] = state(slug);
            v
        })
        .collect();
    Ok(Json(json!({
        "enabled": enabled,
        "items": items,
        "next_cursor": page.next_cursor,
        "total": page.total,
    })))
}

/// `GET /v1/tools/apps/{app}`: one app, its actions by column, its allow list, and the viewer's
/// connection.
async fn app(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    let toolkit = c
        .api
        .toolkit(&app)
        .await
        .map_err(upstream)?
        .ok_or(ApiError::not_found())?;
    let actions = c.actions(&app).await.map_err(upstream)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let mode = access::app_mode(&mut tx, &app).await?;
    let level = access::app_level(&mut tx, &app).await?;
    let allowed: Vec<String> = sqlx::query_scalar(
        "select tool from tool_app_allowed where tenant_id = current_setting('mandate.tenant', true) \
         and app = $1 order by tool",
    )
    .bind(app.as_str())
    .fetch_all(&mut *tx)
    .await
    .map_err(store)?;
    let conn = sqlx::query(
        "select id, owner_kind, created_at from tool_connections \
         where tenant_id = current_setting('mandate.tenant', true) and app = $1 and status = 'active' \
         and (owner_kind = 'org' or owner_id = $2)",
    )
    .bind(app.as_str())
    .bind(session.member.as_str())
    .fetch_all(&mut *tx)
    .await
    .map_err(store)?;
    tx.commit().await.map_err(store)?;
    let connection = |kind: &str| {
        conn.iter()
            .find(|r| r.get::<String, _>("owner_kind") == kind)
            .map(|r| {
                json!({
                    "id": r.get::<Uuid, _>("id").to_string(),
                    "since": ts(r.get("created_at")),
                })
            })
    };
    let actions: Vec<Value> = actions
        .values()
        .map(|a| {
            json!({
                "id": a.id.as_str(),
                "name": a.name,
                "description": a.description,
                "column": a.column,
            })
        })
        .collect();
    Ok(Json(json!({
        "app": toolkit_view(&toolkit),
        "mode": mode.map(Mode::as_str),
        "access": mode.map(|_| level.as_str()),
        "actions": actions,
        "allowed": allowed,
        "connection": connection("member"),
        "org_connection": connection("org"),
    })))
}

/// A removed connection: its id and account, for the event and Composio's delete.
pub(crate) struct Removed {
    id: Uuid,
    account: String,
    member: Option<MemberId>,
}

/// Deletes the matching connections and publishes `tool_connection.removed.v1` for active ones.
async fn remove_connections(
    tx: &mut Tx,
    app: &App,
    filter: &str,
    bind: Option<&str>,
) -> Result<Vec<Removed>, StoreError> {
    // Their triggers go first, in the same transaction, so no run starts from them.
    let gone_triggers = format!(
        "delete from tool_triggers t where t.tenant_id = current_setting('mandate.tenant', true) \
         and t.connection in (select id from tool_connections where tenant_id = t.tenant_id \
           and app = $1 and {filter}) returning t.id, t.composio_id"
    );
    let triggers: Vec<(Uuid, String)> = sqlx::query_as(sqlx::AssertSqlSafe(gone_triggers))
        .bind(app.as_str())
        .bind(bind)
        .fetch_all(&mut **tx)
        .await?;
    crate::api::triggers::forget(tx, app, &triggers).await?;
    let q = format!(
        "delete from tool_connections where tenant_id = current_setting('mandate.tenant', true) \
         and app = $1 and {filter} returning id, account, owner_id, status"
    );
    let rows = sqlx::query(sqlx::AssertSqlSafe(q))
        .bind(app.as_str())
        .bind(bind)
        .fetch_all(&mut **tx)
        .await?;
    let mut out = Vec::new();
    for r in rows {
        let member = r
            .get::<Option<String>, _>("owner_id")
            .map(|m| MemberId::parse(&m))
            .transpose()?;
        let removed = Removed {
            id: r.get("id"),
            account: r.get("account"),
            member,
        };
        if r.get::<String, _>("status") == "active" {
            events::publish(
                tx,
                Event::ToolConnectionRemoved {
                    connection: removed.id,
                    app: app.clone(),
                    member: removed.member.clone(),
                },
            )
            .await?;
        }
        out.push(removed);
    }
    Ok(out)
}

/// After commit: the accounts go at Composio too. A failure leaves an unused account there.
async fn delete_accounts(c: &Composio, removed: Vec<Removed>) {
    for r in removed {
        if let Err(e) = c.api.delete_account(&r.account).await {
            // ponytail: no retry; the account is unused here and can be removed at Composio.
            tracing::warn!(connection = %r.id, error = %e, "composio account not deleted");
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Enable {
    mode: Mode,
}

/// `PUT /v1/tools/apps/{app}`: enables the app, or changes its mode (which removes the
/// connections made the other way).
async fn enable(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
    Input(body): Input<Enable>,
) -> Result<Json<Value>, ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    admin(&mut tx, &session).await?;
    let before = access::app_mode(&mut tx, &app).await?;
    if before.is_none() {
        // Only an app Composio has and can connect without an OAuth app of ours.
        let t = c.api.toolkit(&app).await.map_err(upstream)?;
        if !t.is_some_and(|t| t.connectable) {
            return Err(ApiError::invalid_input());
        }
    }
    sqlx::query(
        "insert into tool_apps (tenant_id, app, mode, enabled_by) \
         values (current_setting('mandate.tenant'), $1, $2, $3) \
         on conflict (tenant_id, app) do update set mode = excluded.mode",
    )
    .bind(app.as_str())
    .bind(body.mode.as_str())
    .bind(session.member.as_str())
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    let mut removed = Vec::new();
    match before {
        None => {
            events::publish(
                &mut tx,
                Event::ToolAppEnabled {
                    app: app.clone(),
                    mode: body.mode,
                    actor: session.member.clone(),
                },
            )
            .await?;
        }
        Some(m) if m != body.mode => {
            removed =
                remove_connections(&mut tx, &app, "owner_kind = $2", Some(m.as_str())).await?;
            events::publish(
                &mut tx,
                Event::ToolAppUpdated {
                    app: app.clone(),
                    actor: session.member.clone(),
                },
            )
            .await?;
        }
        Some(_) => {}
    }
    tx.commit().await.map_err(store)?;
    delete_accounts(c, removed).await;
    Ok(Json(
        json!({ "app": app.as_str(), "mode": body.mode.as_str() }),
    ))
}

/// `DELETE /v1/tools/apps/{app}`: disables the app; its allow list and every connection go.
async fn disable(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
) -> Result<StatusCode, ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    admin(&mut tx, &session).await?;
    if access::app_mode(&mut tx, &app).await?.is_none() {
        return Err(ApiError::not_found());
    }
    // Every connection of the app: the filter's parameter is always null here.
    let removed = remove_connections(&mut tx, &app, "$2::text is null", None).await?;
    sqlx::query(
        "delete from tool_apps where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    events::publish(
        &mut tx,
        Event::ToolAppDisabled {
            app: app.clone(),
            actor: session.member.clone(),
        },
    )
    .await?;
    tx.commit().await.map_err(store)?;
    delete_accounts(c, removed).await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Allowed {
    tools: Vec<ToolId>,
}

/// `PUT /v1/tools/apps/{app}/allowed`: replaces the allow list. A destructive action, or one
/// not in the app's catalogue, is refused.
async fn set_allowed(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
    Input(body): Input<Allowed>,
) -> Result<Json<Value>, ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    let actions = c.actions(&app).await.map_err(upstream)?;
    let tools: HashSet<&str> = body.tools.iter().map(ToolId::as_str).collect();
    if tools.len() > actions.len() {
        return Err(ApiError::invalid_input());
    }
    for t in &tools {
        match actions.get(*t) {
            Some(a) if a.column != Column::Destructive => {}
            _ => return Err(ApiError::invalid_input()),
        }
    }
    let mut tx = s.store.begin(&session.tenant).await?;
    admin(&mut tx, &session).await?;
    if access::app_mode(&mut tx, &app).await?.is_none() {
        return Err(ApiError::not_found());
    }
    sqlx::query(
        "delete from tool_app_allowed where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    let list: Vec<String> = tools.iter().map(|t| (*t).to_owned()).collect();
    // What each action was when ticked, so a later re-tag never makes it a read (ORY-228).
    let reads: Vec<bool> = tools
        .iter()
        .map(|t| actions.get(*t).is_some_and(|a| a.column == Column::Read))
        .collect();
    sqlx::query(
        "insert into tool_app_allowed (tenant_id, app, tool, allowed_by, read) \
         select current_setting('mandate.tenant'), $1, t, $2, r \
         from unnest($3::text[], $4::bool[]) as x(t, r)",
    )
    .bind(app.as_str())
    .bind(session.member.as_str())
    .bind(&list)
    .bind(&reads)
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    // Ticking one by one leaves any preset, so the app no longer claims one (ORY-233).
    sqlx::query(
        "update tool_apps set access = 'custom' \
         where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    events::publish(
        &mut tx,
        Event::ToolAppUpdated {
            app: app.clone(),
            actor: session.member.clone(),
        },
    )
    .await?;
    tx.commit().await.map_err(store)?;
    let mut list = list;
    list.sort();
    Ok(Json(json!({ "allowed": list, "access": "custom" })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetAccess {
    access: access::Level,
}

/// `PUT /v1/tools/apps/{app}/access`: sets the app's preset (ORY-233) and replaces the allow
/// list with the actions it covers in the app's catalogue now.
async fn set_access(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
    Input(body): Input<SetAccess>,
) -> Result<Json<Value>, ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    // `custom` is what ticking one by one leaves, not a preset to choose.
    if body.access == access::Level::Custom {
        return Err(ApiError::invalid_input());
    }
    // Checked before the catalogue fetch, so a member cannot make the core fetch any app's.
    let mut tx = s.store.begin(&session.tenant).await?;
    admin(&mut tx, &session).await?;
    if access::app_mode(&mut tx, &app).await?.is_none() {
        return Err(ApiError::not_found());
    }
    tx.commit().await.map_err(store)?;
    let actions = c.actions(&app).await.map_err(upstream)?;
    // Sorted by id, with what each was when ticked, as `set_allowed` records it (ORY-228).
    let (list, reads): (Vec<String>, Vec<bool>) = actions
        .values()
        .filter(|a| body.access.ticks(a.column) && !crate::composio::named_destructive(&a.slug))
        .map(|a| (a.id.as_str().to_owned(), a.column == Column::Read))
        .unzip();
    let mut tx = s.store.begin(&session.tenant).await?;
    admin(&mut tx, &session).await?;
    if access::app_mode(&mut tx, &app).await?.is_none() {
        return Err(ApiError::not_found());
    }
    sqlx::query(
        "update tool_apps set access = $2 \
         where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .bind(body.access.as_str())
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    sqlx::query(
        "delete from tool_app_allowed where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    sqlx::query(
        "insert into tool_app_allowed (tenant_id, app, tool, allowed_by, read) \
         select current_setting('mandate.tenant'), $1, t, $2, r \
         from unnest($3::text[], $4::bool[]) as x(t, r)",
    )
    .bind(app.as_str())
    .bind(session.member.as_str())
    .bind(&list)
    .bind(&reads)
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    events::publish(
        &mut tx,
        Event::ToolAppUpdated {
            app: app.clone(),
            actor: session.member.clone(),
        },
    )
    .await?;
    tx.commit().await.map_err(store)?;
    Ok(Json(
        json!({ "access": body.access.as_str(), "allowed": list }),
    ))
}

/// True for a link on Composio's own hosts, over HTTPS.
fn link_ok(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|u| {
        u.scheme() == "https"
            && u.username().is_empty()
            && u.password().is_none()
            && u.host_str().is_some_and(|h| LINK_HOSTS.contains(&h))
    })
}

/// `POST /v1/tools/apps/{app}/connect`: a pending connection and Composio's link. In `member` mode
/// the viewer connects their own account; in `org` mode an admin connects the org's.
async fn connect(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let Some(mode) = access::app_mode(&mut tx, &app).await? else {
        return Err(ApiError::not_found());
    };
    let owner = match mode {
        Mode::Member => Some(session.member.clone()),
        Mode::Org => {
            admin(&mut tx, &session).await?;
            None
        }
    };
    tx.commit().await.map_err(store)?;
    let user = user_id(&session.tenant, owner.as_ref());
    let id = Uuid::new_v4();
    let callback = format!(
        "{}/?settings=tools&connection={id}",
        s.web_origin.trim_end_matches('/')
    );
    let auth_config = c.api.auth_config(&app).await.map_err(upstream)?;
    let link = c
        .api
        .link(&auth_config, &user, &callback)
        .await
        .map_err(upstream)?;
    if !link_ok(&link.redirect_url) {
        tracing::warn!("composio link on an unexpected host; refused");
        return Err(UPSTREAM);
    }
    let mut tx = s.store.begin(&session.tenant).await?;
    // One pending connection per owner and app: an earlier unfinished one gives way.
    let stale = remove_connections(
        &mut tx,
        &app,
        "status = 'pending' and owner_id is not distinct from $2",
        owner.as_ref().map(MemberId::as_str),
    )
    .await?;
    sqlx::query(
        "insert into tool_connections (tenant_id, id, app, owner_kind, owner_id, account, status, \
           created_by, expires_at) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, 'pending', $6, $7)",
    )
    .bind(id)
    .bind(app.as_str())
    .bind(mode.as_str())
    .bind(owner.as_ref().map(MemberId::as_str))
    .bind(&link.account)
    .bind(session.member.as_str())
    .bind(OffsetDateTime::now_utc() + PENDING_FOR)
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    tx.commit().await.map_err(store)?;
    delete_accounts(c, stale).await;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "connection": id.to_string(), "redirect_url": link.redirect_url })),
    ))
}

/// `POST /v1/tools/connections/{id}/confirm`: activates a pending connection once Composio says it
/// is this owner's and active; Composio's callback parameters are never trusted alone.
async fn confirm(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let c = composio(&s)?;
    let id = Uuid::parse_str(&id).map_err(|_| ApiError::not_found())?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let row = sqlx::query(
        "select app, owner_id, account, status, expires_at from tool_connections \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and created_by = $2",
    )
    .bind(id)
    .bind(session.member.as_str())
    .fetch_optional(&mut *tx)
    .await
    .map_err(store)?
    .ok_or(ApiError::not_found())?;
    tx.commit().await.map_err(store)?;
    let app = App::parse(&row.get::<String, _>("app")).map_err(store)?;
    if row.get::<String, _>("status") == "active" {
        return Ok(Json(
            json!({ "connection": id.to_string(), "status": "active" }),
        ));
    }
    let expires: Option<OffsetDateTime> = row.get("expires_at");
    if expires.is_none_or(|e| e <= OffsetDateTime::now_utc()) {
        return Err(ApiError::conflict(
            "This connection timed out. Connect again.",
        ));
    }
    let owner = row
        .get::<Option<String>, _>("owner_id")
        .map(|m| MemberId::parse(&m))
        .transpose()
        .map_err(store)?;
    let account: String = row.get("account");
    let user = user_id(&session.tenant, owner.as_ref());
    if !c
        .api
        .active(&account, &user, &app)
        .await
        .map_err(upstream)?
    {
        return Err(ApiError::conflict(
            "The app hasn't finished connecting yet.",
        ));
    }
    let mut tx = s.store.begin(&session.tenant).await?;
    // The owner's earlier active connection gives way to this one.
    let replaced = remove_connections(
        &mut tx,
        &app,
        "status = 'active' and owner_id is not distinct from $2",
        owner.as_ref().map(MemberId::as_str),
    )
    .await?;
    let done = sqlx::query(
        "update tool_connections set status = 'active', expires_at = null \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and status = 'pending'",
    )
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    if done.rows_affected() == 1 {
        events::publish(
            &mut tx,
            Event::ToolConnectionCreated {
                connection: id,
                app: app.clone(),
                member: owner,
            },
        )
        .await?;
    } else {
        // Removed meanwhile (disconnected, app disabled or its mode changed): nothing to activate.
        return Err(ApiError::not_found());
    }
    tx.commit().await.map_err(store)?;
    delete_accounts(c, replaced).await;
    Ok(Json(
        json!({ "connection": id.to_string(), "status": "active" }),
    ))
}

/// `DELETE /v1/tools/connections/{id}`: its member or an admin removes a member's connection; only
/// an admin removes the org's.
async fn disconnect(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let c = composio(&s)?;
    let id = Uuid::parse_str(&id).map_err(|_| ApiError::not_found())?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let row = sqlx::query(
        "select app, owner_id from tool_connections \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(store)?
    .ok_or(ApiError::not_found())?;
    let owner: Option<String> = row.get("owner_id");
    if owner.as_deref() != Some(session.member.as_str()) {
        admin(&mut tx, &session).await?;
    }
    let app = App::parse(&row.get::<String, _>("app")).map_err(store)?;
    let removed = remove_connections(&mut tx, &app, "id = $2::uuid", Some(&id.to_string())).await?;
    tx.commit().await.map_err(store)?;
    delete_accounts(c, removed).await;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_must_be_composio_https() {
        assert!(link_ok("https://connect.composio.dev/link/ln_abc"));
        assert!(link_ok("https://backend.composio.dev/api/v3/s/abc"));
        for bad in [
            "http://connect.composio.dev/link/x",
            "https://evil.example/link/x",
            "https://connect.composio.dev.evil.example/x",
            "https://user:pw@connect.composio.dev/x",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(!link_ok(bad), "{bad}");
        }
    }

    #[test]
    fn a_composio_status_never_reaches_the_browser() {
        let e = upstream(ComposioError::Status(401));
        assert_eq!(e.code(), "unavailable");
    }
}
