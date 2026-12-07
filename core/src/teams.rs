//! Teams (ORY-93 step 4): made in Mandate or synced from a directory group, with team admins and
//! approvers. Each change publishes its `team.*` event in the caller's transaction, whoever made
//! it (a route or the directory sync); who may make it is the caller's to decide.
use crate::events::{self, Actor, Event, TeamSource};
use crate::ids::{MemberId, TeamId};
use crate::store::{self, StoreError, Tx};
use crate::tools::memory;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// A member's role in a team; org roles are separate (`events::Role`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TeamRole {
    Member,
    Admin,
}

impl TeamRole {
    pub fn as_str(self) -> &'static str {
        match self {
            TeamRole::Member => "member",
            TeamRole::Admin => "admin",
        }
    }

    /// A stored role; anything unknown grants nothing (fails closed).
    pub fn from_stored(s: &str) -> TeamRole {
        if s == "admin" {
            TeamRole::Admin
        } else {
            TeamRole::Member
        }
    }
}

/// Who decides the team bots' approvals (the requester never does).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Approvals {
    AnyMember,
    Approvers,
}

impl Approvals {
    pub fn as_str(self) -> &'static str {
        match self {
            Approvals::AnyMember => "any_member",
            Approvals::Approvers => "approvers",
        }
    }

    fn parse(s: &str) -> Approvals {
        // Fails closed: anything unknown restricts to approvers.
        if s == "any_member" {
            Approvals::AnyMember
        } else {
            Approvals::Approvers
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum TeamError {
    #[error("another team made in Mandate has this name")]
    NameTaken,
    #[error("no such member in this organization")]
    NoMember,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// Unique-name and foreign-key failures as what they mean; anything else is a store error.
fn classify(e: sqlx::Error) -> TeamError {
    match e.as_database_error().and_then(|d| d.code()).as_deref() {
        Some("23505") => TeamError::NameTaken,
        Some("23503") => TeamError::NoMember,
        _ => TeamError::Store(e.into()),
    }
}

/// A team as stored.
#[derive(Debug, Clone)]
pub struct Team {
    pub id: TeamId,
    pub name: Option<String>,
    pub source: TeamSource,
    pub approvals: Approvals,
}

fn source(s: &str) -> TeamSource {
    if s == "manual" {
        TeamSource::Manual
    } else {
        TeamSource::Directory
    }
}

/// The team in this tenant, its row locked for the transaction so changes to one team never
/// interleave; `None` if there is none.
pub async fn lock(tx: &mut Tx, team: &TeamId) -> Result<Option<Team>, StoreError> {
    let row: Option<(Option<String>, String, String)> = sqlx::query_as(
        "select name, source, approvals from teams \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 for update",
    )
    .bind(team.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row.map(|(name, s, approvals)| Team {
        id: team.clone(),
        name,
        source: source(&s),
        approvals: Approvals::parse(&approvals),
    }))
}

/// The member's role in the team, if they are in it.
pub async fn role_in(
    tx: &mut Tx,
    team: &TeamId,
    member: &MemberId,
) -> Result<Option<TeamRole>, StoreError> {
    let role: Option<String> = sqlx::query_scalar(
        "select role from team_members where tenant_id = current_setting('mandate.tenant', true) \
         and team_id = $1 and member_id = $2",
    )
    .bind(team.as_str())
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(role.as_deref().map(TeamRole::from_stored))
}

/// The teams the member is an admin of, by the same rule as `role_in`.
pub async fn administered(tx: &mut Tx, member: &MemberId) -> Result<Vec<TeamId>, StoreError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "select team_id, role from team_members \
         where tenant_id = current_setting('mandate.tenant', true) and member_id = $1",
    )
    .bind(member.as_str())
    .fetch_all(&mut **tx)
    .await?;
    rows.into_iter()
        .filter(|(_, role)| TeamRole::from_stored(role) == TeamRole::Admin)
        .map(|(team, _)| TeamId::parse(&team).map_err(StoreError::from))
        .collect()
}

/// A new team made in Mandate, named `name` (already validated); publishes `team.created.v1`.
pub async fn create_manual(tx: &mut Tx, name: &str, actor: Actor) -> Result<TeamId, TeamError> {
    let team =
        TeamId::parse(&format!("team-{}", Uuid::new_v4().simple())).map_err(StoreError::from)?;
    sqlx::query(
        "insert into teams (tenant_id, id, name) values (current_setting('mandate.tenant'), $1, $2)",
    )
    .bind(team.as_str())
    .bind(name)
    .execute(&mut **tx)
    .await
    .map_err(classify)?;
    let source = TeamSource::Manual;
    let event = Event::TeamCreated {
        team: team.clone(),
        source,
        actor,
    };
    events::publish(tx, event).await?;
    Ok(team)
}

/// What `update` may change on a team; `None` leaves a field as it is.
#[derive(Debug, Default)]
pub struct TeamChanges<'a> {
    pub name: Option<&'a str>,
    pub approvals: Option<Approvals>,
    /// Whether its bots answer agents from the rest of the org (ORY-232).
    pub bots_answer_org: Option<bool>,
    /// Whether members may run its bots on their own AI apps (ORY-304).
    pub local_ai_apps: Option<bool>,
}

