//! Agents a member may use: their personal operator and their teams' bots. An agent's owner, or
//! an org owner or admin, renames it (ORY-176) and picks the character it is drawn as (ORY-234).
//! Each shows its live state and current task (ORY-241).
use crate::agent_state::BUSY;
use crate::api::conversations::READER;
use crate::api::org::{is_admin, person};
use crate::api::session::Session;
use crate::api::teams::invisible;
use crate::api::{ApiError, ApiState, Input, ratelimit};
use crate::events::{self, Actor, AgentChange, Event};
use crate::gate::args_hash;
use crate::ids::{AgentId, MemberId, ToolId};
use crate::store::{self, AuditEntry, StoreError, Tx};
use axum::Json;
use axum::extract::{Path, State};
use axum::routing::{get, patch};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use std::collections::HashMap;
use std::sync::Arc;
use time::OffsetDateTime;

/// Columns for `agent_view`, from agents `g` joined with `AGENT_JOINS`.
pub(crate) const AGENT_COLS: &str = "g.id as g_id, g.name as g_name, g.kind as g_kind, \
     g.owner_member as g_om, om.name as g_om_name, om.email as g_om_email, \
     g.owner_team as g_ot, ot.name as g_ot_name, g.disabled as g_disabled, \
     g.description as g_description, g.disabled_reason as g_reason, g.avatar as g_avatar";
pub(crate) const AGENT_JOINS: &str = "left join members om on om.tenant_id = g.tenant_id and om.id = g.owner_member \
     left join teams ot on ot.tenant_id = g.tenant_id and ot.id = g.owner_team";

/// What an agent nobody has named is called (owner's call, 2026-12-01).
pub(crate) const DEFAULT_NAME: &str = "Atlas";
/// What `ensure_personal_agent` names a new operator: a placeholder nobody chose.
// ponytail: someone who names their agent exactly this sees "Atlas"; rows can't be backfilled (RLS).
pub(crate) const PLACEHOLDER_NAME: &str = "Personal agent";
/// An agent name's longest, in characters.
const MAX_NAME_CHARS: usize = 40;
/// Renames and avatar picks per caller per minute.
const RENAMES_PER_MINUTE: i32 = 20;
/// The characters an agent may be drawn as: the folders of `assets/agent-avatars` (mandate#179).
const AVATARS: [&str; 30] = [
    "sleepy-moon",
    "star-kid",
    "moon-mech",
    "planet-pal",
    "astro-kitty",
    "comet-kid",
    "lunar-owl",
    "star-jelly",
    "moon-bunny",
    "night-lantern",
    "nebula-ghost",
    "star-whale",
    "rocket",
    "moon-fox",
    "cosmic-bee",
    "moon-frog",
    "ufo-pal",
    "stargazer-penguin",
    "cloud-moon",
    "astro-duck",
    "meteor-rock",
    "star-dino",
    "eclipse",
    "star-sprout",
    "comet-snail",
    "satellite",
    "moon-mochi",
    "night-bear",
    "star-octopus",
    "moon-moth",
];

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/agents", get(list))
        .route("/v1/agents/{id}", patch(update))
}

/// The name to show for a stored one: `DEFAULT_NAME` until someone names the agent, never its id.
pub(crate) fn display_name(stored: Option<String>) -> String {
    stored
        .filter(|n| !n.trim().is_empty() && n != PLACEHOLDER_NAME)
        .unwrap_or_else(|| DEFAULT_NAME.to_owned())
}

/// `GET /v1/agents`: the agents the caller may use, disabled ones marked so; a removed team bot is
/// gone.
async fn list(State(s): State<Arc<ApiState>>, session: Session) -> Result<Json<Value>, ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {AGENT_COLS} from agents g {AGENT_JOINS} \
         where g.tenant_id = current_setting('mandate.tenant', true) \
         and g.disabled_reason is distinct from 'removed' \
         and (g.owner_member = $1 or exists (select 1 from team_members tm \
           where tm.tenant_id = g.tenant_id and tm.team_id = g.owner_team and tm.member_id = $1)) \
         order by g.kind, g.id"
    )))
    .bind(session.member.as_str())
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let mut items = rows
        .iter()
        .map(|r| agent_view(r, ""))
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    let ids: Vec<String> = items
        .iter()
        .filter_map(|v| v["id"].as_str().map(str::to_owned))
        .collect();
    let mut now = live(&mut tx, &ids, &session.member).await?;
    tx.commit().await.map_err(StoreError::from)?;
    for v in &mut items {
        let (state, task) = v["id"]
            .as_str()
            .and_then(|id| now.remove(id))
            .unwrap_or_else(|| (IDLE.to_owned(), Value::Null));
        v["state"] = json!(state);
        v["task"] = task;
    }
    Ok(Json(json!({ "items": items })))
}

const IDLE: &str = "idle";

/// An agent's id, whether it is paused, and its busy chat's state, id and title (when readable).
type LiveRow = (
    String,
    bool,
    Option<String>,
    Option<uuid::Uuid>,
    Option<String>,
);

