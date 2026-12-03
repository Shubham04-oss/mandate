//! What the gate needs to decide a Composio call, read in its transaction (docs/tools.md 18.2):
//! the tenant's enabled apps, the agent's Composio grants, the allow lists, and which
//! connections apply. Loaded once per listing, so a large app costs no query per action.
use super::{App, Column, PREFIX};
use crate::ids::{AgentId, MemberId, ToolId};
use crate::policy::Parent;
use crate::store::{GrantState, StoreError, Tx, principals};
use sqlx::Row;
use std::collections::{HashMap, HashSet};
use time::OffsetDateTime;

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Each member connects their own account.
    Member,
    /// One shared account for the org.
    Org,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Member => "member",
            Mode::Org => "org",
        }
    }

    fn parse(s: &str) -> Option<Mode> {
        match s {
            "member" => Some(Mode::Member),
            "org" => Some(Mode::Org),
            _ => None,
        }
    }
}

/// An app's access preset (ORY-233): the last preset an admin chose. Choosing one ticks the
/// actions it covers on the allow list then, so an action Composio adds later still asks until
/// the preset is chosen again (docs/security.md, ORY-233).
#[derive(
    Debug,
    Clone,
    Copy,
    Default,
    PartialEq,
    Eq,
    serde::Serialize,
    serde::Deserialize,
    schemars::JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    /// Every action asks unless ticked on the allow list.
    #[default]
    Ask,
    /// Actions Composio tags read-only run unasked; the rest ask.
    Read,
    /// Every action but a destructive one runs unasked.
    ReadWrite,
    /// An admin ticked actions one by one since; never chosen through the preset route.
    Custom,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::Ask => "ask",
            Level::Read => "read",
            Level::ReadWrite => "read_write",
            Level::Custom => "custom",
        }
    }

    fn parse(s: &str) -> Option<Level> {
        match s {
            "ask" => Some(Level::Ask),
            "read" => Some(Level::Read),
            "read_write" => Some(Level::ReadWrite),
            "custom" => Some(Level::Custom),
            _ => None,
        }
    }

    /// Whether choosing the preset ticks an action in this column; a destructive one never.
    pub fn ticks(self, column: Column) -> bool {
        matches!(
            (self, column),
            (Level::Read, Column::Read) | (Level::ReadWrite, Column::Read | Column::Write)
        )
    }
}

