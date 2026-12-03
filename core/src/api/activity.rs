//! The activity feed: what agents did, from the audit log. Members see their own agent and their
//! teams' bots; org admins see everything. A team's feed (`?team=`) shows its bots and the chats
//! shared into it, to its members and org admins (ORY-219).
use crate::api::agents::{AGENT_COLS, AGENT_JOINS, agent_view};
use crate::api::conversations::{PARTICIPANT, READER};
use crate::api::org::{PAGE, bounded, is_admin, person, ts};
use crate::api::session::Session;
use crate::api::teams::team_id;
use crate::api::{ApiError, ApiState};
use crate::store::StoreError;
use crate::teams;
use axum::Json;
use axum::extract::{Query, State};
use axum::routing::get;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use sqlx::postgres::PgRow;
use std::sync::Arc;
use time::OffsetDateTime;
use uuid::Uuid;

pub fn routes() -> axum::Router<Arc<ApiState>> {
    axum::Router::new().route("/v1/activity", get(list))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    team: Option<String>,
}

// The conversation a row's call was made in: its own (ORY-219), else its approval's or its
// scheduled run's. As a uuid; `approvals.conversation` is text, and one from before conversations
// holds an opaque reference, which names no chat. 0061 filled older rows' own from the same, so
// the fallback goes once that has run everywhere (ORY-223).
const CONVERSATION: &str = "coalesce(u.conversation, case when pg_input_is_valid(a.conversation, 'uuid') \
     then a.conversation::uuid end, sr.conversation)";

fn item(r: &PgRow) -> Result<Value, sqlx::Error> {
    let agent: String = r.try_get("agent")?;
    let member: String = r.try_get("member")?;
    let approved_by: Option<String> = r.try_get("approved_by")?;
    let approval: Option<Uuid> = r.try_get("approval_id")?;
    Ok(json!({
        "id": r.try_get::<i64, _>("id")?.to_string(),
        "at": ts(r.try_get::<OffsetDateTime, _>("at")?),
        "agent": agent_view(r, &agent)?,
        "member": person(&member, r.try_get("m_name")?, r.try_get("m_email")?),
        "tool": r.try_get::<String, _>("tool")?,
        "decision": r.try_get::<String, _>("decision")?,
        "reason": r.try_get::<Option<String>, _>("reason")?,
        "approval_id": approval.map(|a| a.to_string()),
        "approved_by": match approved_by {
            Some(a) => person(&a, r.try_get("ab_name")?, r.try_get("ab_email")?),
            None => Value::Null,
        },
        "outcome": r.try_get::<Option<String>, _>("outcome")?,
        // An unattended run's call: started by a schedule or a Composio trigger.
        "started_by": r.try_get::<Option<String>, _>("started_by")?,
        // Where the call was made, only when the viewer may open that conversation.
        "conversation": r.try_get::<Option<String>, _>("conversation")?,
    }))
}