/// Each agent's live state and current task (ORY-241), as `viewer` sees them. The state is
/// `paused` for a paused team bot, else `working` or `waiting` from its busiest open chat, else
/// `idle`. The task is the busiest open chat the viewer may read (`READER`), else null: someone
/// who may not see the work sees only the state, and a team bot busy with someone else's chat
/// still shows the viewer's own.
// ponytail: no run reports step progress (n of m) yet, so a task carries none (ORY-263).
pub(crate) async fn live(
    tx: &mut Tx,
    agents: &[String],
    viewer: &MemberId,
) -> Result<HashMap<String, (String, Value)>, StoreError> {
    // `b` sets the state from all open chats; `r` the task from those the viewer reads. `$2` is
    // the viewer and `c` the chat, as `READER` expects.
    let rows: Vec<LiveRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "select a.id, coalesce(g.disabled_reason = 'paused', false), b.state, r.id, r.title \
             from unnest($1::text[]) a(id) \
             left join agents g on g.tenant_id = current_setting('mandate.tenant', true) and g.id = a.id \
             left join lateral (select c.state from conversations c \
               where c.tenant_id = current_setting('mandate.tenant', true) and c.agent = a.id \
               and {BUSY}) b on true \
             left join lateral (select c.id, c.title from conversations c \
               where c.tenant_id = current_setting('mandate.tenant', true) and c.agent = a.id \
               and {READER} and {BUSY}) r on true"
        )))
        .bind(agents)
        .bind(viewer.as_str())
        .fetch_all(&mut **tx)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(id, paused, state, chat, title)| {
            let state = match (paused, state) {
                (true, _) => "paused".to_owned(),
                (false, Some(s)) => s,
                (false, None) => IDLE.to_owned(),
            };
            let task = match (chat, title) {
                (Some(c), Some(t)) => json!({ "conversation": c, "title": t }),
                _ => Value::Null,
            };
            (id, (state, task))
        })
        .collect())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    name: Option<String>,
    avatar: Option<String>,
}

/// One of `AVATARS`, else `invalid_input`.
fn avatar(raw: &str) -> Result<&'static str, ApiError> {
    AVATARS
        .iter()
        .find(|a| **a == raw)
        .copied()
        .ok_or_else(ApiError::invalid_input)
}

/// Whitespace collapsed; 1 to 40 characters with no control or invisible format characters, else
/// `invalid_input`.
pub(crate) fn agent_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let n = name.chars().count();
    if n == 0 || n > MAX_NAME_CHARS || name.chars().any(|c| c.is_control() || invisible(c)) {
        return Err(ApiError::invalid_input());
    }
    Ok(name)
}

/// `PATCH /v1/agents/{id}`: `name`, `avatar` or both; 200 with the agent. The owner changes their
/// personal agent; org owners and admins change any agent; anyone else gets 403. Another org's
/// agent, or a removed team bot, is not found.
#[tracing::instrument(name = "agents.update", skip_all, fields(member = %session.member, agent = tracing::field::Empty))]
async fn update(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
    Input(body): Input<Update>,
) -> Result<Json<Value>, ApiError> {
    let id = AgentId::parse(&id).map_err(|_| ApiError::not_found())?;
    tracing::Span::current().record("agent", id.as_str());
    if body.name.is_none() && body.avatar.is_none() {
        return Err(ApiError::invalid_input());
    }
    let name = body.name.as_deref().map(agent_name).transpose()?;
    let avatar = body.avatar.as_deref().map(avatar).transpose()?;
    let key = format!("agent-rename:{}:{}", session.tenant, session.member);
    if let Some(secs) = ratelimit::hit(
        &s.store,
        &key,
        RENAMES_PER_MINUTE,
        OffsetDateTime::now_utc(),
    )
    .await?
    {
        return Err(ApiError::rate_limited(secs));
    }
    let mut tx = s.store.begin(&session.tenant).await?;
    // Locked, so concurrent renames of one agent never interleave their audit rows and events.
    let owner: Option<Option<String>> = sqlx::query_scalar(
        // A removed team bot is gone (ORY-193), so it is never renamed again.
        "select owner_member from agents where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 and disabled_reason is distinct from 'removed' for update",
    )
    .bind(id.as_str())
    .fetch_optional(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let Some(owner) = owner else {
        return Err(ApiError::not_found());
    };
    // Who may is read now, in this transaction, never from the session.
    if owner.as_deref() != Some(session.member.as_str()) && !is_admin(&mut tx, &session).await? {
        return Err(ApiError::forbidden());
    }
    if let Some(name) = &name {
        let changed = sqlx::query(
            "update agents set name = $2 where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1 and name is distinct from $2",
        )
        .bind(id.as_str())
        .bind(name)
        .execute(&mut *tx)
        .await
        .map_err(StoreError::from)?
        .rows_affected()
            > 0;
        if changed {
            let args = json!({ "name": name });
            audit(
                &mut tx,
                &id,
                &session,
                "agent.rename",
                "agent_renamed",
                &args,
            )
            .await?;
            let actor = Actor::Member(session.member.clone());
            let event = Event::AgentRenamed {
                agent: id.clone(),
                actor,
            };
            events::publish(&mut tx, event).await?;
        }
    }
    if let Some(avatar) = avatar {
        let changed = sqlx::query(
            "update agents set avatar = $2 where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1 and avatar is distinct from $2",
        )
        .bind(id.as_str())
        .bind(avatar)
        .execute(&mut *tx)
        .await
        .map_err(StoreError::from)?
        .rows_affected()
            > 0;
        if changed {
            let args = json!({ "avatar": avatar });
            audit(
                &mut tx,
                &id,
                &session,
                "agent.avatar",
                "agent_avatar_set",
                &args,
            )
            .await?;
            let event = Event::AgentUpdated {
                agent: id.clone(),
                change: AgentChange::Avatar,
                actor: Actor::Member(session.member.clone()),
            };
            events::publish(&mut tx, event).await?;
        }
    }
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select {AGENT_COLS} from agents g {AGENT_JOINS} \
         where g.tenant_id = current_setting('mandate.tenant', true) and g.id = $1"
    )))
    .bind(id.as_str())
    .fetch_one(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let v = agent_view(&row, id.as_str()).map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(v))
}

