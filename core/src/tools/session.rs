//! `web.session.*`, the `browser_sessions` store and the session sweep (docs/tools.md 3.2). A
//! session outlives one call; only the speaker who opened it, in the same agent and conversation,
//! drives it. Rows are bookkeeping that mirrors AgentCore: they publish no event.
use super::browser::{check_url, parse_url, reject_nul, tool_id};
use super::{GrantRule, Standing, Tool, ToolError};
use crate::assertion::Assertion;
use crate::documents::{Documents, Read};
use crate::events::TaskOutcome;
use crate::ids::{MemberId, TenantId, ToolId};
use crate::pending;
use crate::policy::Effect;
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use time::format_description::well_known::Rfc3339;
use time::{Duration, OffsetDateTime};
use tracing::Instrument;
use tracing::field::Empty;
use url::Url;
use uuid::Uuid;

const TTL: Duration = Duration::minutes(30);
const IDLE: Duration = Duration::minutes(10);
const PER_CONVERSATION: i64 = 2;
const PER_TENANT: i64 = 10;
const MAX_TEXT_CHARS: usize = 100_000;
const MAX_ACTIONS: usize = 20;
const MAX_FIELD_CHARS: usize = 2000;
// An open's start, insert and visit, then a bounded close and stop, end before the 60 s MCP timeout.
const OPEN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(50);

/// What a running session is to AgentCore: never sent to eve, an event or a span.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Started {
    pub session: String,
    /// The CDP target of the tab the core drives.
    pub page_target: String,
}

/// The tab after a call: untrusted text, and the host only (a full URL can carry tokens).
#[derive(Debug, Clone)]
pub struct SessionPage {
    pub title: String,
    pub text: String,
    pub host: String,
}

/// One step of `web.session.act`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Click {
        selector: String,
    },
    Fill {
        selector: String,
        value: String,
    },
    Select {
        selector: String,
        value: String,
    },
    Press {
        key: String,
    },
    Submit {
        #[serde(default)]
        selector: Option<String>,
    },
    /// Only to the session's hosts.
    Navigate {
        url: String,
    },
}

/// AgentCore Browser for sessions that outlive one call. Each method holds at most one CDP
/// connection, closed when it returns or is cancelled; none of them stops the session but `stop`.
#[async_trait]
pub trait SessionBackend: Send + Sync {
    /// Starts a session (`id` as its client token) with one blank tab.
    async fn start(&self, id: Uuid) -> Result<Started, ToolError>;
    /// Navigates the tab to `url` and reads it; only `hosts` are ever loaded.
    async fn visit(
        &self,
        s: &Started,
        url: &Url,
        hosts: &[String],
    ) -> Result<SessionPage, ToolError>;
    async fn read(&self, s: &Started, hosts: &[String]) -> Result<SessionPage, ToolError>;
    async fn act(
        &self,
        s: &Started,
        actions: &[Action],
        hosts: &[String],
    ) -> Result<SessionPage, ToolError>;
    /// Idempotent; a session already gone counts as stopped.
    async fn stop(&self, session: &str) -> Result<(), ToolError>;
    /// Automation on (the agent drives) or off (a person drives the live view).
    async fn set_automation(&self, session: &str, enabled: bool) -> Result<(), ToolError>;
    /// A presigned live view URL that must be opened within `lifetime`: a bearer credential for a
    /// person's browser only.
    async fn live_url(
        &self,
        session: &str,
        lifetime: std::time::Duration,
    ) -> Result<String, ToolError>;
}

/// One `browser_sessions` row.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Row {
    pub id: Uuid,
    pub agent: String,
    pub member: String,
    pub conversation: Option<Uuid>,
    pub backend_session: String,
    pub page_target: String,
    /// The hosts it may load, the opened one first.
    pub hosts: Vec<String>,
    pub state: String,
    pub expires_at: OffsetDateTime,
    pub last_used_at: OffsetDateTime,
}

impl Row {
    fn started(&self) -> Started {
        Started {
            session: self.backend_session.clone(),
            page_target: self.page_target.clone(),
        }
    }

    /// Past its TTL, or idle too long while the agent drives it: as good as closed.
    pub fn lapsed(&self, now: OffsetDateTime) -> bool {
        now >= self.expires_at || (self.state == "open" && now - self.last_used_at >= IDLE)
    }
}

const COLUMNS: &str = "id, agent, member, conversation, backend_session, page_target, hosts, \
                       state, expires_at, last_used_at";

