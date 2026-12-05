//! Teams (ORY-93 step 4). Anyone in the org reads them. Org owners and admins create and delete
//! teams made in Mandate and manage every team; a team admin manages their own: its name, its
//! members, and its admins and approvers. A directory team's name and members are the
//! directory's (409 here); its admins, approvers and approvals rule are Mandate's.
use crate::api::agents;
use crate::api::conversations::{PAGE, READER, conversation_json};
use crate::api::org::{is_admin, person};
use crate::api::session::Session;
use crate::api::{ApiError, ApiState, Input, ratelimit};
use crate::events::{Actor, TeamSource};
use crate::ids::{AgentId, MemberId, TeamId};
use crate::store::{StoreError, Tx};
use crate::teams::{self, Approvals, Team, TeamError, TeamRole};
use axum::Json;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Path, Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use time::OffsetDateTime;
use uuid::Uuid;

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new()
        .route("/v1/org/teams", get(list).post(create))
        .route(
            "/v1/org/teams/{id}",
            get(detail).patch(update).delete(delete),
        )
        .route("/v1/org/teams/{id}/members", post(add_member))
        .route("/v1/org/teams/{id}/conversations", get(conversations))
        .route(
            "/v1/org/teams/{id}/members/{member}",
            patch(set_member).delete(remove_member),
        )
}

/// Team changes per caller per minute.
const CHANGES_PER_MINUTE: i32 = 60;
/// A team name's longest, in characters.
const MAX_NAME_CHARS: usize = 64;

const DIRECTORY: ApiError =
    ApiError::conflict("This team is managed by your directory; change it there.");
const NAME_TAKEN: ApiError = ApiError::conflict("Another team already has this name.");

/// Whitespace collapsed; 1 to 64 characters with no control or invisible format characters, else
/// `invalid_input`.
fn team_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let n = name.chars().count();
    if n == 0 || n > MAX_NAME_CHARS || name.chars().any(|c| c.is_control() || invisible(c)) {
        return Err(ApiError::invalid_input());
    }
    Ok(name)
}

/// Format characters (Unicode Cf) that reorder or hide text, so a name could render reversed or
/// as another team's: bidi controls, zero-width characters, the byte-order mark and tags.
// ponytail: the invisible Cf characters listed by hand, not all of Cf (no general-category crate).
pub(crate) fn invisible(c: char) -> bool {
    matches!(c,
        '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e007f}')
}

pub(crate) fn team_id(id: &str) -> Result<TeamId, ApiError> {
    TeamId::parse(id).map_err(|_| ApiError::not_found())
}

fn team_error(e: TeamError) -> ApiError {
    match e {
        TeamError::NameTaken => NAME_TAKEN,
        TeamError::NoMember => ApiError::not_found(),
        TeamError::Store(e) => e.into(),
    }
}

pub(crate) async fn limited(s: &ApiState, session: &Session) -> Result<(), ApiError> {
    let key = format!("team-change:{}:{}", session.tenant, session.member);
    let now = OffsetDateTime::now_utc();
    match ratelimit::hit(&s.store, &key, CHANGES_PER_MINUTE, now).await? {
        Some(secs) => Err(ApiError::rate_limited(secs)),
        None => Ok(()),
    }
}

/// What the caller may do to a team, read now in the transaction (never from the session).
pub(crate) struct Rights {
    org_admin: bool,
    team_admin: bool,
}

impl Rights {
    fn manage(&self) -> bool {
        self.org_admin || self.team_admin
    }
}

async fn rights(tx: &mut Tx, session: &Session, team: &TeamId) -> Result<Rights, StoreError> {
    Ok(Rights {
        org_admin: is_admin(tx, session).await?,
        team_admin: teams::role_in(tx, team, &session.member).await? == Some(TeamRole::Admin),
    })
}

/// The team, locked, and the caller's rights to it: 404 if it is not in this tenant, 403 if the
/// caller may not manage it.
pub(crate) async fn managed(
    tx: &mut Tx,
    session: &Session,
    id: &TeamId,
) -> Result<(Team, Rights), ApiError> {
    let team = teams::lock(tx, id).await?.ok_or_else(ApiError::not_found)?;
    let rights = rights(tx, session, id).await?;
    if !rights.manage() {
        return Err(ApiError::forbidden());
    }
    Ok((team, rights))
}