/// A change's audit row, in its transaction; its value only by hash, as the guard keeps text.
async fn audit(
    tx: &mut Tx,
    agent: &AgentId,
    session: &Session,
    tool: &str,
    decision: &str,
    args: &Value,
) -> Result<(), StoreError> {
    let entry = AuditEntry {
        agent: agent.clone(),
        member: session.member.clone(),
        tool: ToolId::parse(tool)?,
        args_hash: args_hash(args),
        // Not a call's decision, so Activity's feed leaves it out.
        decision: decision.into(),
        reason: None,
        approval_id: None,
        approved_by: None,
    };
    store::audit(tx, &entry).await
}

/// `Agent`; `id` stands in when the agent row is gone, shown as disabled. `paused` is a team bot
/// its admins paused, which they may resume; any other disabled agent is not paused.
pub(crate) fn agent_view(r: &PgRow, id: &str) -> Result<Value, sqlx::Error> {
    let Some(gid) = r.try_get::<Option<String>, _>("g_id")? else {
        return Ok(json!({
            "id": id, "name": id, "kind": null, "owner": null, "enabled": false,
            "description": null, "paused": false, "avatar": null,
        }));
    };
    let owner = match r.try_get::<Option<String>, _>("g_om")? {
        Some(m) => person(&m, r.try_get("g_om_name")?, r.try_get("g_om_email")?),
        None => match r.try_get::<Option<String>, _>("g_ot")? {
            Some(t) => {
                let name: Option<String> = r.try_get("g_ot_name")?;
                json!({ "id": t, "name": name.unwrap_or_else(|| t.clone()) })
            }
            None => Value::Null,
        },
    };
    Ok(json!({
        "id": gid,
        "name": display_name(r.try_get("g_name")?),
        "kind": r.try_get::<String, _>("g_kind")?,
        "owner": owner,
        "enabled": !r.try_get::<bool, _>("g_disabled")?,
        "description": r.try_get::<Option<String>, _>("g_description")?,
        "paused": r.try_get::<Option<String>, _>("g_reason")?.as_deref() == Some("paused"),
        // Null until someone picks one; the web then draws a default from the id.
        "avatar": r.try_get::<Option<String>, _>("g_avatar")?,
    }))
}

#[cfg(test)]
mod tests {
    use super::{AVATARS, agent_name, avatar, display_name};

    #[test]
    fn an_unnamed_agent_is_atlas_never_its_id() {
        assert_eq!(display_name(None), "Atlas");
        assert_eq!(display_name(Some("  ".into())), "Atlas");
        assert_eq!(display_name(Some("Personal agent".into())), "Atlas");
        assert_eq!(display_name(Some("Juno".into())), "Juno");
    }

    #[test]
    fn names_are_1_to_40_visible_characters() {
        assert_eq!(agent_name("  Juno \t Prime ").unwrap(), "Juno Prime");
        assert_eq!(agent_name(&"é".repeat(40)).unwrap(), "é".repeat(40));
        for bad in [
            "".to_owned(),
            " \n ".to_owned(),
            "a".repeat(41),
            "bell\u{7}".into(),
            "evil\u{202e}gnp".into(),
            "zero\u{200b}width".into(),
        ] {
            assert!(agent_name(&bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn an_avatar_is_one_of_the_characters() {
        assert_eq!(avatar("lunar-owl").unwrap(), "lunar-owl");
        for good in AVATARS {
            assert!(avatar(good).is_ok(), "{good}");
        }
        for bad in ["", "Lunar-Owl", "lunar-owl ", "../idle", "owl"] {
            assert!(avatar(bad).is_err(), "{bad:?}");
        }
    }
}