/// Changes a locked team; publishes `team.updated.v1` if anything changed. True if so.
pub async fn update(
    tx: &mut Tx,
    team: &Team,
    c: TeamChanges<'_>,
    actor: Actor,
) -> Result<bool, TeamError> {
    let changed = sqlx::query(
        "update teams set name = coalesce($2, name), approvals = coalesce($3, approvals), \
         bots_answer_org = coalesce($4, bots_answer_org), local_ai_apps = coalesce($5, local_ai_apps) \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 \
         and (name is distinct from coalesce($2, name) or approvals <> coalesce($3, approvals) \
           or bots_answer_org <> coalesce($4, bots_answer_org) \
           or local_ai_apps <> coalesce($5, local_ai_apps))",
    )
    .bind(team.id.as_str())
    .bind(c.name)
    .bind(c.approvals.map(Approvals::as_str))
    .bind(c.bots_answer_org)
    .bind(c.local_ai_apps)
    .execute(&mut **tx)
    .await
    .map_err(classify)?
    .rows_affected()
        > 0;
    if changed {
        let event = Event::TeamUpdated {
            team: team.id.clone(),
            member: None,
            actor,
        };
        events::publish(tx, event).await?;
    }
    Ok(changed)
}

/// Whether the team's bots answer agents of members outside the team (ORY-232); off by default,
/// and off for a team this tenant does not have.
pub async fn bots_answer_org(tx: &mut Tx, team: &TeamId) -> Result<bool, StoreError> {
    let on: Option<bool> = sqlx::query_scalar(
        "select bots_answer_org from teams where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1",
    )
    .bind(team.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(on.unwrap_or(false))
}

/// Whether members may run the team's bots on their own AI apps (ORY-304): on until a team admin
/// turns it off, and off for a team that is gone.
pub async fn local_ai_apps(tx: &mut Tx, team: &TeamId) -> Result<bool, StoreError> {
    let on: Option<bool> = sqlx::query_scalar(
        "select local_ai_apps from teams where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1",
    )
    .bind(team.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(on.unwrap_or(false))
}

/// What the team's admins tell its bots (ORY-211), if anything.
pub async fn instructions(tx: &mut Tx, team: &TeamId) -> Result<Option<String>, StoreError> {
    let text: Option<Option<String>> = sqlx::query_scalar(
        "select instructions from teams where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1",
    )
    .bind(team.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(text.flatten())
}

/// Sets a locked team's instructions (`None` clears them); publishes `team.updated.v1` if they
/// changed. True if so.
pub async fn set_instructions(
    tx: &mut Tx,
    team: &TeamId,
    text: Option<&str>,
    actor: Actor,
) -> Result<bool, StoreError> {
    let changed = sqlx::query(
        "update teams set instructions = $2 where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 and instructions is distinct from $2",
    )
    .bind(team.as_str())
    .bind(text)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        > 0;
    if changed {
        let event = Event::TeamUpdated {
            team: team.clone(),
            member: None,
            actor,
        };
        events::publish(tx, event).await?;
    }
    Ok(changed)
}

/// Deletes a team (see `store::delete_team`) and forgets its memory; publishes `team.deleted.v1`
/// if it existed.
pub async fn delete(tx: &mut Tx, team: &TeamId, actor: Actor) -> Result<bool, StoreError> {
    let existed = store::delete_team(tx, team).await?;
    if existed {
        memory::remove_for_team(tx, team, &actor).await?;
        let team = team.clone();
        events::publish(tx, Event::TeamDeleted { team, actor }).await?;
    }
    Ok(existed)
}

/// Adds a current member of the org to the team; publishes `team.member_added.v1`, and, for an
/// approver, switches the team to approvers. False if they were already in it.
pub async fn add_member(
    tx: &mut Tx,
    team: &Team,
    member: &MemberId,
    role: TeamRole,
    approver: bool,
    actor: Actor,
) -> Result<bool, TeamError> {
    // Waits for a removal of this member under way; a removed member is no longer found. The
    // foreign key catches a removal that starts after this read.
    let exists: Option<i32> = sqlx::query_scalar(
        "select 1 from members where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 for key share",
    )
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await
    .map_err(StoreError::from)?;
    if exists.is_none() {
        return Err(TeamError::NoMember);
    }
    let added = sqlx::query(
        "insert into team_members (tenant_id, team_id, member_id, role, approver) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4) on conflict do nothing",
    )
    .bind(team.id.as_str())
    .bind(member.as_str())
    .bind(role.as_str())
    .bind(approver)
    .execute(&mut **tx)
    .await
    .map_err(classify)?
    .rows_affected()
        > 0;
    if added {
        let event = Event::TeamMemberAdded {
            team: team.id.clone(),
            member: member.clone(),
            actor: actor.clone(),
        };
        events::publish(tx, event).await?;
        if approver {
            let approvers = TeamChanges {
                approvals: Some(Approvals::Approvers),
                ..TeamChanges::default()
            };
            update(tx, team, approvers, actor).await?;
        }
    }
    Ok(added)
}

/// Removes a member from the team, with their unspent approvals on its bots; publishes
/// `team.member_removed.v1`. False if they were not in it.
pub async fn remove_member(
    tx: &mut Tx,
    team: &TeamId,
    member: &MemberId,
    actor: Actor,
) -> Result<bool, StoreError> {
    let removed = store::set_team_member(tx, team, member, false).await?;
    if removed {
        let event = Event::TeamMemberRemoved {
            team: team.clone(),
            member: member.clone(),
            actor,
        };
        events::publish(tx, event).await?;
    }
    Ok(removed)
}

/// Sets a team member's role and/or approver flag; publishes `team.updated.v1` naming them if
/// either changed, and choosing an approver switches the team to approvers. `None` if they are
/// not in the team, else whether anything changed.
pub async fn set_member(
    tx: &mut Tx,
    team: &Team,
    member: &MemberId,
    role: Option<TeamRole>,
    approver: Option<bool>,
    actor: Actor,
) -> Result<Option<bool>, TeamError> {
    if role_in(tx, &team.id, member).await?.is_none() {
        return Ok(None);
    }
    let changed = sqlx::query(
        "update team_members set role = coalesce($3, role), approver = coalesce($4, approver) \
         where tenant_id = current_setting('mandate.tenant', true) and team_id = $1 and member_id = $2 \
         and (role <> coalesce($3, role) or approver <> coalesce($4, approver))",
    )
    .bind(team.id.as_str())
    .bind(member.as_str())
    .bind(role.map(TeamRole::as_str))
    .bind(approver)
    .execute(&mut **tx)
    .await
    .map_err(StoreError::from)?
    .rows_affected()
        > 0;
    if changed {
        let event = Event::TeamUpdated {
            team: team.id.clone(),
            member: Some(member.clone()),
            actor: actor.clone(),
        };
        events::publish(tx, event).await?;
    }
    if approver == Some(true) {
        let approvers = TeamChanges {
            approvals: Some(Approvals::Approvers),
            ..TeamChanges::default()
        };
        update(tx, team, approvers, actor).await?;
    }
    Ok(Some(changed))
}

/// The directory group's team, created or renamed, publishing `team.created.v1` or
/// `team.updated.v1` as it changed. False (and nothing done) if a team made in Mandate holds the
/// id. `None` keeps the stored name: an event without one must not erase it.
pub async fn sync_directory_team(
    tx: &mut Tx,
    team: &TeamId,
    group: &str,
    name: Option<&str>,
) -> Result<bool, StoreError> {
    let Some(created) = store::upsert_team(tx, team, group).await? else {
        return Ok(false);
    };
    let renamed = match name {
        Some(name) => sqlx::query(
            "update teams set name = $2 where tenant_id = current_setting('mandate.tenant', true) \
                 and id = $1 and name is distinct from $2",
        )
        .bind(team.as_str())
        .bind(name)
        .execute(&mut **tx)
        .await?
        .rows_affected()
            > 0,
        None => false,
    };
    let (team, actor) = (team.clone(), Actor::Directory);
    if created {
        let source = TeamSource::Directory;
        events::publish(
            tx,
            Event::TeamCreated {
                team,
                source,
                actor,
            },
        )
        .await?;
    } else if renamed {
        let member = None;
        events::publish(
            tx,
            Event::TeamUpdated {
                team,
                member,
                actor,
            },
        )
        .await?;
    }
    Ok(true)
}

/// Whether the team is a directory team (or absent): what the directory may change or delete.
pub async fn directory_owns(tx: &mut Tx, team: &TeamId) -> Result<bool, StoreError> {
    Ok(lock(tx, team)
        .await?
        .is_none_or(|t| t.source == TeamSource::Directory))
}

/// Joins or leaves a directory team on the directory's say; publishes the `team.member_*` event
/// if membership changed.
pub async fn sync_directory_member(
    tx: &mut Tx,
    team: &TeamId,
    member: &MemberId,
    present: bool,
) -> Result<(), StoreError> {
    if !store::set_team_member(tx, team, member, present).await? {
        return Ok(());
    }
    let (team, member, actor) = (team.clone(), member.clone(), Actor::Directory);
    let event = if present {
        Event::TeamMemberAdded {
            team,
            member,
            actor,
        }
    } else {
        Event::TeamMemberRemoved {
            team,
            member,
            actor,
        }
    };
    events::publish(tx, event).await
}