fn actor(session: &Session) -> Actor {
    Actor::Member(session.member.clone())
}

/// `GET /v1/org/teams`: every team in the org, in id order, with whether the caller is its admin
/// and may manage it.
async fn list(State(s): State<Arc<ApiState>>, session: Session) -> Result<Json<Value>, ApiError> {
    let mut tx = s.store.begin(&session.tenant).await?;
    let org_admin = is_admin(&mut tx, &session).await?;
    let rows: Vec<(String, Option<String>, String, String, i64, bool)> = sqlx::query_as(
        "select t.id, t.name, t.source, t.approvals, \
           (select count(*) from team_members tm where tm.tenant_id = t.tenant_id and tm.team_id = t.id), \
           exists (select 1 from team_members tm where tm.tenant_id = t.tenant_id and tm.team_id = t.id \
             and tm.member_id = $1 and tm.role = 'admin') \
         from teams t where t.tenant_id = current_setting('mandate.tenant', true) order by t.id",
    )
    .bind(session.member.as_str())
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, source, approvals, n, team_admin)| {
            json!({
                "id": id, "name": name.unwrap_or_else(|| id.clone()), "source": source,
                "members": n, "approvals": approvals, "is_admin": team_admin,
                "can_manage": org_admin || team_admin,
            })
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

/// One team member as the routes show them: a `Person` with their team role and approver flag.
fn member_view(
    id: &str,
    name: Option<String>,
    email: Option<String>,
    role: &str,
    approver: bool,
) -> Value {
    let mut v = person(id, name, email);
    v["role"] = json!(TeamRole::from_stored(role).as_str());
    v["approver"] = json!(approver);
    v
}

type MemberRow = (String, Option<String>, Option<String>, String, bool);

const MEMBER_SQL: &str = "select m.id, m.name, m.email, tm.role, tm.approver from team_members tm \
     join members m on m.tenant_id = tm.tenant_id and m.id = tm.member_id \
     where tm.tenant_id = current_setting('mandate.tenant', true) and tm.team_id = $1";

async fn one_member(tx: &mut Tx, team: &TeamId, member: &MemberId) -> Result<Value, ApiError> {
    let r: Option<MemberRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "{MEMBER_SQL} and tm.member_id = $2"
    )))
    .bind(team.as_str())
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    let (id, name, email, role, approver) = r.ok_or_else(ApiError::not_found)?;
    Ok(member_view(&id, name, email, &role, approver))
}

/// The team with its members, as the caller sees it.
async fn detail_view(tx: &mut Tx, session: &Session, id: &TeamId) -> Result<Value, ApiError> {
    // Re-read, not the locked copy: the caller may have just changed it.
    let team = teams::lock(tx, id).await?.ok_or_else(ApiError::not_found)?;
    let rights = rights(tx, session, id).await?;
    let rows: Vec<MemberRow> =
        sqlx::query_as(sqlx::AssertSqlSafe(format!("{MEMBER_SQL} order by m.id")))
            .bind(id.as_str())
            .fetch_all(&mut **tx)
            .await
            .map_err(StoreError::from)?;
    let mut members: Vec<Value> = rows
        .into_iter()
        .map(|(id, name, email, role, approver)| member_view(&id, name, email, &role, approver))
        .collect();
    personal_agents(tx, session, &mut members).await?;
    Ok(json!({
        "id": team.id, "name": team.name.unwrap_or_else(|| team.id.to_string()),
        "source": team.source.as_str(), "approvals": team.approvals.as_str(),
        "bots_answer_org": teams::bots_answer_org(tx, id).await?,
        "local_ai_apps": teams::local_ai_apps(tx, id).await?,
        "is_admin": rights.team_admin, "can_manage": rights.manage(), "members": members,
    }))
}