/// The app's access preset; `Ask` for an app that is not enabled.
pub async fn app_level(tx: &mut Tx, app: &App) -> Result<Level, StoreError> {
    let l: Option<String> = sqlx::query_scalar(
        "select access from tool_apps where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    // An unknown stored value is the strictest preset.
    Ok(l.as_deref().and_then(Level::parse).unwrap_or_default())
}

/// The app's mode if it is enabled in this tenant.
pub async fn app_mode(tx: &mut Tx, app: &App) -> Result<Option<Mode>, StoreError> {
    let m: Option<String> = sqlx::query_scalar(
        "select mode from tool_apps where tenant_id = current_setting('mandate.tenant', true) and app = $1",
    )
    .bind(app.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    Ok(m.as_deref().and_then(Mode::parse))
}

/// The member a personal agent works for; `None` for a team bot or any other agent.
pub async fn personal_owner(tx: &mut Tx, agent: &AgentId) -> Result<Option<MemberId>, StoreError> {
    let m: Option<Option<String>> = sqlx::query_scalar(
        "select owner_member from agents where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 and kind = 'personal'",
    )
    .bind(agent.as_str())
    .fetch_optional(&mut **tx)
    .await?;
    m.flatten()
        .map(|m| MemberId::parse(&m))
        .transpose()
        .map_err(Into::into)
}

/// The account a call of this agent uses for the app: its owner's in `member` mode, the org's in
/// `org` mode; `None` when there is none. Looked up here, never taken from the agent.
pub async fn account_for(
    tx: &mut Tx,
    agent: &AgentId,
    app: &App,
) -> Result<Option<(String, Option<MemberId>)>, StoreError> {
    let Some(mode) = app_mode(tx, app).await? else {
        return Ok(None);
    };
    let owner = match mode {
        Mode::Member => match personal_owner(tx, agent).await? {
            Some(m) => Some(m),
            None => return Ok(None),
        },
        Mode::Org => None,
    };
    let account: Option<String> = sqlx::query_scalar(
        "select account from tool_connections where tenant_id = current_setting('mandate.tenant', true) \
         and app = $1 and status = 'active' and owner_kind = $2 and owner_id is not distinct from $3",
    )
    .bind(app.as_str())
    .bind(mode.as_str())
    .bind(owner.as_ref().map(MemberId::as_str))
    .fetch_optional(&mut **tx)
    .await?;
    Ok(account.map(|a| (a, owner)))
}

/// One agent's Composio access at one moment.
#[derive(Debug, Default, Clone)]
pub struct Access {
    apps: HashMap<String, Mode>,
    /// Live grants naming a Composio app or action, to the agent or a parent: id -> standing.
    grants: HashMap<String, bool>,
    allowed: HashSet<String>,
    /// Allow-listed actions that were tagged read when ticked (ORY-228).
    read_ticks: HashSet<String>,
    /// Apps where the agent's owner has an active connection.
    own: HashSet<String>,
    /// Apps with an active org connection.
    org: HashSet<String>,
}

impl Access {
    pub async fn load(
        tx: &mut Tx,
        agent: &AgentId,
        parents: &[Parent],
        now: OffsetDateTime,
    ) -> Result<Access, StoreError> {
        let rows = sqlx::query(
            "select app, mode from tool_apps where tenant_id = current_setting('mandate.tenant', true)",
        )
        .fetch_all(&mut **tx)
        .await?;
        let apps: HashMap<String, Mode> = rows
            .iter()
            .filter_map(|r| {
                let mode: String = r.get("mode");
                Some((r.get("app"), Mode::parse(&mode)?))
            })
            .collect();

        if apps.is_empty() {
            return Ok(Access::default());
        }
        let (kinds, ids) = principals(agent, parents);
        let grants = sqlx::query(
            "select tool, bool_or(standing) as standing from grants \
             where tenant_id = current_setting('mandate.tenant', true) and expires_at > $1 \
             and starts_with(tool, $2) \
             and (principal_kind, principal_id) in (select * from unnest($3::text[], $4::text[])) \
             group by tool",
        )
        .bind(now)
        .bind(PREFIX)
        .bind(&kinds)
        .bind(&ids)
        .fetch_all(&mut **tx)
        .await?
        .iter()
        .map(|r| (r.get("tool"), r.get("standing")))
        .collect();
        let ticks: Vec<(String, bool)> = sqlx::query_as(
            "select tool, read from tool_app_allowed where tenant_id = current_setting('mandate.tenant', true)",
        )
        .fetch_all(&mut **tx)
        .await?;
        let read_ticks = ticks
            .iter()
            .filter(|(_, read)| *read)
            .map(|(t, _)| t.clone())
            .collect();
        let allowed = ticks.into_iter().map(|(t, _)| t).collect();
        let owner = personal_owner(tx, agent).await?;
        let rows = sqlx::query(
            "select app, owner_kind from tool_connections \
             where tenant_id = current_setting('mandate.tenant', true) and status = 'active' \
             and (owner_kind = 'org' or owner_id = $1)",
        )
        .bind(owner.as_ref().map(MemberId::as_str))
        .fetch_all(&mut **tx)
        .await?;
        let (mut own, mut org) = (HashSet::new(), HashSet::new());
        for r in rows {
            let kind: String = r.get("owner_kind");
            let app: String = r.get("app");
            if kind == "org" {
                org.insert(app)
            } else {
                own.insert(app)
            };
        }
        Ok(Access {
            apps,
            grants,
            allowed,
            read_ticks,
            own,
            org,
        })
    }

    /// Cedar's `granted` and `standing` for one action (docs/tools.md 18.2).
    pub fn grant(&self, app: &App, tool: &ToolId) -> GrantState {
        let Some(mode) = self.apps.get(app.as_str()) else {
            return GrantState::default();
        };
        let action = self.grants.get(tool.as_str()).copied();
        let whole = self.grants.get(&format!("{PREFIX}{app}")).copied();
        let own = *mode == Mode::Member && self.own.contains(app.as_str());
        let granted = action.is_some() || whole.is_some() || own;
        let standing = granted
            && (action == Some(true)
                || whole == Some(true)
                || self.allowed.contains(tool.as_str()));
        GrantState { granted, standing }
    }

    /// Whether a person ticked this action while Composio tagged it read (ORY-228).
    pub fn ticked_as_read(&self, tool: &ToolId) -> bool {
        self.read_ticks.contains(tool.as_str())
    }

    /// Whether a connection applies to this agent for the app, so its actions are listed.
    pub fn connected(&self, app: &App) -> bool {
        match self.apps.get(app.as_str()) {
            Some(Mode::Member) => self.own.contains(app.as_str()),
            Some(Mode::Org) => self.org.contains(app.as_str()),
            None => false,
        }
    }

    /// The enabled apps a connection applies to, in slug order.
    pub fn connected_apps(&self) -> Vec<App> {
        let mut out: Vec<App> = self
            .apps
            .keys()
            .filter_map(|a| App::parse(a).ok())
            .filter(|a| self.connected(a))
            .collect();
        out.sort();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app() -> App {
        App::parse("gmail").unwrap()
    }
    fn send() -> ToolId {
        ToolId::parse("composio.gmail.send_email").unwrap()
    }
    fn access(mode: Mode) -> Access {
        Access {
            apps: [("gmail".to_owned(), mode)].into(),
            ..Access::default()
        }
    }
    fn gs(granted: bool, standing: bool) -> GrantState {
        GrantState { granted, standing }
    }

    #[test]
    fn a_disabled_app_is_never_granted_whatever_the_grants() {
        let mut a = Access::default();
        a.grants.insert("composio.gmail".into(), true);
        a.grants.insert("composio.gmail.send_email".into(), true);
        a.allowed.insert("composio.gmail.send_email".into());
        a.own.insert("gmail".into());
        assert_eq!(a.grant(&app(), &send()), gs(false, false));
        assert!(!a.connected(&app()));
    }

    #[test]
    fn your_own_connection_grants_your_agent_asking() {
        let mut a = access(Mode::Member);
        assert_eq!(a.grant(&app(), &send()), gs(false, false));
        a.own.insert("gmail".into());
        assert_eq!(a.grant(&app(), &send()), gs(true, false));
        assert!(a.connected(&app()));
    }

    #[test]
    fn an_own_connection_grants_nothing_in_org_mode() {
        let mut a = access(Mode::Org);
        a.own.insert("gmail".into());
        assert_eq!(a.grant(&app(), &send()), gs(false, false));
        assert!(!a.connected(&app()));
        a.org.insert("gmail".into());
        // Connected, but an org connection still needs a grant.
        assert!(a.connected(&app()));
        assert_eq!(a.grant(&app(), &send()), gs(false, false));
    }

    #[test]
    fn an_app_grant_covers_its_actions() {
        let mut a = access(Mode::Org);
        a.grants.insert("composio.gmail".into(), false);
        assert_eq!(a.grant(&app(), &send()), gs(true, false));
        a.grants.insert("composio.gmail".into(), true);
        assert_eq!(a.grant(&app(), &send()), gs(true, true));
    }

    #[test]
    fn an_action_grant_covers_only_that_action() {
        let mut a = access(Mode::Org);
        a.grants.insert("composio.gmail.send_email".into(), true);
        assert_eq!(a.grant(&app(), &send()), gs(true, true));
        let other = ToolId::parse("composio.gmail.fetch_emails").unwrap();
        assert_eq!(a.grant(&app(), &other), gs(false, false));
    }

    #[test]
    fn the_allow_list_stands_only_where_granted() {
        let mut a = access(Mode::Member);
        a.allowed.insert("composio.gmail.send_email".into());
        // Ticked, but this agent has no grant and no connection: nothing.
        assert_eq!(a.grant(&app(), &send()), gs(false, false));
        a.own.insert("gmail".into());
        assert_eq!(a.grant(&app(), &send()), gs(true, true));
    }

    #[test]
    fn another_apps_grant_does_not_leak() {
        let mut a = access(Mode::Org);
        a.grants.insert("composio.gmailx".into(), true);
        a.grants.insert("composio.github".into(), true);
        assert_eq!(a.grant(&app(), &send()), gs(false, false));
    }

    #[test]
    fn levels_round_trip_and_an_unknown_one_is_refused() {
        for l in [Level::Ask, Level::Read, Level::ReadWrite, Level::Custom] {
            assert_eq!(Level::parse(l.as_str()), Some(l));
            assert_eq!(serde_json::to_value(l).unwrap(), l.as_str());
        }
        assert_eq!(Level::parse("write"), None);
        assert_eq!(Level::default(), Level::Ask);
    }

    #[test]
    fn a_preset_ticks_its_columns_and_never_a_destructive_action() {
        use Column::*;
        let ticked = |l: Level| [Read, Write, Destructive].map(|c| l.ticks(c));
        assert_eq!(ticked(Level::Ask), [false, false, false]);
        assert_eq!(ticked(Level::Read), [true, false, false]);
        assert_eq!(ticked(Level::ReadWrite), [true, true, false]);
        assert_eq!(ticked(Level::Custom), [false, false, false]);
    }
}
