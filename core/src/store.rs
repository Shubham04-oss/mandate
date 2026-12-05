use crate::ids::{AgentId, MemberId, SpaceId, TeamId, TenantId, ToolId};
use crate::policy::Parent;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Postgres, Row};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

pub type Tx = sqlx::Transaction<'static, Postgres>;

/// SQL: `$m` is a member of team bot `g`'s team who may approve for it: any member, or only its
/// approvers once the team has chosen them (ORY-93 step 4). The requester check is the caller's.
macro_rules! team_approver {
    ($m:literal) => {
        concat!(
            "exists (select 1 from team_members tm join teams tt \
             on tt.tenant_id = tm.tenant_id and tt.id = tm.team_id \
             where tm.tenant_id = g.tenant_id and tm.team_id = g.owner_team and tm.member_id = ",
            $m,
            " and (tm.approver or tt.approvals = 'any_member'))"
        )
    };
}
pub(crate) use team_approver;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("database error: {0}")]
    Db(#[from] sqlx::Error),
    #[error("migration error: {0}")]
    Migrate(#[from] sqlx::migrate::MigrateError),
    #[error("database role bypasses row-level security (superuser or bypassrls)")]
    UnsafeRole,
    #[error("stored id is invalid: {0}")]
    Id(#[from] crate::ids::IdError),
}

#[derive(Clone)]
pub struct Store {
    pool: PgPool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct GrantState {
    pub granted: bool,
    pub standing: bool,
}

#[derive(Debug, Clone)]
pub struct AuditEntry {
    pub agent: AgentId,
    pub member: MemberId,
    pub tool: ToolId,
    pub args_hash: [u8; 32],
    pub decision: String,
    pub reason: Option<String>,
    /// The approval a run spent, and who gave it; `None` for an unattended call.
    pub approval_id: Option<Uuid>,
    pub approved_by: Option<MemberId>,
}

/// What an approver is shown: exactly the call that will run.
#[derive(Debug, Clone)]
pub struct ApprovalDetails {
    pub agent: AgentId,
    pub tool: ToolId,
    pub args: serde_json::Value,
    pub requested_by: MemberId,
    pub expires_at: OffsetDateTime,
}

// Arbitrary but fixed: names the directory sync lock across every process.
const SYNC_LOCK: i64 = 0x6d61_6e64_7379_6e63;
const APPROVAL_TTL: Duration = Duration::seconds(3600);
/// Unanswered asks one requester may have open of one agent (each lasts an hour): each notifies
/// every decider on every channel, so a flood (a guest, an injected loop) is refused past this.
pub const ASKS_PER_HOUR: i64 = 20;

/// The core's connection pool. The API, the outbox publisher and every event consumer share it,
/// and a consumer holds its connection for the whole handler (ORY-271).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PoolSize {
    pub max: u32,
    /// How long a request waits for a free connection before it fails.
    pub acquire_timeout: std::time::Duration,
}

impl Default for PoolSize {
    /// 25 leaves room on a `db.t4g.micro` (about 80 connections) for a second task during a
    /// rolling deploy, eve's workflow pool and the migrator.
    fn default() -> PoolSize {
        PoolSize {
            max: 25,
            acquire_timeout: std::time::Duration::from_secs(10),
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("MANDATE_DB_POOL_MAX must be a whole number from 2 to 200, got {0:?}")]
pub struct PoolSizeError(String);

impl PoolSize {
    /// `MANDATE_DB_POOL_MAX`, or the default when it is unset or blank.
    pub fn parse(max: Option<&str>) -> Result<PoolSize, PoolSizeError> {
        let Some(raw) = max.map(str::trim).filter(|v| !v.is_empty()) else {
            return Ok(PoolSize::default());
        };
        match raw.parse::<u32>() {
            // One connection would deadlock a handler that opens a second while holding the first.
            Ok(n) if (2..=200).contains(&n) => Ok(PoolSize {
                max: n,
                ..PoolSize::default()
            }),
            _ => Err(PoolSizeError(raw.to_owned())),
        }
    }
}

impl Store {
    /// Refuses a role that bypasses RLS: tenant isolation would silently not apply.
    pub async fn connect(url: &str) -> Result<Store, StoreError> {
        Self::connect_sized(url, PoolSize::default()).await
    }

    /// As `connect`, with an explicit pool size.
    pub async fn connect_sized(url: &str, size: PoolSize) -> Result<Store, StoreError> {
        let store = Store {
            pool: PgPoolOptions::new()
                .max_connections(size.max)
                .acquire_timeout(size.acquire_timeout)
                .connect(url)
                .await?,
        };
        let unsafe_role: bool = sqlx::query_scalar(
            "select rolsuper or rolbypassrls from pg_roles where rolname = current_user",
        )
        .fetch_one(&store.pool)
        .await?;
        if unsafe_role {
            return Err(StoreError::UnsafeRole);
        }
        Ok(store)
    }

    /// Skips the role check; only for running `migrate` with an elevated role.
    pub async fn connect_for_migration(url: &str) -> Result<Store, StoreError> {
        Ok(Store {
            pool: PgPool::connect(url).await?,
        })
    }

    #[doc(hidden)]
    pub fn from_pool(pool: PgPool) -> Store {
        Store { pool }
    }

    pub async fn migrate(&self) -> Result<(), StoreError> {
        sqlx::migrate!("./migrations").run(&self.pool).await?;
        Ok(())
    }

    /// Every query runs inside this transaction, so RLS sees the tenant and nothing else.
    pub async fn begin(&self, tenant: &TenantId) -> Result<Tx, StoreError> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("select set_config('mandate.tenant', $1, true)")
            .bind(tenant.as_str())
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    /// `tenants` has no RLS, so an org maps to its tenant before any tenant is set.
    pub async fn tenant_for_org(&self, org: &str) -> Result<Option<TenantId>, StoreError> {
        let id: Option<String> =
            sqlx::query_scalar("select id from tenants where workos_org_id = $1")
                .bind(org)
                .fetch_optional(&self.pool)
                .await?;
        Ok(id.map(|s| TenantId::parse(&s)).transpose()?)
    }

    /// The org's tenant, created as `id` if new; `None` if `id` already belongs to another org.
    pub async fn ensure_tenant(
        &self,
        org: &str,
        id: &TenantId,
    ) -> Result<Option<TenantId>, StoreError> {
        sqlx::query(
            "insert into tenants (id, workos_org_id) values ($1, $2) on conflict do nothing",
        )
        .bind(id.as_str())
        .bind(org)
        .execute(&self.pool)
        .await?;
        self.tenant_for_org(org).await
    }

    /// No tenant set: RLS tables read empty. Only for the RLS-free directory tables.
    pub async fn begin_untenanted(&self) -> Result<Tx, StoreError> {
        Ok(self.pool.begin().await?)
    }

    /// One sync runner at a time: a session advisory lock on a connection taken out of the
    /// pool, so dropping it (even on panic) closes the session and frees the lock.
    /// `None` if another runner holds it.
    pub async fn sync_lock(&self) -> Result<Option<sqlx::PgConnection>, StoreError> {
        let mut conn = self.pool.acquire().await?.detach();
        let got: bool = sqlx::query_scalar("select pg_try_advisory_lock($1)")
            .bind(SYNC_LOCK)
            .fetch_one(&mut conn)
            .await?;
        Ok(got.then_some(conn))
    }

    pub async fn directory_cursor(&self) -> Result<Option<String>, StoreError> {
        Ok(sqlx::query_scalar("select after from directory_cursor")
            .fetch_optional(&self.pool)
            .await?)
    }
}

/// Written in the event's own transaction, so an event is applied and passed exactly together.
pub async fn set_directory_cursor(tx: &mut Tx, after: &str) -> Result<(), StoreError> {
    sqlx::query(
        "insert into directory_cursor (id, after) values (true, $1) \
         on conflict (id) do update set after = excluded.after",
    )
    .bind(after)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// A missing email keeps the stored one. A changed email replaces the AuthKit link with
/// `workos_user` (even `None`): a link made for the old address must not survive it. An
/// unchanged email keeps an existing link when `workos_user` is `None`. Never links an AuthKit
/// user that another member already holds. True if it replaced or cleared an existing link.
pub async fn upsert_member(
    tx: &mut Tx,
    member: &MemberId,
    directory_user: &str,
    email: Option<&str>,
    workos_user: Option<&str>,
) -> Result<bool, StoreError> {
    // Locked first, so a sign-in linking this member meanwhile counts as a link replaced.
    let before: Option<Option<String>> = sqlx::query_scalar(
        "select workos_user_id from members \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 for update",
    )
    .bind(member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    let after: Option<String> = sqlx::query_scalar(
        "insert into members (tenant_id, id, workos_directory_user_id, email, workos_user_id) \
         select current_setting('mandate.tenant'), $1, $2, $3, \
           case when exists (select 1 from members m where m.tenant_id = current_setting('mandate.tenant', true) \
             and m.workos_user_id = $4 and m.id <> $1) then null else $4 end \
         on conflict (tenant_id, id) do update set workos_directory_user_id = excluded.workos_directory_user_id, \
           email = coalesce(excluded.email, members.email), \
           workos_user_id = case when excluded.email is not null and lower(excluded.email) is distinct from lower(members.email) \
             then excluded.workos_user_id else coalesce(excluded.workos_user_id, members.workos_user_id) end \
         returning workos_user_id",
    )
    .bind(member.as_str())
    .bind(directory_user)
    .bind(email)
    .bind(workos_user)
    .fetch_one(&mut **tx)
    .await?;
    Ok(before.flatten().is_some_and(|b| after.as_ref() != Some(&b)))
}

/// Links an AuthKit user to the one unlinked member with this (verified) email; `None` if
/// there is no such member or the email is ambiguous.
pub async fn link_member_by_email(
    tx: &mut Tx,
    email: &str,
    workos_user: &str,
) -> Result<Option<MemberId>, StoreError> {
    let id: Option<String> = sqlx::query_scalar(
        "update members set workos_user_id = $2 \
         where tenant_id = current_setting('mandate.tenant', true) and workos_user_id is null \
         and lower(email) = lower($1) \
         and (select count(*) from members m where m.tenant_id = current_setting('mandate.tenant', true) \
              and lower(m.email) = lower($1)) = 1 \
         returning id",
    )
    .bind(email)
    .bind(workos_user)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(id.map(|s| MemberId::parse(&s)).transpose()?)
}

/// Locks the cursor row; true if `event` is at or before it (already applied by someone).
pub async fn cursor_passed(tx: &mut Tx, event: &str) -> Result<bool, StoreError> {
    let after: Option<String> = sqlx::query_scalar("select after from directory_cursor for update")
        .fetch_optional(&mut **tx)
        .await?;
    Ok(after.is_some_and(|a| event <= a.as_str()))
}

pub async fn dead_letter(
    tx: &mut Tx,
    event: &str,
    event_type: &str,
    org: Option<&str>,
    error: &str,
) -> Result<(), StoreError> {
    sqlx::query(
        "insert into directory_dead_letters (event_id, event_type, org_id, error) \
         values ($1, $2, $3, $4) on conflict (event_id) do nothing",
    )
    .bind(event)
    .bind(event_type)
    .bind(org)
    .bind(error)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// The member's personal operator (`op-` + a hash of the member id), created if they have none.
/// One disabled by the member's removal is enabled again; any other disabled one stays disabled.
/// The app role cannot insert agents: a narrow database function does it.
pub async fn ensure_personal_agent(tx: &mut Tx, member: &MemberId) -> Result<(), StoreError> {
    sqlx::query("select ensure_personal_agent($1)")
        .bind(member.as_str())
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "update agents g set disabled = false, disabled_reason = null \
         where g.tenant_id = current_setting('mandate.tenant', true) and g.kind = 'personal' \
         and g.owner_member = $1 and g.disabled and g.disabled_reason = 'owner_removed' \
         and exists (select 1 from members m where m.tenant_id = g.tenant_id and m.id = $1)",
    )
    .bind(member.as_str())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// A person who left: no membership, no grants to them or their personal agent, no unspent
/// approval they asked for or gave, and their personal agent disabled. Others' requests stay: a teammate can still
/// approve them. Grants they gave others stay too (ORY-93 decision 4), `granted_by` naming them.
pub async fn remove_member(tx: &mut Tx, member: &MemberId) -> Result<(), StoreError> {
    let t = "current_setting('mandate.tenant', true)";
    for q in [
        // The member row first (its team rows go with it, by cascade): adding to a team locks the
        // member before its team row too, so the two never wait on each other in a cycle.
        format!("delete from members where tenant_id = {t} and id = $1"),
        format!(
            "delete from approvals where tenant_id = {t} and used_at is null \
             and (requested_by = $1 or approved_by = $1)"
        ),
        format!(
            "delete from grants where tenant_id = {t} \
             and principal_kind = 'member' and principal_id = $1"
        ),
        format!(
            // Whoever gave them: the agent is enabled again if its owner returns.
            "delete from grants where tenant_id = {t} and principal_kind = 'agent' \
             and principal_id in (select id from agents where tenant_id = {t} \
               and kind = 'personal' and owner_member = $1)"
        ),
        // Their app connections end with them (docs/tools.md 18.4); the account at Composio stays.
        format!(
            "delete from tool_connections where tenant_id = {t} \
             and owner_kind = 'member' and owner_id = $1"
        ),
        // Also team rows with no member row, left from before the foreign key (NOT VALID).
        format!("delete from team_members where tenant_id = {t} and member_id = $1"),
        format!("delete from sessions where tenant_id = {t} and member = $1"),
        format!(
            // An admin's earlier disable keeps its reason, so a return does not undo it.
            "update agents set disabled = true, \
             disabled_reason = case when disabled then disabled_reason else 'owner_removed' end \
             where tenant_id = {t} and kind = 'personal' and owner_member = $1"
        ),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(q))
            .bind(member.as_str())
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

/// The directory group's team, row-locked; `Some(true)` if new. `None` if a team made in
/// Mandate holds the id: the directory never takes one over.
pub async fn upsert_team(
    tx: &mut Tx,
    team: &TeamId,
    workos_group: &str,
) -> Result<Option<bool>, StoreError> {
    Ok(sqlx::query_scalar(
        "insert into teams (tenant_id, id, workos_group_id) values (current_setting('mandate.tenant'), $1, $2) \
         on conflict (tenant_id, id) do update set workos_group_id = excluded.workos_group_id \
         where teams.workos_group_id is not null returning xmax = 0",
    )
    .bind(team.as_str())
    .bind(workos_group)
    .fetch_optional(&mut **tx)
    .await?)
}

/// A deleted team: no members, no grants to it or its bots, no unspent approval on its bots,
/// and its bots disabled (kept, not deleted, so their audit and conversations still resolve).
/// True if the team existed.
pub async fn delete_team(tx: &mut Tx, team: &TeamId) -> Result<bool, StoreError> {
    let t = "current_setting('mandate.tenant', true)";
    let bots = format!("select id from agents where tenant_id = {t} and owner_team = $1");
    for q in [
        format!("delete from team_members where tenant_id = {t} and team_id = $1"),
        format!(
            "delete from grants where tenant_id = {t} and principal_kind = 'team' and principal_id = $1"
        ),
        format!(
            "delete from grants where tenant_id = {t} and principal_kind = 'agent' and principal_id in ({bots})"
        ),
        format!(
            "delete from approvals where tenant_id = {t} and used_at is null and agent in ({bots})"
        ),
        format!(
            // A bot an admin disabled keeps that reason; a paused one is off for good, never resumed.
            "update agents set disabled = true, \
             disabled_reason = case when disabled and disabled_reason is distinct from 'paused' \
               then disabled_reason else 'owner_removed' end \
             where tenant_id = {t} and owner_team = $1"
        ),
    ] {
        sqlx::query(sqlx::AssertSqlSafe(q))
            .bind(team.as_str())
            .execute(&mut **tx)
            .await?;
    }
    let gone = sqlx::query(
        "delete from teams where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(team.as_str())
    .execute(&mut **tx)
    .await?;
    Ok(gone.rows_affected() > 0)
}

/// Leaving also drops the unspent approvals the member asked for or gave on the team's agents.
/// True if membership changed (joined, or left).
pub async fn set_team_member(
    tx: &mut Tx,
    team: &TeamId,
    member: &MemberId,
    present: bool,
) -> Result<bool, StoreError> {
    let qs: &[&str] = if present {
        &["insert into team_members (tenant_id, team_id, member_id) \
           values (current_setting('mandate.tenant'), $1, $2) on conflict do nothing"]
    } else {
        &[
            "delete from team_members where tenant_id = current_setting('mandate.tenant', true) \
             and team_id = $1 and member_id = $2",
            "delete from approvals where tenant_id = current_setting('mandate.tenant', true) \
             and used_at is null and (requested_by = $2 or approved_by = $2) \
             and agent in (select id from agents where tenant_id = current_setting('mandate.tenant', true) \
               and owner_team = $1)",
        ]
    };
    let mut changed = false;
    for (i, &q) in qs.iter().enumerate() {
        let r = sqlx::query(q)
            .bind(team.as_str())
            .bind(member.as_str())
            .execute(&mut **tx)
            .await?;
        // The first statement is the membership row itself.
        changed |= i == 0 && r.rows_affected() > 0;
    }
    Ok(changed)
}

pub async fn member_for_workos_user(
    tx: &mut Tx,
    workos_user: &str,
) -> Result<Option<MemberId>, StoreError> {
    let id: Option<String> = sqlx::query_scalar(
        "select id from members where workos_user_id = $1 and tenant_id = current_setting('mandate.tenant', true)",
    )
    .bind(workos_user)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(id.map(|s| MemberId::parse(&s)).transpose()?)
}

/// The member's own personal agent, or a bot of a team they belong to; never a disabled one.
pub async fn may_use_agent(
    tx: &mut Tx,
    member: &MemberId,
    agent: &AgentId,
) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(
        "select exists (select 1 from agents g where g.id = $1 and not g.disabled \
           and g.tenant_id = current_setting('mandate.tenant', true) \
           and (g.owner_member = $2 or exists (select 1 from team_members tm \
             where tm.tenant_id = current_setting('mandate.tenant', true) \
             and tm.team_id = g.owner_team and tm.member_id = $2)))",
    )
    .bind(agent.as_str())
    .bind(member.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

/// Whether this tenant's agent is disabled (paused, removed, or its owner gone); false for an
/// unknown one, which the gate refuses on its own.
pub async fn agent_disabled(tx: &mut Tx, agent: &AgentId) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(
        "select exists (select 1 from agents where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 and disabled)",
    )
    .bind(agent.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

/// `None` if the agent is not in this tenant or is disabled.
pub async fn agent_parents(
    tx: &mut Tx,
    agent: &AgentId,
) -> Result<Option<Vec<Parent>>, StoreError> {
    let row = sqlx::query("select owner_member, owner_team from agents where id = $1 and not disabled and tenant_id = current_setting('mandate.tenant', true)")
        .bind(agent.as_str())
        .fetch_optional(&mut **tx)
        .await?;
    let Some(row) = row else { return Ok(None) };
    let mut parents = Vec::new();
    if let Some(m) = row.get::<Option<String>, _>("owner_member") {
        parents.push(Parent::Member(MemberId::parse(&m)?));
    }
    if let Some(t) = row.get::<Option<String>, _>("owner_team") {
        parents.push(Parent::Team(TeamId::parse(&t)?));
    }
    Ok(Some(parents))
}

/// The agent and its parents as `(principal_kind, principal_id)` columns, for matching grants.
pub fn principals(agent: &AgentId, parents: &[Parent]) -> (Vec<String>, Vec<String>) {
    let mut kinds = vec!["agent".to_owned()];
    let mut ids = vec![agent.to_string()];
    for p in parents {
        let (k, id) = match p {
            Parent::Member(m) => ("member", m.to_string()),
            Parent::Team(t) => ("team", t.to_string()),
        };
        kinds.push(k.to_owned());
        ids.push(id);
    }
    (kinds, ids)
}

/// A grant to the agent or to any parent counts; `now == expires_at` is already expired.
pub async fn live_grant(
    tx: &mut Tx,
    agent: &AgentId,
    parents: &[Parent],
    tool: &ToolId,
    now: OffsetDateTime,
) -> Result<GrantState, StoreError> {
    let (kinds, ids) = principals(agent, parents);
    let row = sqlx::query(
        "select count(*) as n, coalesce(bool_or(standing), false) as standing from grants \
         where tool = $1 and expires_at > $2 and tenant_id = current_setting('mandate.tenant', true) \
         and (principal_kind, principal_id) in (select * from unnest($3::text[], $4::text[]))",
    )
    .bind(tool.as_str())
    .bind(now)
    .bind(&kinds)
    .bind(&ids)
    .fetch_one(&mut **tx)
    .await?;
    Ok(GrantState {
        granted: row.get::<i64, _>("n") > 0,
        standing: row.get("standing"),
    })
}

/// The exact call an approval is for (docs/channels.md, section 8): only this agent, speaker,
/// conversation, tool and argument set can spend it.
#[derive(Debug, Clone, Copy)]
pub struct ApprovalCall<'a> {
    pub agent: &'a AgentId,
    /// The speaker of the turn that made the call.
    pub member: &'a MemberId,
    pub tool: &'a ToolId,
    pub args: &'a serde_json::Value,
    /// `None` outside a conversation (a direct MCP client).
    pub conversation: Option<Uuid>,
}

impl ApprovalCall<'_> {
    /// SHA-256 of the canonical JSON of the whole call, hashed as `gate::args_hash` hashes args.
    pub fn binding(&self) -> [u8; 32] {
        self.binding_for(None)
    }

    /// The binding of this call as scheduled run `run` makes it (tools.md 4.3): its principal is
    /// `agent:<run>`, so only that run can spend it, never its creator's own turn.
    pub fn binding_for(&self, run: Option<Uuid>) -> [u8; 32] {
        let principal = match run {
            Some(r) => format!("agent:{r}"),
            None => self.member.as_str().to_owned(),
        };
        crate::gate::args_hash(&serde_json::json!({
            "agent": self.agent.as_str(),
            "args": self.args,
            "conversation": self.conversation.map(|c| c.to_string()),
            "principal": principal,
            "tool": self.tool.as_str(),
        }))
    }
}

/// Single use, and only by the exact call it was asked for (its `binding`): the UPDATE spends
/// the row atomically, so concurrent callers cannot both win. An approval from before bindings
/// (`binding` null) is never spent. The approver must still be allowed to use the agent (the
/// `may_use_agent` rule), and for a team bot someone other than the requester. Returns the spent
/// approval and who gave it.
pub async fn consume_approval(
    tx: &mut Tx,
    call: &ApprovalCall<'_>,
    now: OffsetDateTime,
) -> Result<Option<(Uuid, MemberId)>, StoreError> {
    consume_approval_as(tx, call, None, now).await
}

/// `consume_approval` for a call of scheduled run `run` (its binding names the run); `None` is a
/// member's turn.
pub async fn consume_approval_as(
    tx: &mut Tx,
    call: &ApprovalCall<'_>,
    run: Option<Uuid>,
    now: OffsetDateTime,
) -> Result<Option<(Uuid, MemberId)>, StoreError> {
    let r: Option<(Uuid, String)> = sqlx::query_as(concat!(
        "update approvals set used_at = $4 where tenant_id = current_setting('mandate.tenant', true) and id = ( \
           select a.id from approvals a where a.agent = $1 and a.tool = $2 and a.binding = $3 and a.tenant_id = current_setting('mandate.tenant', true) \
           and a.requested_by = $5 and a.approved_by is not null and a.used_at is null and a.expires_at > $4 \
           and exists (select 1 from agents g where g.id = a.agent and not g.disabled \
             and g.tenant_id = current_setting('mandate.tenant', true) \
             and (g.owner_member = a.approved_by or (a.approved_by <> a.requested_by \
               and ",
        team_approver!("a.approved_by"),
        "))) \
           limit 1 for update of a skip locked) \
         returning id, approved_by",
    ))
    .bind(call.agent.as_str())
    .bind(call.tool.as_str())
    .bind(call.binding_for(run).as_slice())
    .bind(now)
    .bind(call.member.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    r.map(|(id, by)| Ok((id, MemberId::parse(&by)?)))
        .transpose()
}

/// Reuses this exact call's unexpired pending approval instead of piling up rows; one from before
/// bindings is never reused, so it is asked again. The args are stored for the approver to see. A
/// new approval publishes `approval.requested.v1` in the same transaction; a reused one publishes
/// nothing. `None`: the requester already has `ASKS_PER_HOUR` unanswered asks of this agent open.
pub async fn request_approval(
    tx: &mut Tx,
    call: &ApprovalCall<'_>,
    now: OffsetDateTime,
) -> Result<Option<Uuid>, StoreError> {
    request_approval_as(tx, call, None, now).await
}

/// `request_approval` for a call of scheduled run `run`: requested by its creator (`call.member`),
/// with `run` recorded and bound, so only that run can spend it.
pub async fn request_approval_as(
    tx: &mut Tx,
    call: &ApprovalCall<'_>,
    run: Option<Uuid>,
    now: OffsetDateTime,
) -> Result<Option<Uuid>, StoreError> {
    let binding = call.binding_for(run);
    // ponytail: two concurrent identical asks can both insert (a harmless extra row); add a
    // partial unique index if that ever matters.
    let pending: Option<Uuid> = sqlx::query_scalar(
        "select id from approvals where tenant_id = current_setting('mandate.tenant', true) \
         and binding = $1 and agent = $2 and requested_by = $3 \
         and approved_by is null and denied_by is null and used_at is null and expires_at > $4 limit 1",
    )
    .bind(binding.as_slice())
    .bind(call.agent.as_str())
    .bind(call.member.as_str())
    .bind(now)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(id) = pending {
        return Ok(Some(id));
    }
    // Only asks still waiting on a decider count: those are what floods the deciders, and an
    // answered one (say an approved code.run) frees its slot.
    // ponytail: concurrent asks can each pass the count; the cap is a bound, not exact.
    let opened: i64 = sqlx::query_scalar(
        "select count(*) from approvals where tenant_id = current_setting('mandate.tenant', true) \
         and agent = $1 and requested_by = $2 and expires_at > $3 \
         and approved_by is null and denied_by is null and used_at is null",
    )
    .bind(call.agent.as_str())
    .bind(call.member.as_str())
    .bind(now)
    .fetch_one(&mut **tx)
    .await?;
    if opened >= ASKS_PER_HOUR {
        return Ok(None);
    }
    let id = Uuid::new_v4();
    sqlx::query(
        "insert into approvals (tenant_id, id, agent, tool, args, args_hash, binding, requested_by, expires_at, conversation, run) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(id)
    .bind(call.agent.as_str())
    .bind(call.tool.as_str())
    .bind(sqlx::types::Json(call.args))
    .bind(crate::gate::args_hash(call.args).as_slice())
    .bind(binding.as_slice())
    .bind(call.member.as_str())
    .bind(now + APPROVAL_TTL)
    .bind(call.conversation.map(|c| c.to_string()))
    .bind(run)
    .execute(&mut **tx)
    .await?;
    crate::events::publish(
        tx,
        crate::events::Event::ApprovalRequested {
            approval: id,
            agent: call.agent.clone(),
            tool: Some(call.tool.clone()),
        },
    )
    .await?;
    Ok(Some(id))
}

/// `spaces.guest_tool_calls` for this space (its own row, else the org's): true when guests are
/// refused rather than asked. Read in the gate's transaction (docs/settings.md); the settings
/// routes store only valid values.
pub async fn guests_refused(tx: &mut Tx, space: &SpaceId) -> Result<bool, StoreError> {
    let g = crate::settings::guest_tool_calls(tx, Some(space)).await?;
    Ok(g == crate::settings::GuestToolCalls::Refuse)
}

/// A member of this tenant, whatever agents they may use.
pub async fn is_member(tx: &mut Tx, member: &MemberId) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(
        "select exists (select 1 from members where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
    )
    .bind(member.as_str())
    .fetch_one(&mut **tx)
    .await?)
}

/// `None` if there is no such approval in this tenant.
pub async fn approval_details(
    tx: &mut Tx,
    approval: Uuid,
) -> Result<Option<ApprovalDetails>, StoreError> {
    let row: Option<(
        String,
        String,
        sqlx::types::Json<serde_json::Value>,
        String,
        OffsetDateTime,
    )> = sqlx::query_as(
        "select agent, tool, args, requested_by, expires_at from approvals \
             where id = $1 and tenant_id = current_setting('mandate.tenant', true)",
    )
    .bind(approval)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((agent, tool, args, requested_by, expires_at)) = row else {
        return Ok(None);
    };
    Ok(Some(ApprovalDetails {
        agent: AgentId::parse(&agent)?,
        tool: ToolId::parse(&tool)?,
        args: args.0,
        requested_by: MemberId::parse(&requested_by)?,
        expires_at,
    }))
}

pub async fn audit(tx: &mut Tx, e: &AuditEntry) -> Result<(), StoreError> {
    audit_in(tx, e, None).await
}

/// An audit row for a call decided in a channel `space` (null on the web).
pub async fn audit_in(
    tx: &mut Tx,
    e: &AuditEntry,
    space: Option<&SpaceId>,
) -> Result<(), StoreError> {
    audit_as(tx, e, space, None, None).await.map(drop)
}

/// An audit row for a call of scheduled run `run` (`principal_kind = 'agent'`, `member` = its
/// creator), or a member's call when `None` (tools.md 4.3), made in `conversation` (the turn's).
/// Returns the row's id.
pub async fn audit_as(
    tx: &mut Tx,
    e: &AuditEntry,
    space: Option<&SpaceId>,
    run: Option<Uuid>,
    conversation: Option<Uuid>,
) -> Result<i64, StoreError> {
    let kind = if run.is_some() { "agent" } else { "member" };
    sqlx::query_scalar(
        "insert into audit (tenant_id, agent, member, tool, args_hash, decision, reason, approval_id, approved_by, space, principal_kind, run, conversation) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) \
         returning id",
    )
    .bind(e.agent.as_str())
    .bind(e.member.as_str())
    .bind(e.tool.as_str())
    .bind(e.args_hash.as_slice())
    .bind(&e.decision)
    .bind(&e.reason)
    .bind(e.approval_id)
    .bind(e.approved_by.as_ref().map(MemberId::as_str))
    .bind(space.map(SpaceId::as_str))
    .bind(kind)
    .bind(run)
    .bind(conversation)
    .fetch_one(&mut **tx)
    .await
    .map_err(StoreError::from)
}

#[cfg(test)]
mod pool_size_tests {
    use super::PoolSize;

    #[test]
    fn unset_or_blank_is_the_default() {
        assert_eq!(PoolSize::parse(None).unwrap(), PoolSize::default());
        assert_eq!(PoolSize::parse(Some("  ")).unwrap(), PoolSize::default());
        assert_eq!(PoolSize::default().max, 25);
    }

    #[test]
    fn a_number_in_range_sets_the_max() {
        assert_eq!(PoolSize::parse(Some(" 40 ")).unwrap().max, 40);
        assert_eq!(PoolSize::parse(Some("2")).unwrap().max, 2);
        assert_eq!(PoolSize::parse(Some("200")).unwrap().max, 200);
    }

    #[test]
    fn anything_else_is_refused() {
        for bad in ["0", "1", "201", "-5", "ten", "2.5"] {
            assert!(PoolSize::parse(Some(bad)).is_err(), "{bad}");
        }
    }
}