/// Sets each member's `agent` (ORY-241): their personal agent's id, name, avatar, live state and task as
/// the caller sees them (`agents::live`), or null when they have none.
async fn personal_agents(
    tx: &mut Tx,
    session: &Session,
    members: &mut [Value],
) -> Result<(), StoreError> {
    let ids: Vec<String> = members
        .iter()
        .filter_map(|m| m["id"].as_str().map(str::to_owned))
        .collect();
    // One per member: `ensure_personal_agent` makes at most one; the lowest id if ever more.
    let rows: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        "select distinct on (owner_member) owner_member, id, name, avatar from agents \
         where tenant_id = current_setting('mandate.tenant', true) and kind = 'personal' \
         and owner_member = any($1) and not disabled order by owner_member, id",
    )
    .bind(&ids)
    .fetch_all(&mut **tx)
    .await?;
    let agents: Vec<String> = rows.iter().map(|(_, a, _, _)| a.clone()).collect();
    let mut now = agents::live(tx, &agents, &session.member).await?;
    let mut by_owner: HashMap<String, Value> = HashMap::new();
    for (owner, id, name, avatar) in rows {
        let (state, task) = now
            .remove(&id)
            .unwrap_or_else(|| ("idle".into(), Value::Null));
        let v = json!({
            "id": id, "name": agents::display_name(name), "avatar": avatar,
            "state": state, "task": task,
        });
        by_owner.insert(owner, v);
    }
    for m in members {
        let agent = m["id"].as_str().and_then(|id| by_owner.remove(id));
        m["agent"] = agent.unwrap_or(Value::Null);
    }
    Ok(())
}

/// `GET /v1/org/teams/{id}`: 404 if it is not in this org.
async fn detail(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let v = detail_view(&mut tx, &session, &id).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(v))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewTeam {
    name: String,
}

