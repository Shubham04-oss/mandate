//! Every team read the resolver makes, in one place: ORY-93 step 4 (teams by hand) changes the
//! team tables in parallel, and only this module should need to follow it.
use crate::store::{StoreError, Tx};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// A team as callers see it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Team {
    pub id: String,
    pub name: String,
}

/// Each given member's teams, by name; members in no team are absent.
pub async fn teams_of(
    tx: &mut Tx,
    members: &[String],
) -> Result<BTreeMap<String, Vec<Team>>, StoreError> {
    let rows: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "select tm.member_id, t.id, t.name from team_members tm \
         join teams t on t.tenant_id = tm.tenant_id and t.id = tm.team_id \
         where tm.tenant_id = current_setting('mandate.tenant', true) and tm.member_id = any($1) \
         order by t.name, t.id",
    )
    .bind(members)
    .fetch_all(&mut **tx)
    .await?;
    let mut out: BTreeMap<String, Vec<Team>> = BTreeMap::new();
    for (member, id, name) in rows {
        out.entry(member).or_default().push(Team {
            name: name.unwrap_or_else(|| id.clone()),
            id,
        });
    }
    Ok(out)
}

/// Teams linked to `teams`, not counting those: for now, a team sharing a member with one of them.
/// ponytail: once teams have parents (Linear's sub-teams), parent and sub-teams count as linked too.
pub async fn linked_teams(tx: &mut Tx, teams: &[String]) -> Result<BTreeSet<String>, StoreError> {
    let rows: Vec<String> = sqlx::query_scalar(
        "select distinct other.team_id from team_members mine \
         join team_members other on other.tenant_id = mine.tenant_id and other.member_id = mine.member_id \
         where mine.tenant_id = current_setting('mandate.tenant', true) and mine.team_id = any($1) \
         and not other.team_id = any($1)",
    )
    .bind(teams)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows.into_iter().collect())
}

/// The team's members, by id.
pub async fn members_of(tx: &mut Tx, team: &str) -> Result<Vec<String>, StoreError> {
    Ok(sqlx::query_scalar(
        "select member_id from team_members \
         where tenant_id = current_setting('mandate.tenant', true) and team_id = $1 order by member_id",
    )
    .bind(team)
    .fetch_all(&mut **tx)
    .await?)
}
