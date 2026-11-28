//! ORY-93 one-off: in each org that predates owners, its creator (the earliest-created active
//! WorkOS `admin` membership) becomes `owner`, in WorkOS (the source of truth) and in Mandate.
// ponytail: one production run only; delete this module and `mandate backfill-owners` after it.
use crate::api::session::follow_role;
use crate::events::{Actor, Role};
use crate::ids::{MemberId, TenantId};
use crate::store::{self, Store, StoreError};
use async_trait::async_trait;
use std::fmt;
use time::OffsetDateTime;

#[derive(Debug, thiserror::Error)]
pub enum BackfillError {
    #[error("workos request failed: {0}")]
    Upstream(String),
    #[error("membership {0} has an unreadable created_at")]
    CreatedAt(String),
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// One WorkOS organization membership, as much as the backfill needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Membership {
    pub id: String,
    pub user_id: String,
    /// The primary role's slug, as WorkOS reports it.
    pub role: String,
    pub active: bool,
    pub created_at: OffsetDateTime,
}

/// The two WorkOS calls the backfill makes: `workos::Client` in production, a fake in tests.
#[async_trait]
pub trait Memberships: Send + Sync {
    /// Every membership of the org, across all pages.
    async fn memberships(&self, org: &str) -> Result<Vec<Membership>, BackfillError>;
    async fn set_role(&self, membership: &str, role: Role) -> Result<(), BackfillError>;
}

/// A WorkOS failure by kind only: its text can carry the request URL or echo request data.
fn upstream(e: workos::Error) -> BackfillError {
    BackfillError::Upstream(match &e {
        workos::Error::Api(a) => format!("status {}", a.status),
        workos::Error::Network(t) => format!("network ({:?})", t.kind),
        workos::Error::Decode(_) => "decode".into(),
        _ => "other".into(),
    })
}

#[async_trait]
impl Memberships for workos::Client {
    async fn memberships(&self, org: &str) -> Result<Vec<Membership>, BackfillError> {
        use futures::TryStreamExt;
        use workos::organization_membership::ListOrganizationMembershipsParams;
        let p = ListOrganizationMembershipsParams {
            organization_id: Some(org.to_owned()),
            statuses: Some(vec![
                workos::UserManagementOrganizationMembershipStatuses::Active,
            ]),
            limit: Some(100),
            order: Some(workos::PaginationOrder::Asc),
            ..Default::default()
        };
        let api = self.organization_membership();
        let all: Vec<_> = api
            .list_organization_memberships_auto_paging(p)
            .try_collect()
            .await
            .map_err(upstream)?;
        all.into_iter()
            .map(|m| {
                let created_at = OffsetDateTime::parse(
                    &m.created_at,
                    &time::format_description::well_known::Rfc3339,
                )
                .map_err(|_| BackfillError::CreatedAt(m.id.clone()))?;
                Ok(Membership {
                    active: matches!(m.status, workos::UserOrganizationMembershipStatus::Active),
                    id: m.id,
                    user_id: m.user_id,
                    role: m.role.slug,
                    created_at,
                })
            })
            .collect()
    }

    async fn set_role(&self, membership: &str, role: Role) -> Result<(), BackfillError> {
        use workos::organization_membership as om;
        let mut body = om::UpdateOrganizationMembershipParamsBody::new();
        body.role = Some(om::Role::Single {
            role_slug: role.as_str().to_owned(),
        });
        self.organization_membership()
            .update_organization_membership(
                membership,
                om::UpdateOrganizationMembershipParams::new(body),
            )
            .await
            .map(|_| ())
            .map_err(upstream)
    }
}

/// What the backfill did, or in a dry run would do, to one tenant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    HasOwner,
    NoAdmin,
    WouldPromote,
    Promoted,
    Failed(String),
}

/// One tenant's result: ids only, never an email or a name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub tenant: TenantId,
    /// The owner membership found, or the admin membership promoted (or to promote).
    pub membership: Option<String>,
    /// The Mandate member linked to the promoted WorkOS user, if any.
    pub member: Option<MemberId>,
    pub action: Action,
}

impl fmt::Display for Outcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let action = match &self.action {
            Action::HasOwner => "has_owner",
            Action::NoAdmin => "no_admin_to_promote",
            Action::WouldPromote => "would_promote",
            Action::Promoted => "promoted",
            Action::Failed(_) => "failed",
        };
        write!(
            f,
            "tenant={} membership={} member={} action={action}",
            self.tenant,
            self.membership.as_deref().unwrap_or("-"),
            self.member.as_ref().map_or("-", |m| m.as_str()),
        )?;
        if let Action::Failed(e) = &self.action {
            write!(f, " error={e:?}")?;
        }
        Ok(())
    }
}