/// `POST /v1/org/teams`: 201 with the new team, its creator in it as a team admin. Org owners and
/// admins only; 409 if another team made in Mandate has the name (any case).
#[tracing::instrument(name = "teams.create", skip_all, fields(member = %session.member, team = tracing::field::Empty))]
async fn create(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Input(body): Input<NewTeam>,
) -> Result<Response, ApiError> {
    let name = team_name(&body.name)?;
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    if !is_admin(&mut tx, &session).await? {
        return Err(ApiError::forbidden());
    }
    let id = teams::create_manual(&mut tx, &name, actor(&session))
        .await
        .map_err(team_error)?;
    tracing::Span::current().record("team", id.as_str());
    // The creator joins as a hand add would, so they see and manage its bots from the start.
    let team = teams::lock(&mut tx, &id)
        .await?
        .ok_or_else(ApiError::not_found)?;
    let creator = &session.member;
    teams::add_member(
        &mut tx,
        &team,
        creator,
        TeamRole::Admin,
        false,
        actor(&session),
    )
    .await
    .map_err(team_error)?;
    let v = detail_view(&mut tx, &session, &id).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok((StatusCode::CREATED, Json(v)).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TeamPatch {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    approvals: Option<Approvals>,
    /// Whether the team's bots answer agents of members outside the team (ORY-232).
    #[serde(default)]
    bots_answer_org: Option<bool>,
    /// Whether members may run the team's bots on their own AI apps (ORY-304).
    #[serde(default)]
    local_ai_apps: Option<bool>,
}

/// `PATCH /v1/org/teams/{id}`: 200 with the team. Renames a team made in Mandate (409 for a
/// directory team), sets who decides its bots' approvals, whether its bots answer agents from the
/// rest of the org (ORY-232) and/or whether members may run them on their own AI apps (ORY-304).
#[tracing::instrument(name = "teams.update", skip_all, fields(member = %session.member, team = %id))]
async fn update(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
    Input(body): Input<TeamPatch>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let name = body.name.as_deref().map(team_name).transpose()?;
    if name.is_none()
        && body.approvals.is_none()
        && body.bots_answer_org.is_none()
        && body.local_ai_apps.is_none()
    {
        return Err(ApiError::invalid_input());
    }
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let (team, _) = managed(&mut tx, &session, &id).await?;
    if name.is_some() && team.source == TeamSource::Directory {
        return Err(DIRECTORY);
    }
    let changes = teams::TeamChanges {
        name: name.as_deref(),
        approvals: body.approvals,
        bots_answer_org: body.bots_answer_org,
        local_ai_apps: body.local_ai_apps,
    };
    teams::update(&mut tx, &team, changes, actor(&session))
        .await
        .map_err(team_error)?;
    let v = detail_view(&mut tx, &session, &id).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(v))
}

/// `DELETE /v1/org/teams/{id}`: 204. Org owners and admins only, since its bots are disabled
/// and their grants and unspent approvals go with it; 409 for a directory team.
#[tracing::instrument(name = "teams.delete", skip_all, fields(member = %session.member, team = %id))]
async fn delete(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let id = team_id(&id)?;
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let (team, rights) = managed(&mut tx, &session, &id).await?;
    if !rights.org_admin {
        return Err(ApiError::forbidden());
    }
    if team.source == TeamSource::Directory {
        return Err(DIRECTORY);
    }
    teams::delete(&mut tx, &id, actor(&session)).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewTeamMember {
    member: MemberId,
    #[serde(default)]
    role: Option<TeamRole>,
    #[serde(default)]
    approver: bool,
}

/// `POST /v1/org/teams/{id}/members`: 201 with the member. 404 for someone not in this org
/// (another org's, or removed), 409 if already in the team or for a directory team.
#[tracing::instrument(name = "teams.add_member", skip_all, fields(member = %session.member, team = %id, target = tracing::field::Empty))]
async fn add_member(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
    Input(body): Input<NewTeamMember>,
) -> Result<Response, ApiError> {
    let id = team_id(&id)?;
    tracing::Span::current().record("target", body.member.as_str());
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let (team, _) = managed(&mut tx, &session, &id).await?;
    if team.source == TeamSource::Directory {
        return Err(DIRECTORY);
    }
    let role = body.role.unwrap_or(TeamRole::Member);
    let added = teams::add_member(
        &mut tx,
        &team,
        &body.member,
        role,
        body.approver,
        actor(&session),
    )
    .await
    .map_err(team_error)?;
    if !added {
        return Err(ApiError::conflict("This person is already in the team."));
    }
    let v = one_member(&mut tx, &id, &body.member).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok((StatusCode::CREATED, Json(v)).into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MemberPatch {
    #[serde(default)]
    role: Option<TeamRole>,
    #[serde(default)]
    approver: Option<bool>,
}

/// `PATCH /v1/org/teams/{id}/members/{member}`: 200 with the member; sets their team role and/or
/// approver flag, on any team. Choosing an approver makes the team's approvals approvers-only.
/// 404 if they are not in the team.
#[tracing::instrument(name = "teams.set_member", skip_all, fields(member = %session.member, team = %id, target = %member))]
async fn set_member(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path((id, member)): Path<(String, String)>,
    Input(body): Input<MemberPatch>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let member = MemberId::parse(&member).map_err(|_| ApiError::not_found())?;
    if body.role.is_none() && body.approver.is_none() {
        return Err(ApiError::invalid_input());
    }
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let (team, _) = managed(&mut tx, &session, &id).await?;
    teams::set_member(
        &mut tx,
        &team,
        &member,
        body.role,
        body.approver,
        actor(&session),
    )
    .await
    .map_err(team_error)?
    .ok_or_else(ApiError::not_found)?;
    let v = one_member(&mut tx, &id, &member).await?;
    tx.commit().await.map_err(StoreError::from)?;
    Ok(Json(v))
}

/// `DELETE /v1/org/teams/{id}/members/{member}`: 204; their unspent approvals on its bots go too.
/// 404 if they are not in the team, 409 for a directory team.
#[tracing::instrument(name = "teams.remove_member", skip_all, fields(member = %session.member, team = %id, target = %member))]
async fn remove_member(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path((id, member)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let id = team_id(&id)?;
    let member = MemberId::parse(&member).map_err(|_| ApiError::not_found())?;
    limited(&s, &session).await?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let (team, _) = managed(&mut tx, &session, &id).await?;
    if team.source == TeamSource::Directory {
        return Err(DIRECTORY);
    }
    if !teams::remove_member(&mut tx, &id, &member, actor(&session)).await? {
        return Err(ApiError::not_found());
    }
    tx.commit().await.map_err(StoreError::from)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct ChatsQuery {
    cursor: Option<String>,
    agent: Option<String>,
    /// The chat's owner.
    person: Option<String>,
}

/// `GET /v1/org/teams/{id}/conversations` (ORY-208): the chats shared into the team and the chats
/// with its bots, newest first, of those the caller may read (`READER`: a bot chat stays its
/// owner's until shared), optionally only one bot's or one person's. Team members and org owners
/// and admins only (403); another org's team is not found.
async fn conversations(
    State(s): State<Arc<ApiState>>,
    session: Session,
    Path(id): Path<String>,
    q: Result<Query<ChatsQuery>, QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let id = team_id(&id)?;
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let cursor = q.cursor.as_deref().map(Uuid::parse_str).transpose();
    let agent = q.agent.as_deref().map(AgentId::parse).transpose();
    let owner = q.person.as_deref().map(MemberId::parse).transpose();
    let (Ok(cursor), Ok(agent), Ok(owner)) = (cursor, agent, owner) else {
        return Err(ApiError::invalid_input());
    };
    let mut tx = s.store.begin(&session.tenant).await?;
    // A plain read, as the team's bots list is: never waits behind a change to the team.
    let exists: bool = sqlx::query_scalar(
        "select exists (select 1 from teams \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
    )
    .bind(id.as_str())
    .fetch_one(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    if !exists {
        return Err(ApiError::not_found());
    }
    let member = teams::role_in(&mut tx, &id, &session.member)
        .await?
        .is_some();
    if !member && !is_admin(&mut tx, &session).await? {
        return Err(ApiError::forbidden());
    }
    // `$2` is the caller, as `READER` expects; the cursor is the last row's place in the order.
    let ids: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select c.id from conversations c where c.tenant_id = current_setting('mandate.tenant', true) \
         and (exists (select 1 from conversation_shares s where s.tenant_id = c.tenant_id \
             and s.conversation = c.id and s.team = $3) \
           or exists (select 1 from agents g where g.tenant_id = c.tenant_id and g.id = c.agent \
             and g.kind = 'team' and g.owner_team = $3)) \
         and {READER} and ($4::text is null or c.agent = $4) and ($5::text is null or c.member = $5) \
         and ($1::uuid is null or (c.created_at, c.id) < (select created_at, id from conversations \
           where tenant_id = current_setting('mandate.tenant', true) and id = $1)) \
         order by c.created_at desc, c.id desc limit $6"
    )))
    .bind(cursor)
    .bind(session.member.as_str())
    .bind(id.as_str())
    .bind(agent.as_ref().map(AgentId::as_str))
    .bind(owner.as_ref().map(MemberId::as_str))
    .bind(PAGE + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    let more = ids.len() as i64 > PAGE;
    let mut items = Vec::new();
    for c in ids.iter().take(PAGE as usize) {
        let v = conversation_json(&mut tx, *c, &session.member)
            .await
            .map_err(StoreError::from)?;
        items.push(v);
    }
    tx.commit().await.map_err(StoreError::from)?;
    let next = more.then(|| ids[PAGE as usize - 1].to_string());
    Ok(Json(json!({ "items": items, "next": next })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn team_names_are_trimmed_bounded_and_plain() {
        assert_eq!(team_name("  Design \t Team ").unwrap(), "Design Team");
        assert_eq!(team_name(&"é".repeat(64)).unwrap().chars().count(), 64);
        // Bidi and zero-width characters would let a name render reversed or as another team's.
        for bad in [
            "",
            "   ",
            "a\u{0}b",
            "a\u{7f}b",
            &"x".repeat(65),
            "a\u{202e}b",
            "a\u{200b}b",
            "a\u{200f}b",
            "a\u{2066}b",
            "a\u{2069}b",
            "a\u{feff}b",
        ] {
            assert!(team_name(bad).is_err(), "{bad:?}");
        }
    }
}
