//! Composio triggers for the web app (docs/tools.md 18.8): admins tick an app's allowed trigger
//! types; members set triggers on their own connection, admins on the org's naming an agent.
//! Removing one ends it in the transaction; the instance at Composio is deleted after commit.
use crate::api::session::Session;
use crate::api::tools::{admin, composio, parse_app, store, upstream};
use crate::api::{ApiError, ApiState, Input};
use crate::composio::triggers::slug_ok;
use crate::composio::{App, Composio, Mode, access, user_id};
use crate::events::{self, Event};
use crate::ids::{AgentId, MemberId};
use crate::store::{StoreError, Tx};
use axum::Json;
use axum::extract::{Path, State};
use axum::routing::{patch, put};
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use std::collections::HashSet;
use std::sync::Arc;
use uuid::Uuid;

/// A trigger's config, as JSON, at most this long.
const MAX_CONFIG_BYTES: usize = 4096;

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route(
            "/v1/tools/apps/{app}/triggers",
            axum::routing::get(list).post(create),
        )
        .route("/v1/tools/apps/{app}/triggers/allowed", put(set_allowed))
        .route("/v1/tools/triggers/{id}", patch(set_state).delete(remove))
}

/// Publishes `tool_trigger.removed.v1` for triggers already deleted in `tx`. Their routes stay, so
/// a late event can still delete the instance at Composio.
pub async fn forget(tx: &mut Tx, app: &App, triggers: &[(Uuid, String)]) -> Result<(), StoreError> {
    for (id, _) in triggers {
        events::publish(
            tx,
            Event::ToolTriggerRemoved {
                trigger: *id,
                app: app.clone(),
            },
        )
        .await?;
    }
    Ok(())
}

/// After commit, best effort: a failure stops at the next event (the webhook deletes orphans).
async fn delete_at_composio(c: &Composio, triggers: &[(Uuid, String)]) {
    for (id, ti) in triggers {
        if let Err(e) = c.api.delete_trigger(ti).await {
            tracing::warn!(trigger = %id, error = %e, "composio trigger not deleted");
        }
    }
}

fn view(r: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": r.get::<Uuid, _>("id").to_string(),
        "type": r.get::<String, _>("trigger_slug"),
        "name": r.get::<String, _>("name"),
        "agent": r.get::<String, _>("agent"),
        "state": r.get::<String, _>("state"),
        "run_mode": r.get::<String, _>("run_mode"),
        "config": r.get::<sqlx::types::Json<Value>, _>("config").0,
        "shared": r.get::<String, _>("owner_kind") == "org",
        "created_by": r.get::<String, _>("created_by"),
    })
}

const TRIGGER_SQL: &str = "select t.id, t.trigger_slug, t.name, t.agent, t.state, t.run_mode, \
     t.config, t.created_by, c.owner_kind from tool_triggers t \
     join tool_connections c on c.tenant_id = t.tenant_id and c.id = t.connection \
     where t.tenant_id = current_setting('mandate.tenant', true)";