/// `GET /v1/activity`: newest first; the cursor is the last audit id shown. An ask carries how its
/// approval ended (`outcome`); an approval approved but never used still reads as approved. A row
/// names its conversation only for a participant in it.
///
/// `?team=`: the team's bots' calls and every call in a chat shared into the team, nothing else of
/// a member's own agent; for the team's members and org admins only (404 for anyone else), read in
/// the request's transaction. A row names its conversation for anyone who may read it (`READER`).
async fn list(
    State(s): State<Arc<ApiState>>,
    session: Session,
    q: Result<Query<ListQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<Value>, ApiError> {
    let Query(q) = q.map_err(|_| ApiError::invalid_input())?;
    let cursor = bounded(q.cursor, 20)?
        .map(|c| c.parse::<u64>().ok().and_then(|c| i64::try_from(c).ok()))
        .map(|c| c.ok_or(ApiError::invalid_input()))
        .transpose()?;
    let team = q.team.as_deref().map(team_id).transpose()?;
    let mut tx = s.store.begin(&session.tenant).await?;
    let admin = is_admin(&mut tx, &session).await?;
    // The team's bots and the chats shared into it, read in this transaction.
    let (bots, shared): (Vec<String>, Vec<Uuid>) = match &team {
        None => Default::default(),
        Some(team) => {
            // Another org's team, a missing one and one the viewer may not see all read the same.
            let (exists, bots, shared): (bool, Vec<String>, Vec<Uuid>) = sqlx::query_as(
                "select exists (select 1 from teams \
                 where tenant_id = current_setting('mandate.tenant', true) and id = $1), \
                 array(select id from agents \
                 where tenant_id = current_setting('mandate.tenant', true) and owner_team = $1), \
                 array(select conversation from conversation_shares \
                 where tenant_id = current_setting('mandate.tenant', true) and team = $1)",
            )
            .bind(team.as_str())
            .fetch_one(&mut *tx)
            .await
            .map_err(StoreError::from)?;
            let member = teams::role_in(&mut tx, team, &session.member)
                .await?
                .is_some();
            if !exists || !(member || admin) {
                return Err(ApiError::not_found());
            }
            (bots, shared)
        }
    };
    let link = if team.is_some() { READER } else { PARTICIPANT };
    // Decisions and grant changes are audited too; the feed shows only what agents did.
    // `?team=` matches by `audit_agent` and `audit_conversation` (rows from before ORY-219 were
    // filled by 0061), so a quiet team's page reads only its own rows (ORY-222).
    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "select u.id, u.at, u.agent, u.member, u.tool, u.decision, u.reason, u.approval_id, u.approved_by, \
         m.name as m_name, m.email as m_email, ab.name as ab_name, ab.email as ab_email, {AGENT_COLS}, \
         case when u.decision = 'ask' and a.id is not null then case \
           when a.denied_by is not null then 'denied' when a.approved_by is not null then 'approved' \
           when a.expires_at <= now() then 'expired' else 'pending' end end as outcome, \
         case when sr.trigger is not null then 'trigger' when sr.schedule is not null then 'schedule' end as started_by, \
         (select c.id::text from conversations c where c.tenant_id = u.tenant_id \
           and c.id = {CONVERSATION} and {link}) as conversation \
         from audit u \
         left join schedule_runs sr on sr.tenant_id = u.tenant_id and sr.id = u.run \
         left join agents g on g.tenant_id = u.tenant_id and g.id = u.agent {AGENT_JOINS} \
         left join members m on m.tenant_id = u.tenant_id and m.id = u.member \
         left join members ab on ab.tenant_id = u.tenant_id and ab.id = u.approved_by \
         left join approvals a on a.tenant_id = u.tenant_id and a.id = u.approval_id \
         where u.tenant_id = current_setting('mandate.tenant', true) \
         and u.decision in ('run', 'ask', 'refuse') \
         and (case when $4::text is null then ($3 or g.owner_member = $2 \
           or exists (select 1 from team_members tm \
             where tm.tenant_id = u.tenant_id and tm.team_id = g.owner_team and tm.member_id = $2)) \
           else (u.agent = any($5) or u.conversation = any($6)) end) \
         and ($1::bigint is null or u.id < $1) \
         order by u.id desc limit {}",
        PAGE + 1
    )))
    // $2 is the viewer, as `PARTICIPANT` and `READER` expect.
    .bind(cursor)
    .bind(session.member.as_str())
    .bind(admin)
    .bind(team.as_ref().map(|t| t.as_str()))
    .bind(&bots)
    .bind(&shared)
    // Planned with the team's own values: a generic plan can't tell a quiet team from a busy one,
    // and walks the tenant's audit newest first.
    .persistent(team.is_none())
    .fetch_all(&mut *tx)
    .await
    .map_err(StoreError::from)?;
    tx.commit().await.map_err(StoreError::from)?;
    let more = rows.len() as i64 > PAGE;
    let rows = &rows[..rows.len().min(PAGE as usize)];
    let next = match rows.last() {
        Some(r) if more => Value::String(
            r.try_get::<i64, _>("id")
                .map_err(StoreError::from)?
                .to_string(),
        ),
        _ => Value::Null,
    };
    let items = rows
        .iter()
        .map(item)
        .collect::<Result<Vec<_>, _>>()
        .map_err(StoreError::from)?;
    Ok(Json(json!({ "items": items, "next": next })))
}