/// Every tenant and its WorkOS org. `tenants` has no RLS and the app role may select it.
pub async fn tenants(store: &Store) -> Result<Vec<(TenantId, String)>, BackfillError> {
    let mut tx = store.begin_untenanted().await?;
    let rows: Vec<(String, String)> =
        sqlx::query_as("select id, workos_org_id from tenants order by id")
            .fetch_all(&mut *tx)
            .await
            .map_err(StoreError::from)?;
    rows.into_iter()
        .map(|(id, org)| Ok((TenantId::parse(&id).map_err(StoreError::from)?, org)))
        .collect()
}

/// Runs the backfill over `tenants`, changing nothing unless `apply`. One tenant's failure is
/// recorded in its outcome and the rest still run.
pub async fn backfill(
    store: &Store,
    workos: &dyn Memberships,
    tenants: &[(TenantId, String)],
    apply: bool,
) -> Vec<Outcome> {
    let mut out = Vec::with_capacity(tenants.len());
    for (tenant, org) in tenants {
        let mut o = Outcome {
            tenant: tenant.clone(),
            membership: None,
            member: None,
            action: Action::NoAdmin,
        };
        if let Err(e) = one(store, workos, tenant, org, apply, &mut o).await {
            o.action = Action::Failed(e.to_string());
        }
        out.push(o);
    }
    out
}

/// Fills in `o` as it goes, so a failure still names the membership it was working on.
async fn one(
    store: &Store,
    workos: &dyn Memberships,
    tenant: &TenantId,
    org: &str,
    apply: bool,
    o: &mut Outcome,
) -> Result<(), BackfillError> {
    let all = workos.memberships(org).await?;
    let active = |role: Role| {
        all.iter()
            .filter(move |m| m.active && m.role == role.as_str())
    };
    let mut owners = active(Role::Owner).peekable();
    if let Some(owner) = owners.peek() {
        o.membership = Some(owner.id.clone());
        o.action = Action::HasOwner;
        // Heals a run whose WorkOS update landed but whose database step failed; quiet otherwise.
        if apply {
            let mut tx = store.begin(tenant).await?;
            for owner in owners {
                if let Some(member) = store::member_for_workos_user(&mut tx, &owner.user_id).await?
                {
                    follow_role(&mut tx, &member, Role::Owner, Actor::System).await?;
                }
            }
            tx.commit().await.map_err(StoreError::from)?;
        }
        return Ok(());
    }
    // The creator; the id breaks a tie in created_at the same way on every run.
    let Some(creator) = active(Role::Admin).min_by_key(|m| (m.created_at, &m.id)) else {
        o.action = Action::NoAdmin;
        return Ok(());
    };
    o.membership = Some(creator.id.clone());
    // WorkOS first: it is the source of truth, and sign-in follows it if the step below fails.
    if apply {
        workos.set_role(&creator.id, Role::Owner).await?;
    }
    let mut tx = store.begin(tenant).await?;
    o.member = store::member_for_workos_user(&mut tx, &creator.user_id).await?;
    if !apply {
        o.action = Action::WouldPromote;
        return Ok(());
    }
    if let Some(member) = &o.member {
        follow_role(&mut tx, member, Role::Owner, Actor::System).await?;
    }
    tx.commit().await.map_err(StoreError::from)?;
    o.action = Action::Promoted;
    Ok(())
}

/// The closing line: how many tenants took each action.
pub fn summary(outcomes: &[Outcome]) -> String {
    let count = |want: fn(&Action) -> bool| outcomes.iter().filter(|o| want(&o.action)).count();
    format!(
        "{} tenants: {} promoted, {} would promote, {} has owner, {} no admin to promote, {} failed",
        outcomes.len(),
        count(|a| *a == Action::Promoted),
        count(|a| *a == Action::WouldPromote),
        count(|a| *a == Action::HasOwner),
        count(|a| *a == Action::NoAdmin),
        failures(outcomes),
    )
}

pub fn failures(outcomes: &[Outcome]) -> usize {
    outcomes
        .iter()
        .filter(|o| matches!(o.action, Action::Failed(_)))
        .count()
}