/// `GET /v1/tools/apps/{app}/triggers`: the app's trigger types (with whether admins allowed
/// each) and the triggers the viewer may see: their own, and every one for an admin.
async fn list(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    let types = c.api.trigger_types(&app).await.map_err(upstream)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let is_admin = crate::api::org::is_admin(&mut tx, &session).await?;
    let allowed: HashSet<String> = sqlx::query_scalar(
        "select trigger_slug from tool_app_triggers \
         where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .fetch_all(&mut *tx)
    .await
    .map_err(store)?
    .into_iter()
    .collect();
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "{TRIGGER_SQL} and t.app = $1 and ($2 or t.created_by = $3) order by t.created_at"
    )))
    .bind(app.as_str())
    .bind(is_admin)
    .bind(session.member.as_str())
    .fetch_all(&mut *tx)
    .await
    .map_err(store)?;
    tx.commit().await.map_err(store)?;
    let types: Vec<Value> = types
        .iter()
        .map(|t| {
            json!({
                "slug": t.slug,
                "name": t.name,
                "description": t.description,
                "config": t.config,
                "allowed": allowed.contains(&t.slug),
            })
        })
        .collect();
    let triggers: Vec<Value> = rows.iter().map(view).collect();
    Ok(Json(json!({ "types": types, "triggers": triggers })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Allowed {
    types: Vec<String>,
}

/// `PUT /v1/tools/apps/{app}/triggers/allowed`: replaces the allowed types; triggers of a type
/// no longer allowed are removed.
async fn set_allowed(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
    Input(body): Input<Allowed>,
) -> Result<Json<Value>, ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    let wanted: HashSet<String> = body.types.into_iter().collect();
    if wanted.iter().any(|t| !slug_ok(&app, t)) {
        return Err(ApiError::invalid_input());
    }
    let known: HashSet<String> = c
        .api
        .trigger_types(&app)
        .await
        .map_err(upstream)?
        .into_iter()
        .map(|t| t.slug)
        .collect();
    if !wanted.is_subset(&known) {
        return Err(ApiError::invalid_input());
    }
    let mut tx = s.store.begin(&session.tenant).await?;
    admin(&mut tx, &session).await?;
    if access::app_mode(&mut tx, &app).await?.is_none() {
        return Err(ApiError::not_found());
    }
    let list: Vec<String> = wanted.into_iter().collect();
    sqlx::query(
        "delete from tool_app_triggers where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    sqlx::query(
        "insert into tool_app_triggers (tenant_id, app, trigger_slug, allowed_by) \
         select current_setting('mandate.tenant'), $1, t, $2 from unnest($3::text[]) as t",
    )
    .bind(app.as_str())
    .bind(session.member.as_str())
    .bind(&list)
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    let gone: Vec<(Uuid, String)> = sqlx::query_as(
        "delete from tool_triggers where tenant_id = current_setting('mandate.tenant', true) \
         and app = $1 and not (trigger_slug = any($2)) returning id, composio_id",
    )
    .bind(app.as_str())
    .bind(&list)
    .fetch_all(&mut *tx)
    .await
    .map_err(store)?;
    forget(&mut tx, &app, &gone).await?;
    events::publish(
        &mut tx,
        Event::ToolAppUpdated {
            app: app.clone(),
            actor: session.member.clone(),
        },
    )
    .await?;
    tx.commit().await.map_err(store)?;
    delete_at_composio(c, &gone).await;
    let mut list = list;
    list.sort();
    Ok(Json(json!({ "allowed": list })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewTrigger {
    #[serde(rename = "type")]
    slug: String,
    #[serde(default)]
    config: serde_json::Map<String, Value>,
    /// The agent an org connection's trigger starts; refused for a member's own.
    #[serde(default)]
    agent: Option<AgentId>,
}

/// The viewer's own enabled personal agent, the one their trigger starts.
async fn own_agent(tx: &mut Tx, member: &MemberId) -> Result<Option<AgentId>, StoreError> {
    let a: Option<String> = sqlx::query_scalar(
        "select id from agents where tenant_id = current_setting('mandate.tenant', true) \
         and kind = 'personal' and owner_member = $1 and not disabled",
    )
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    a.map(|a| AgentId::parse(&a))
        .transpose()
        .map_err(Into::into)
}

/// `POST /v1/tools/apps/{app}/triggers`: sets a trigger. In `member` mode on the viewer's own
/// connection, starting their own agent; in `org` mode an admin's, naming its agent.
async fn create(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(app): Path<String>,
    Input(body): Input<NewTrigger>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let c = composio(&s)?;
    let app = parse_app(&app)?;
    let config = Value::Object(body.config);
    if !slug_ok(&app, &body.slug) || config.to_string().len() > MAX_CONFIG_BYTES {
        return Err(ApiError::invalid_input());
    }
    let mut tx = s.store.begin(&session.tenant).await?;
    let Some(mode) = access::app_mode(&mut tx, &app).await? else {
        return Err(ApiError::not_found());
    };
    let allowed: bool = sqlx::query_scalar(
        "select exists (select 1 from tool_app_triggers where tenant_id = current_setting('mandate.tenant', true) \
         and app = $1 and trigger_slug = $2)",
    )
    .bind(app.as_str())
    .bind(&body.slug)
    .fetch_one(&mut *tx)
    .await
    .map_err(store)?;
    if !allowed {
        return Err(ApiError::invalid_input());
    }
    let (owner, agent) = match mode {
        Mode::Member => {
            if body.agent.is_some() {
                return Err(ApiError::invalid_input());
            }
            let Some(agent) = own_agent(&mut tx, &session.member).await? else {
                return Err(ApiError::conflict("You have no agent to start yet."));
            };
            (Some(session.member.clone()), agent)
        }
        Mode::Org => {
            admin(&mut tx, &session).await?;
            let Some(agent) = body.agent else {
                return Err(ApiError::invalid_input());
            };
            let live: bool = sqlx::query_scalar(
                "select exists (select 1 from agents where tenant_id = current_setting('mandate.tenant', true) \
                 and id = $1 and not disabled)",
            )
            .bind(agent.as_str())
            .fetch_one(&mut *tx)
            .await
            .map_err(store)?;
            // The admin must be able to use the agent themselves, or its runs would fail later.
            if !live || !crate::store::may_use_agent(&mut tx, &session.member, &agent).await? {
                return Err(ApiError::invalid_input());
            }
            (None, agent)
        }
    };
    let conn: Option<(Uuid, String)> = sqlx::query_as(
        "select id, account from tool_connections where tenant_id = current_setting('mandate.tenant', true) \
         and app = $1 and status = 'active' and owner_kind = $2 and owner_id is not distinct from $3",
    )
    .bind(app.as_str())
    .bind(mode.as_str())
    .bind(owner.as_ref().map(MemberId::as_str))
    .fetch_optional(&mut *tx)
    .await
    .map_err(store)?;
    tx.commit().await.map_err(store)?;
    let Some((connection, account)) = conn else {
        return Err(ApiError::conflict("Connect the app first."));
    };
    let name = c
        .api
        .trigger_types(&app)
        .await
        .map_err(upstream)?
        .into_iter()
        .find(|t| t.slug == body.slug)
        .map(|t| crate::composio::triggers::clean_name(&t.name))
        .ok_or(ApiError::invalid_input())?;
    let user = user_id(&session.tenant, owner.as_ref());
    let ti = c
        .api
        .upsert_trigger(&body.slug, &account, &user, &config)
        .await
        .map_err(|e| match e.status() {
            // Composio checks the config against the type's schema.
            Some(400 | 422) => ApiError::invalid_input(),
            _ => upstream(e),
        })?;
    let id = Uuid::new_v4();
    let mut tx = s.store.begin(&session.tenant).await?;
    // Composio returns the existing instance for the same trigger: it is already set here.
    let exists: bool = sqlx::query_scalar(
        "select exists (select 1 from tool_triggers where tenant_id = current_setting('mandate.tenant', true) \
         and composio_id = $1)",
    )
    .bind(&ti)
    .fetch_one(&mut *tx)
    .await
    .map_err(store)?;
    if exists {
        return Err(ApiError::conflict("That trigger is already set."));
    }
    let inserted = async {
        sqlx::query(
            "insert into tool_triggers (tenant_id, id, app, trigger_slug, name, connection, agent, \
               composio_id, config, state, created_by) \
             values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, $7, $8, 'active', $9)",
        )
        .bind(id)
        .bind(app.as_str())
        .bind(&body.slug)
        .bind(&name)
        .bind(connection)
        .bind(agent.as_str())
        .bind(&ti)
        .bind(sqlx::types::Json(&config))
        .bind(session.member.as_str())
        .execute(&mut *tx)
        .await?;
        // A route left by an earlier trigger with this id gives way: routes are only ever
        // added and removed, never rewritten.
        sqlx::query("delete from tool_trigger_routes where composio_id = $1")
            .bind(&ti)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "insert into tool_trigger_routes (composio_id, tenant_id, trigger) \
             values ($1, current_setting('mandate.tenant'), $2)",
        )
        .bind(&ti)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        events::publish(
            &mut tx,
            Event::ToolTriggerCreated {
                trigger: id,
                app: app.clone(),
            },
        )
        .await?;
        let r = sqlx::query(sqlx::AssertSqlSafe(format!("{TRIGGER_SQL} and t.id = $1")))
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
        let v = view(&r);
        tx.commit().await?;
        Ok::<_, StoreError>(v)
    }
    .await;
    match inserted {
        Ok(v) => Ok((StatusCode::CREATED, Json(v))),
        Err(e) => {
            // Not recorded here, so it must not fire at Composio either.
            delete_at_composio(c, &[(id, ti)]).await;
            Err(store(e))
        }
    }
}

/// The trigger if the viewer may change it: who set it, or an admin.
async fn mine(tx: &mut Tx, s: &Session, id: Uuid) -> Result<(App, String), ApiError> {
    let row: Option<(String, String, String)> = sqlx::query_as(
        "select app, composio_id, created_by from tool_triggers \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await
    .map_err(store)?;
    let Some((app, ti, by)) = row else {
        return Err(ApiError::not_found());
    };
    if by != s.member.as_str() {
        admin(tx, s).await?;
    }
    Ok((App::parse(&app).map_err(store)?, ti))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetState {
    state: State2,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum State2 {
    Active,
    Paused,
}

/// `PATCH /v1/tools/triggers/{id}`: pauses or resumes a trigger, at Composio and here.
async fn set_state(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
    Input(body): Input<SetState>,
) -> Result<StatusCode, ApiError> {
    let c = composio(&s)?;
    let id = Uuid::parse_str(&id).map_err(|_| ApiError::not_found())?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let (_, ti) = mine(&mut tx, &session, id).await?;
    tx.commit().await.map_err(store)?;
    let on = body.state == State2::Active;
    c.api.set_trigger_enabled(&ti, on).await.map_err(upstream)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    sqlx::query(
        "update tool_triggers set state = $2 where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .bind(if on { "active" } else { "paused" })
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    tx.commit().await.map_err(store)?;
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /v1/tools/triggers/{id}`: who set it or an admin removes it; no run starts from it
/// after this commit.
async fn remove(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let c = composio(&s)?;
    let id = Uuid::parse_str(&id).map_err(|_| ApiError::not_found())?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let (app, ti) = mine(&mut tx, &session, id).await?;
    sqlx::query(
        "delete from tool_triggers where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(store)?;
    let gone = vec![(id, ti)];
    forget(&mut tx, &app, &gone).await?;
    tx.commit().await.map_err(store)?;
    delete_at_composio(c, &gone).await;
    Ok(StatusCode::NO_CONTENT)
}