/// The row, locked for a short write; `None` if this tenant has none.
pub async fn lock(tx: &mut Tx, id: Uuid) -> Result<Option<Row>, StoreError> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {COLUMNS} from browser_sessions \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 for update"
    )))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?)
}

/// The row, unlocked, for a caller that only reads it; `None` if this tenant has none.
pub async fn get(tx: &mut Tx, id: Uuid) -> Result<Option<Row>, StoreError> {
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "select {COLUMNS} from browser_sessions \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1"
    )))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?)
}

/// Closes a session that is not closed yet; the caller (or the sweep) stops it after commit.
pub async fn close(tx: &mut Tx, id: Uuid, reason: &str) -> Result<bool, StoreError> {
    Ok(sqlx::query(
        "update browser_sessions set state = 'closed', closed_at = now(), closed_reason = $2 \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1 and state <> 'closed'",
    )
    .bind(id)
    .bind(reason)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        == 1)
}

/// In a member's removal transaction: every session they opened is closed at commit; the sweep
/// then stops them at AgentCore.
pub async fn close_for_member(tx: &mut Tx, member: &MemberId) -> Result<(), StoreError> {
    sqlx::query(
        "update browser_sessions set state = 'closed', closed_at = now(), \
         closed_reason = 'member_removed' \
         where tenant_id = current_setting('mandate.tenant', true) and member = $1 \
         and state <> 'closed'",
    )
    .bind(member.as_str())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn mark_stopped(store: &Store, tenant: &TenantId, id: Uuid) -> Result<(), StoreError> {
    let mut tx = store.begin(tenant).await?;
    sqlx::query(
        "update browser_sessions set stopped_at = now() \
         where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Stops a closed session at AgentCore and records it; a failure is left to the sweep.
async fn stop_now(
    store: &Store,
    backend: &dyn SessionBackend,
    tenant: &TenantId,
    id: Uuid,
    session: &str,
) {
    match backend.stop(session).await {
        Ok(()) => {
            if let Err(e) = mark_stopped(store, tenant, id).await {
                tracing::warn!(error = %e, "browser session stop not recorded");
            }
        }
        Err(e) => tracing::warn!(error = %e, "browser session stop failed; the sweep retries"),
    }
}

/// Closes a half-opened session's row (if it was recorded) and stops it at AgentCore; what fails
/// is left to the sweep (a row) or AgentCore's own TTL (no row).
async fn abandon(
    store: &Store,
    backend: &dyn SessionBackend,
    tenant: &TenantId,
    id: Uuid,
    session: &str,
) {
    let closed = async {
        let mut tx = store.begin(tenant).await?;
        close(&mut tx, id, "error").await?;
        tx.commit().await?;
        Ok::<_, StoreError>(())
    };
    if let Err(e) = closed.await {
        tracing::warn!(error = %e, "browser session close not recorded");
    }
    stop_now(store, backend, tenant, id, session).await;
}

/// A session being opened, until its first visit succeeds: abandoned inline on an error, or in a
/// spawned task when the call is dropped (the MCP timeout), so it never runs unrecorded or open.
struct Abandon {
    store: Store,
    backend: Arc<dyn SessionBackend>,
    tenant: TenantId,
    id: Uuid,
    /// AgentCore's session id; `None` once disarmed or abandoned.
    session: Option<String>,
}

impl Abandon {
    fn disarm(mut self) {
        self.session = None;
    }

    async fn now(mut self) {
        if let Some(s) = self.session.take() {
            abandon(
                &self.store,
                self.backend.as_ref(),
                &self.tenant,
                self.id,
                &s,
            )
            .await;
        }
    }
}

impl Drop for Abandon {
    fn drop(&mut self) {
        let Some(session) = self.session.take() else {
            return;
        };
        let (store, backend) = (self.store.clone(), self.backend.clone());
        let (tenant, id) = (self.tenant.clone(), self.id);
        match tokio::runtime::Handle::try_current() {
            Ok(rt) => {
                rt.spawn(async move {
                    abandon(&store, backend.as_ref(), &tenant, id, &session).await;
                });
            }
            Err(_) => tracing::warn!("no runtime to stop the browser session; it runs to its TTL"),
        }
    }
}

fn db(e: impl std::fmt::Display) -> ToolError {
    ToolError::Backend(format!("database: {e}"))
}

fn ts(t: OffsetDateTime) -> String {
    t.format(&Rfc3339).unwrap_or_default()
}

fn page_json(p: SessionPage) -> Value {
    let mut text = p.text;
    if let Some((i, _)) = text.char_indices().nth(MAX_TEXT_CHARS) {
        text.truncate(i);
    }
    json!({ "title": p.title, "text": text, "host": p.host })
}

/// One call drives a session at a time, without a database lock or connection held while
/// AgentCore works: agent calls, handoff, takeover, release and close each hold their session's slot.
// ponytail: per process; two core replicas, as during a rolling deploy, could each run a call on one
// session at once.
#[derive(Default)]
pub struct Driving(std::sync::Mutex<HashMap<Uuid, Arc<tokio::sync::Mutex<()>>>>);

/// A held slot; the next call on the session waits for it to drop.
pub struct Driver<'a> {
    driving: &'a Driving,
    id: Uuid,
    slot: Arc<tokio::sync::Mutex<()>>,
    guard: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Driving {
    pub async fn hold(&self, id: Uuid) -> Driver<'_> {
        let slot = {
            let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
            // Entries only the map holds are left by a waiter cancelled before it held its slot.
            map.retain(|k, v| *k == id || Arc::strong_count(v) > 1);
            map.entry(id).or_default().clone()
        };
        let guard = slot.clone().lock_owned().await;
        Driver {
            driving: self,
            id,
            slot,
            guard: Some(guard),
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

impl Drop for Driver<'_> {
    fn drop(&mut self) {
        drop(self.guard.take());
        let mut map = self.driving.0.lock().unwrap_or_else(|e| e.into_inner());
        // Only the map and this driver still hold it: nobody waits, so the entry goes.
        if Arc::strong_count(&self.slot) == 2 {
            map.remove(&self.id);
        }
    }
}

/// The sessions tools share: the store, the backend and the read allowlist.
pub struct Sessions {
    pub store: Store,
    pub backend: Arc<dyn SessionBackend>,
    /// `MANDATE_READ_HOSTS`: an open on these hosts is a Read, as `web.read_page` splits it.
    pub read_hosts: Vec<String>,
    /// `MANDATE_WEB_ORIGIN`: a handoff's `takeover_url` is `{web}/browser/<session>`.
    pub web_origin: String,
    /// Who drives each session right now.
    pub driving: Driving,
}

impl Sessions {
    fn is_read(&self, url: &Url) -> bool {
        url.host_str()
            .is_some_and(|h| self.read_hosts.iter().any(|a| a == h))
    }

    /// Locks the caller's own live session: another tenant's, agent's, conversation's or
    /// speaker's, or a closed or lapsed one, is `not_found`; while a person drives it, every
    /// agent call but close is `human_in_control`.
    async fn own(
        &self,
        tx: &mut Tx,
        who: &Assertion,
        id: Uuid,
        closing: bool,
    ) -> Result<Row, ToolError> {
        let not_found = Err(ToolError::Refused("not_found"));
        let Some(member) = who.speaker() else {
            return Err(ToolError::Refused("agent_principal"));
        };
        let Some(row) = lock(tx, id).await.map_err(db)? else {
            return not_found;
        };
        let mine = row.agent == who.agent.as_str()
            && row.member == member.as_str()
            && row.conversation == who.conversation;
        if !mine || row.state == "closed" {
            return not_found;
        }
        if closing {
            return Ok(row);
        }
        if row.state == "human" {
            return Err(ToolError::Refused("human_in_control"));
        }
        if row.lapsed(OffsetDateTime::now_utc()) {
            return not_found;
        }
        Ok(row)
    }

    async fn touch(tx: &mut Tx, id: Uuid) -> Result<(), StoreError> {
        sqlx::query(
            "update browser_sessions set last_used_at = now() \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(id)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    async fn over_limit(&self, tx: &mut Tx, who: &Assertion) -> Result<bool, StoreError> {
        let (here, all): (i64, i64) = sqlx::query_as(
            "select count(*) filter (where conversation is not distinct from $1), count(*) \
             from browser_sessions where tenant_id = current_setting('mandate.tenant', true) \
             and state <> 'closed'",
        )
        .bind(who.conversation)
        .fetch_one(&mut **tx)
        .await?;
        Ok(here >= PER_CONVERSATION || all >= PER_TENANT)
    }

    async fn open(&self, who: &Assertion, url: Url) -> Result<Value, ToolError> {
        let member = who.speaker().ok_or(ToolError::Refused("agent_principal"))?;
        // Start, insert and visit share one deadline, so the call ends before the MCP timeout.
        let deadline = tokio::time::Instant::now() + OPEN_TIMEOUT;
        let timed_out = || ToolError::Backend("browser open timed out".into());
        // Same split as `effect`: a Read open may only ever reach the read allowlist.
        let hosts = if self.is_read(&url) {
            // The opened host first: the web's view shows `hosts[0]` as the session's host.
            let opened = url.host_str().unwrap_or_default();
            let mut hosts = vec![opened.to_owned()];
            hosts.extend(self.read_hosts.iter().filter(|h| *h != opened).cloned());
            hosts
        } else {
            super::browser::own_host(&url)
        };
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        // ponytail: two concurrent opens can both pass this count and overshoot by one.
        if self.over_limit(&mut tx, who).await.map_err(db)? {
            return Err(ToolError::Refused("limit"));
        }
        drop(tx);
        let id = Uuid::new_v4();
        let started = tokio::time::timeout_at(deadline, self.backend.start(id))
            .await
            .map_err(|_| timed_out())??;
        // Armed until the visit succeeds: a failure or a dropped call closes the row and stops it.
        let guard = Abandon {
            store: self.store.clone(),
            backend: self.backend.clone(),
            tenant: who.tenant.clone(),
            id,
            session: Some(started.session.clone()),
        };
        let expires_at = OffsetDateTime::now_utc() + TTL;
        let insert = async {
            let mut tx = self.store.begin(&who.tenant).await?;
            sqlx::query(
                "insert into browser_sessions (tenant_id, id, agent, member, conversation, \
                 backend_session, page_target, hosts, state, expires_at) \
                 values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6, $7, 'open', $8)",
            )
            .bind(id)
            .bind(who.agent.as_str())
            .bind(member.as_str())
            .bind(who.conversation)
            .bind(&started.session)
            .bind(&started.page_target)
            .bind(&hosts)
            .bind(expires_at)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            Ok::<_, StoreError>(())
        };
        match tokio::time::timeout_at(deadline, insert).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                guard.now().await;
                return Err(db(e));
            }
            Err(_) => {
                guard.now().await;
                return Err(timed_out());
            }
        }
        let visit = self.backend.visit(&started, &url, &hosts);
        match tokio::time::timeout_at(deadline, visit).await {
            Ok(Ok(page)) => {
                guard.disarm();
                let mut out = page_json(page);
                out["session"] = json!(id.to_string());
                out["expires_at"] = json!(ts(expires_at));
                Ok(out)
            }
            Ok(Err(e)) => {
                guard.now().await;
                Err(e)
            }
            Err(_) => {
                guard.now().await;
                Err(timed_out())
            }
        }
    }

    /// `args` are eve's own, so the relay links the document whatever form the id took.
    async fn read(&self, who: &Assertion, id: Uuid, args: &Value) -> Result<Value, ToolError> {
        let _driver = self.driving.hold(id).await;
        // Checked and touched before AgentCore is asked: no transaction waits on a slow page.
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let row = self.own(&mut tx, who, id, false).await?;
        Self::touch(&mut tx, id).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        let page = self.backend.read(&row.started(), &row.hosts).await?;
        let out = page_json(page);
        // kept for the reader to open beside the chat, under its host only, as the result says;
        // like `web.read_page`, a failure to record never fails the read
        let read = Read {
            title: out["title"].as_str().unwrap_or_default(),
            url: out["host"].as_str(),
            body: out["text"].as_str().unwrap_or_default(),
        };
        let documents = Documents {
            store: self.store.clone(),
        };
        documents
            .record(who, &tool_id("web.session.read"), args, &read)
            .await;
        Ok(out)
    }

    async fn act(
        &self,
        who: &Assertion,
        id: Uuid,
        actions: Vec<Action>,
    ) -> Result<Value, ToolError> {
        let _driver = self.driving.hold(id).await;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let row = self.own(&mut tx, who, id, false).await?;
        for a in &actions {
            if let Action::Navigate { url } = a {
                let ok = Url::parse(url).ok().is_some_and(|u| {
                    check_url(&u).is_ok()
                        && u.host_str()
                            .is_some_and(|h| row.hosts.iter().any(|x| x == h))
                });
                if !ok {
                    return Err(ToolError::InvalidArgs(
                        "navigate url is not on this session's hosts".into(),
                    ));
                }
            }
        }
        Self::touch(&mut tx, id).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        let page = self
            .backend
            .act(&row.started(), &actions, &row.hosts)
            .await?;
        Ok(page_json(page))
    }

    /// Hands the browser to the person: automation off, `state = human`, and a pending tool task
    /// that ends with the session (docs/tools.md 5.3). The takeover URL is a web page that asks for
    /// the live view after sign-in, not itself a credential.
    async fn handoff(&self, who: &Assertion, id: Uuid) -> Result<Value, ToolError> {
        let member = who.speaker().ok_or(ToolError::Refused("agent_principal"))?;
        let _driver = self.driving.hold(id).await;
        // Checked, then AgentCore, then the writes: no transaction stays open across AgentCore.
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let row = self.own(&mut tx, who, id, false).await?;
        drop(tx);
        self.backend
            .set_automation(&row.backend_session, false)
            .await?;
        let task = Uuid::new_v4();
        let written = async {
            let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
            // Still the caller's and `open`: only the sweep or a removal can have closed it.
            self.own(&mut tx, who, id, false).await?;
            sqlx::query(
                "update browser_sessions set state = 'human', last_used_at = now() \
                 where tenant_id = current_setting('mandate.tenant', true) and id = $1",
            )
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            let item = pending::New {
                id: task,
                kind: pending::Kind::ToolTask,
                agent: &who.agent,
                requested_by: member,
                conversation: who.conversation,
                space: who.space.as_ref(),
                expires_at: row.expires_at,
            };
            pending::create_handoff(&mut tx, &item, id)
                .await
                .map_err(db)?;
            tx.commit().await.map_err(db)
        };
        if let Err(e) = written.await {
            // The row is still `open` (or closed): give the agent its browser back.
            if let Err(undo) = self
                .backend
                .set_automation(&row.backend_session, true)
                .await
            {
                tracing::warn!(error = %undo, "browser automation not restored after a failed handoff");
            }
            return Err(e);
        }
        let mut out = pending::result(task, pending::Kind::ToolTask, row.expires_at);
        out["takeover_url"] = json!(format!("{}/browser/{id}", self.web_origin));
        Ok(out)
    }

    async fn close_by_agent(&self, who: &Assertion, id: Uuid) -> Result<Value, ToolError> {
        let _driver = self.driving.hold(id).await;
        let mut tx = self.store.begin(&who.tenant).await.map_err(db)?;
        let row = match self.own(&mut tx, who, id, true).await {
            Ok(row) => row,
            // Closing what is already closed is done; anything else that is absent stays absent.
            Err(e) => return already_closed(&mut tx, who, id).await.ok_or(e),
        };
        close(&mut tx, id, "agent").await.map_err(db)?;
        // A handoff still waiting for the person ends with the session: the agent chose it.
        pending::end_handoff(&mut tx, id, TaskOutcome::Cancelled)
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        stop_now(
            &self.store,
            self.backend.as_ref(),
            &who.tenant,
            id,
            &row.backend_session,
        )
        .await;
        Ok(json!({ "closed": true }))
    }
}

/// `{ closed: true }` for the caller's own session that is already closed.
async fn already_closed(tx: &mut Tx, who: &Assertion, id: Uuid) -> Option<Value> {
    let row = lock(tx, id).await.ok()??;
    let mine = row.agent == who.agent.as_str()
        && Some(row.member.as_str()) == who.speaker().map(MemberId::as_str)
        && row.conversation == who.conversation;
    (mine && row.state == "closed").then(|| json!({ "closed": true }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SessionArgs {
    session: Uuid,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ActArgs {
    session: Uuid,
    actions: Vec<Action>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HandoffArgs {
    session: Uuid,
    reason: String,
}

fn parse<T: serde::de::DeserializeOwned>(args: &Value) -> Result<T, ToolError> {
    reject_nul(args)?;
    serde_json::from_value(args.clone())
        .map_err(|_| ToolError::InvalidArgs("arguments do not match the schema".into()))
}

fn act_args(args: &Value) -> Result<ActArgs, ToolError> {
    let a: ActArgs = parse(args)?;
    if a.actions.is_empty() || a.actions.len() > MAX_ACTIONS {
        return Err(ToolError::InvalidArgs("actions must be 1 to 20".into()));
    }
    let long = |s: &str| s.is_empty() || s.chars().count() > MAX_FIELD_CHARS;
    for action in &a.actions {
        let bad = match action {
            Action::Click { selector } => long(selector),
            Action::Fill { selector, value } | Action::Select { selector, value } => {
                long(selector) || value.chars().count() > MAX_FIELD_CHARS
            }
            Action::Press { key } => long(key),
            Action::Submit { selector } => selector.as_deref().is_some_and(long),
            Action::Navigate { url } => Url::parse(url)
                .map_err(|_| ())
                .and_then(|u| check_url(&u).map_err(|_| ()))
                .is_err(),
        };
        if bad {
            return Err(ToolError::InvalidArgs("an action is malformed".into()));
        }
    }
    Ok(a)
}

/// The five session tools, sharing one `Sessions`.
pub fn tools(sessions: Arc<Sessions>) -> Vec<Arc<dyn Tool>> {
    let open = tool_id("web.session.open");
    vec![
        Arc::new(SessionTool {
            id: open.clone(),
            op: Op::Open,
            sessions: sessions.clone(),
        }),
        Arc::new(SessionTool {
            id: tool_id("web.session.read"),
            op: Op::Read,
            sessions: sessions.clone(),
        }),
        Arc::new(SessionTool {
            id: tool_id("web.session.act"),
            op: Op::Act,
            sessions: sessions.clone(),
        }),
        Arc::new(SessionTool {
            id: tool_id("web.session.handoff"),
            op: Op::Handoff,
            sessions: sessions.clone(),
        }),
        Arc::new(SessionTool {
            id: tool_id("web.session.close"),
            op: Op::Close,
            sessions,
        }),
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Open,
    Read,
    Act,
    Handoff,
    Close,
}

impl Op {
    fn as_str(self) -> &'static str {
        match self {
            Op::Open => "open",
            Op::Read => "read",
            Op::Act => "act",
            Op::Handoff => "handoff",
            Op::Close => "close",
        }
    }
}

pub struct SessionTool {
    id: ToolId,
    op: Op,
    sessions: Arc<Sessions>,
}

fn session_schema(extra: Value, required: &[&str]) -> Value {
    let mut props = json!({ "session": { "type": "string", "format": "uuid" } });
    if let (Some(p), Value::Object(e)) = (props.as_object_mut(), extra) {
        p.extend(e);
    }
    json!({
        "type": "object",
        "properties": props,
        "required": required,
        "additionalProperties": false
    })
}

fn action_schema() -> Value {
    let one = |ty: &str, props: Value, required: &[&str]| {
        let mut p = json!({ "type": { "const": ty } });
        if let (Some(o), Value::Object(e)) = (p.as_object_mut(), props) {
            o.extend(e);
        }
        let mut req = vec!["type"];
        req.extend_from_slice(required);
        json!({ "type": "object", "properties": p, "required": req, "additionalProperties": false })
    };
    let s = json!({ "type": "string", "minLength": 1, "maxLength": MAX_FIELD_CHARS });
    let v = json!({ "type": "string", "maxLength": MAX_FIELD_CHARS });
    json!({ "oneOf": [
        one("click", json!({ "selector": s }), &["selector"]),
        one("fill", json!({ "selector": s, "value": v }), &["selector", "value"]),
        one("select", json!({ "selector": s, "value": v }), &["selector", "value"]),
        one("press", json!({ "key": s }), &["key"]),
        one("submit", json!({ "selector": s }), &[]),
        one("navigate", json!({ "url": { "type": "string", "format": "uri" } }), &["url"]),
    ] })
}

#[async_trait]
impl Tool for SessionTool {
    fn id(&self) -> &ToolId {
        &self.id
    }
    fn description(&self) -> &'static str {
        match self.op {
            Op::Open => {
                "Open an https page in a browser session that stays open for later calls (30 \
                 minutes at most). Returns the session id, the page's title, text and host."
            }
            Op::Read => "Read the current page of a browser session you opened.",
            Op::Act => {
                "Click, fill, select, press keys, submit or navigate inside a browser session you \
                 opened, on its own site only. Always asks first."
            }
            Op::Handoff => {
                "Hand a browser session to the person (to sign in, solve a captcha or decide), \
                 and wait for them."
            }
            Op::Close => "Close a browser session you opened.",
        }
    }
    fn effect(&self, args: &Value) -> Effect {
        match self.op {
            Op::Open => match parse_url(args) {
                Ok(u) if self.sessions.is_read(&u) => Effect::Read,
                _ => Effect::External,
            },
            Op::Read => Effect::Read,
            Op::Act => Effect::External,
            Op::Handoff | Op::Close => Effect::Write,
        }
    }
    fn input_schema(&self) -> Value {
        match self.op {
            Op::Open => json!({
                "type": "object",
                "properties": { "url": { "type": "string", "format": "uri" } },
                "required": ["url"],
                "additionalProperties": false
            }),
            Op::Read | Op::Close => session_schema(json!({}), &["session"]),
            Op::Act => session_schema(
                json!({ "actions": {
                    "type": "array", "minItems": 1, "maxItems": MAX_ACTIONS, "items": action_schema()
                } }),
                &["session", "actions"],
            ),
            Op::Handoff => session_schema(
                json!({ "reason": { "type": "string", "minLength": 1, "maxLength": 200 } }),
                &["session", "reason"],
            ),
        }
    }
    fn grant(&self) -> GrantRule {
        let open = tool_id("web.session.open");
        match self.op {
            Op::Open | Op::Act => GrantRule::Own,
            Op::Read => GrantRule::Via(open, Standing::Inherit),
            Op::Handoff | Op::Close => GrantRule::Via(open, Standing::Always),
        }
    }
    fn idempotent(&self) -> bool {
        self.op == Op::Close
    }
    fn validate(&self, args: &Value) -> Result<(), ToolError> {
        match self.op {
            Op::Open => {
                reject_nul(args)?;
                parse_url(args).map(drop)
            }
            Op::Read | Op::Close => parse::<SessionArgs>(args).map(drop),
            Op::Act => act_args(args).map(drop),
            Op::Handoff => {
                let a: HandoffArgs = parse(args)?;
                if a.reason.trim().is_empty() || a.reason.chars().count() > 200 {
                    return Err(ToolError::InvalidArgs(
                        "reason must be 1 to 200 characters".into(),
                    ));
                }
                Ok(())
            }
        }
    }
    async fn call(&self, who: &Assertion, args: Value) -> Result<Value, ToolError> {
        // Ids and outcomes only: never a URL, a selector or a value.
        let span = tracing::info_span!("browser.session", op = self.op.as_str(), outcome = Empty);
        let s = &self.sessions;
        let out = async {
            match self.op {
                Op::Open => s.open(who, parse_url(&args)?).await,
                Op::Read => {
                    let session = parse::<SessionArgs>(&args)?.session;
                    s.read(who, session, &args).await
                }
                Op::Act => {
                    let a = act_args(&args)?;
                    s.act(who, a.session, a.actions).await
                }
                Op::Handoff => s.handoff(who, parse::<HandoffArgs>(&args)?.session).await,
                Op::Close => {
                    s.close_by_agent(who, parse::<SessionArgs>(&args)?.session)
                        .await
                }
            }
        }
        .instrument(span.clone())
        .await;
        span.record(
            "outcome",
            match &out {
                Ok(_) => "ok",
                Err(ToolError::Refused(r)) => r,
                Err(ToolError::InvalidArgs(_)) => "invalid",
                Err(ToolError::Backend(_)) => "error",
            },
        );
        out
    }
}

/// One pass of the session sweep over every tenant: closes sessions past their TTL, idle while
/// the agent drives them, or whose conversation finished; then stops every closed session
/// AgentCore has not confirmed stopped. Returns how many it stopped.
pub async fn sweep(
    store: &Store,
    backend: &dyn SessionBackend,
    now: OffsetDateTime,
) -> Result<usize, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let tenants: Vec<String> = sqlx::query_scalar("select id from tenants order by id")
        .fetch_all(&mut *tx)
        .await?;
    drop(tx);
    let mut stopped = 0;
    // ponytail: one small query per tenant per minute, like the approval sweep.
    for t in tenants {
        let swept = async {
            let tenant = TenantId::parse(&t)?;
            let mut tx = store.begin(&tenant).await?;
            let swept: Vec<(Uuid, String)> = sqlx::query_as(
                "update browser_sessions b set state = 'closed', closed_at = $1, closed_reason = \
                   case when b.expires_at <= $1 then 'expired' \
                        when b.state = 'open' and b.last_used_at <= $1 - interval '10 minutes' then 'idle' \
                        else 'conversation_finished' end \
                 where b.tenant_id = current_setting('mandate.tenant', true) and b.id in ( \
                   select s.id from browser_sessions s \
                   left join conversations c on c.tenant_id = s.tenant_id and c.id = s.conversation \
                   where s.tenant_id = current_setting('mandate.tenant', true) and s.state <> 'closed' \
                   and (s.expires_at <= $1 \
                     or (s.state = 'open' and s.last_used_at <= $1 - interval '10 minutes') \
                     or c.finished_at is not null) \
                   for update of s skip locked) \
                 returning b.id, b.closed_reason",
            )
            .bind(now)
            .fetch_all(&mut *tx)
            .await?;
            // A handoff ends with its session: past its TTL it expired; otherwise nobody waits.
            for (id, reason) in swept {
                let outcome = if reason == "expired" {
                    TaskOutcome::Expired
                } else {
                    TaskOutcome::Cancelled
                };
                pending::end_handoff(&mut tx, id, outcome).await?;
            }
            let due: Vec<(Uuid, String)> = sqlx::query_as(
                "select id, backend_session from browser_sessions \
                 where tenant_id = current_setting('mandate.tenant', true) \
                 and state = 'closed' and stopped_at is null",
            )
            .fetch_all(&mut *tx)
            .await?;
            tx.commit().await?;
            let mut n = 0;
            for (id, session) in due {
                if backend.stop(&session).await.is_ok() {
                    mark_stopped(store, &tenant, id).await?;
                    n += 1;
                }
            }
            Ok::<_, StoreError>(n)
        }
        .await;
        match swept {
            Ok(n) => stopped += n,
            Err(e) => tracing::error!(error = %e, "browser session sweep failed for a tenant"),
        }
    }
    Ok(stopped)
}

/// Starts the session sweep: once a minute, until aborted.
pub fn spawn_sweep(store: Store, backend: Arc<dyn SessionBackend>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            let span = tracing::info_span!("browser.session", op = "sweep", outcome = Empty);
            let out = sweep(&store, backend.as_ref(), OffsetDateTime::now_utc())
                .instrument(span.clone())
                .await;
            span.record("outcome", if out.is_ok() { "ok" } else { "error" });
            match out {
                Ok(0) => {}
                Ok(stopped) => tracing::info!(stopped, "browser sessions stopped"),
                Err(e) => tracing::error!(error = %e, "browser session sweep failed"),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_are_closed_and_capped() {
        let ok = json!({ "session": Uuid::nil(), "actions": [
            { "type": "click", "selector": "#go" },
            { "type": "fill", "selector": "#q", "value": "x" },
            { "type": "submit" },
            { "type": "navigate", "url": "https://example.com/next" }
        ] });
        assert_eq!(act_args(&ok).unwrap().actions.len(), 4);
        for bad in [
            json!({ "session": Uuid::nil(), "actions": [] }),
            json!({ "session": Uuid::nil(), "actions": [{ "type": "eval", "js": "1" }] }),
            json!({ "session": Uuid::nil(), "actions": [{ "type": "click", "selector": "a", "x": 1 }] }),
            json!({ "session": Uuid::nil(), "actions": [{ "type": "navigate", "url": "http://example.com" }] }),
            json!({ "session": Uuid::nil(), "actions": [{ "type": "navigate", "url": "https://127.0.0.1/" }] }),
            json!({ "session": "nope", "actions": [{ "type": "press", "key": "Enter" }] }),
        ] {
            assert!(act_args(&bad).is_err(), "{bad}");
        }
        let many: Vec<Value> = (0..21)
            .map(|_| json!({ "type": "press", "key": "Tab" }))
            .collect();
        assert!(act_args(&json!({ "session": Uuid::nil(), "actions": many })).is_err());
    }

    #[tokio::test]
    async fn one_driver_per_session_and_no_entry_left_behind() {
        let driving = Arc::new(Driving::default());
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let first = driving.hold(a).await;
        // Another session is not held up.
        drop(driving.hold(b).await);
        let waiter = tokio::spawn({
            let driving = driving.clone();
            async move {
                drop(driving.hold(a).await);
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(
            !waiter.is_finished(),
            "a second driver ran beside the first"
        );
        drop(first);
        waiter.await.unwrap();
        assert_eq!(driving.len(), 0);
    }

    #[test]
    fn a_session_lapses_at_its_ttl_or_when_idle_while_the_agent_drives() {
        let now = OffsetDateTime::now_utc();
        let row = |state: &str, idle: Duration, left: Duration| Row {
            id: Uuid::nil(),
            agent: "a".into(),
            member: "m".into(),
            conversation: None,
            backend_session: "s".into(),
            page_target: "t".into(),
            hosts: vec![],
            state: state.into(),
            expires_at: now + left,
            last_used_at: now - idle,
        };
        assert!(!row("open", Duration::minutes(1), Duration::minutes(5)).lapsed(now));
        assert!(row("open", Duration::minutes(11), Duration::minutes(5)).lapsed(now));
        assert!(row("open", Duration::minutes(1), Duration::ZERO).lapsed(now));
        // A person driving it is not idle for the agent's purposes; the TTL still applies.
        assert!(!row("human", Duration::minutes(20), Duration::minutes(5)).lapsed(now));
        assert!(row("human", Duration::minutes(1), -Duration::minutes(1)).lapsed(now));
    }
}
