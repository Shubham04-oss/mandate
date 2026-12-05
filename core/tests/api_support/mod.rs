//! Shared by the `api_*` tests: the in-process web API behind its real layers, with a real
//! cookie session per call, seeding helpers and a JSON request helper.
// Each api_* binary uses a different subset of these helpers.
#![allow(dead_code)]
use async_trait::async_trait;
use axum::body::Body;
use http::StatusCode;
use http_body_util::BodyExt;
use mandate::api::auth::{
    AuthError, AuthProvider, AuthUser, Authenticated, Invitation, InviteState, Membership,
    OrgInvite, OrgRef, TotpEnrollment, WorkosAuth,
};
use mandate::api::{self, ApiState, session};
use mandate::assertion::Assertion;
use mandate::events::Role;
use mandate::ids::{AgentId, InvitationId, MemberId, TenantId, ToolId};
use mandate::policy::Effect;
use mandate::store::{self, Store};
use mandate::tools::{Catalog, Tool, ToolError};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use tower::ServiceExt;
use uuid::Uuid;

pub fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}

pub fn member(s: &str) -> MemberId {
    MemberId::parse(s).unwrap()
}

/// A tool whose effect is fixed; the API only reads ids and effects from the catalog.
struct Fake(ToolId, Effect);

#[async_trait]
impl Tool for Fake {
    fn id(&self) -> &ToolId {
        &self.0
    }
    fn description(&self) -> &'static str {
        "fake"
    }
    fn effect(&self, _: &Value) -> Effect {
        self.1
    }
    fn input_schema(&self) -> Value {
        serde_json::json!({ "type": "object" })
    }
    fn validate(&self, _: &Value) -> Result<(), ToolError> {
        Ok(())
    }
    async fn call(&self, _: &Assertion, _: Value) -> Result<Value, ToolError> {
        Err(ToolError::Backend("not callable in api tests".into()))
    }
}

pub const WEB: &str = "http://localhost:3000";

pub struct App {
    router: axum::Router,
    store: Store,
}

/// The web API router, exactly as served.
pub fn app(store: Store) -> App {
    let router = api::router(state(store.clone()));
    App { router, store }
}

/// The web API router over a state the test built (for example with Composio in its catalog).
pub fn app_with_state(state: Arc<ApiState>) -> App {
    let store = state.store.clone();
    App {
        router: api::router(state),
        store,
    }
}

/// `app`, with `extra` merged behind the API's layers, as `main` merges the optional routes.
pub fn app_with_routes(store: Store, extra: axum::Router<Arc<ApiState>>) -> App {
    let state = state(store.clone());
    let router = api::router(state.clone()).merge(api::with_routes(extra, state));
    App { router, store }
}

/// `app`, with `auth` in place of WorkOS.
pub fn app_with_auth(store: Store, auth: Arc<dyn AuthProvider>) -> App {
    let router = api::router(state_auth(store.clone(), false, auth));
    App { router, store }
}

/// The web API's state, with a catalog whose tools only report their effects.
pub fn state(store: Store) -> Arc<ApiState> {
    state_with(store, false)
}

/// `state`, with `debug_routes` as `MANDATE_DEBUG_ROUTES` would set it.
pub fn state_with(store: Store, debug_routes: bool) -> Arc<ApiState> {
    // These routes never sign anyone in, so WorkOS is never called.
    let auth = Arc::new(WorkosAuth::new(
        workos::Client::builder()
            .api_key("unused")
            .client_id("unused")
            .build(),
    ));
    state_auth(store, debug_routes, auth)
}

fn state_auth(store: Store, debug_routes: bool, auth: Arc<dyn AuthProvider>) -> Arc<ApiState> {
    Arc::new(ApiState {
        store: store.clone(),
        web_origin: WEB.into(),
        auth,
        sso_redirect_uri: "http://localhost:8080/v1/auth/sso/callback".into(),
        trust_cf_ip: false,
        debug_routes,
        catalog: Catalog::new(vec![
            Arc::new(Fake(ToolId::parse("web.read_page").unwrap(), Effect::Read)),
            Arc::new(Fake(
                ToolId::parse("web.submit_form").unwrap(),
                Effect::External,
            )),
        ]),
    })
}

/// A fresh session cookie value: signed in as `m` in `t`, as the browser would be.
pub async fn sign_in(s: &Store, t: &TenantId, m: &str) -> String {
    let mut tx = s.begin(t).await.unwrap();
    let token = session::create(
        &mut tx,
        t,
        &member(m),
        &format!("user_{m}"),
        &Value::Null,
        OffsetDateTime::now_utc(),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    token
}

/// One request as `who` (`None`: no session); the JSON body, or `Null` when there is none.
pub async fn call(
    app: &App,
    method: &str,
    uri: &str,
    who: Option<(&TenantId, &str)>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let token = match who {
        // A fresh session per call.
        Some((t, m)) => Some(sign_in(&app.store, t, m).await),
        None => None,
    };
    call_with(app, method, uri, token.as_deref(), body).await
}

/// One request with session cookie `token` (`None`: no session), for a session kept across calls.
pub async fn call_with(
    app: &App,
    method: &str,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = http::Request::builder()
        .method(method)
        .uri(uri)
        .header("x-mandate", "1")
        .header(http::header::ORIGIN, WEB);
    if let Some(token) = token {
        req = req.header(http::header::COOKIE, format!("mandate_session={token}"));
    }
    let req = match body {
        Some(b) => req
            .header("content-type", "application/json")
            .body(Body::from(b.to_string())),
        None => req.body(Body::empty()),
    }
    .unwrap();
    let res = app.router.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

pub async fn exec(s: &Store, t: &TenantId, sql: &'static str, binds: &[&str]) {
    let mut tx = s.begin(t).await.unwrap();
    let mut q = sqlx::query(sql).bind(t.as_str());
    for b in binds {
        q = q.bind(*b);
    }
    q.execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

/// As the superuser: for what the app role may not write (team bots, grant expiry).
pub async fn admin_exec(sql: &'static str, binds: &[&str]) {
    let pool = crate::common::admin_pool().await;
    let mut q = sqlx::query(sql);
    for b in binds {
        q = q.bind(*b);
    }
    q.execute(&pool).await.unwrap();
}

/// A member with a name and email; `admin` makes them an org admin.
pub async fn add_member(s: &Store, t: &TenantId, id: &str, name: &str, admin: bool) {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query(
        "insert into members (tenant_id, id, name, email, role) values ($1, $2, $3, $4, case when $5 then 'admin' else 'member' end)",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(name)
    .bind(format!("{id}@example.com"))
    .bind(admin)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

pub async fn personal_agent(_: &Store, t: &TenantId, agent: &str, owner: &str) {
    admin_exec(
        "insert into agents (tenant_id, id, kind, owner_member, name) values ($1, $2, 'personal', $3, 'Personal agent')",
        &[t.as_str(), agent, owner],
    )
    .await;
}

pub async fn team_agent(s: &Store, t: &TenantId, agent: &str, team: &str, members: &[&str]) {
    exec(
        s,
        t,
        "insert into teams (tenant_id, id, name) values ($1, $2, $2) on conflict do nothing",
        &[team],
    )
    .await;
    admin_exec(
        "insert into agents (tenant_id, id, kind, owner_team, name) values ($1, $2, 'team', $3, 'Team bot')",
        &[t.as_str(), agent, team],
    )
    .await;
    for m in members {
        exec(
            s,
            t,
            "insert into team_members (tenant_id, team_id, member_id) values ($1, $2, $3)",
            &[team, m],
        )
        .await;
    }
}

/// A pending approval for `agent` asked by `by`, through the gate's own store function.
pub async fn ask(s: &Store, t: &TenantId, agent: &str, by: &str, args: Value) -> Uuid {
    let mut tx = s.begin(t).await.unwrap();
    let (agent, by, tool) = (
        AgentId::parse(agent).unwrap(),
        member(by),
        ToolId::parse("web.submit_form").unwrap(),
    );
    let call = store::ApprovalCall {
        agent: &agent,
        member: &by,
        tool: &tool,
        args: &args,
        conversation: None,
    };
    let id = store::request_approval(&mut tx, &call, OffsetDateTime::now_utc())
        .await
        .unwrap()
        .unwrap();
    tx.commit().await.unwrap();
    id
}

/// A pending approval as `ask` stores it, inserted directly (no event) so a paging test can hold
/// more than `store::ASKS_PER_HOUR` of one requester's.
pub async fn seed_ask(t: &TenantId, agent: &str, by: &str, args: Value) -> Uuid {
    let (agent, by, tool) = (
        AgentId::parse(agent).unwrap(),
        member(by),
        ToolId::parse("web.submit_form").unwrap(),
    );
    let call = store::ApprovalCall {
        agent: &agent,
        member: &by,
        tool: &tool,
        args: &args,
        conversation: None,
    };
    let id = Uuid::new_v4();
    sqlx::query(
        "insert into approvals (tenant_id, id, agent, tool, args, args_hash, binding, requested_by, expires_at) \
         values ($1, $2, $3, $4, $5, $6, $7, $8, now() + interval '1 hour')",
    )
    .bind(t.as_str())
    .bind(id)
    .bind(agent.as_str())
    .bind(tool.as_str())
    .bind(sqlx::types::Json(&args))
    .bind(mandate::gate::args_hash(&args).as_slice())
    .bind(call.binding_for(None).as_slice())
    .bind(by.as_str())
    .execute(&crate::common::admin_pool().await)
    .await
    .unwrap();
    id
}

/// `(type, data)` of the tenant's outbox, in publish order.
pub async fn outbox(s: &Store, t: &TenantId) -> Vec<(String, Value)> {
    let mut tx = s.begin(t).await.unwrap();
    let rows: Vec<(String, sqlx::types::Json<Value>)> =
        sqlx::query_as("select type, data from outbox order by seq")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    rows.into_iter().map(|(k, d)| (k, d.0)).collect()
}

/// A faked WorkOS invitation, with the secrets WorkOS would hold beside it.
pub struct FakeInvite {
    pub invite: OrgInvite,
    pub token: String,
    pub accept_url: String,
}

/// WorkOS for the org-role and invites routes: memberships, roles, owners and invitations are
/// faked; every other call fails.
#[derive(Default)]
pub struct Roles {
    /// Every invitation, any org or state.
    pub invites: Mutex<Vec<FakeInvite>>,
    /// `(email, org)` already in the org, so inviting them is a conflict.
    pub joined: Mutex<Vec<(String, String)>>,
    /// Every invitation write (`send <email> <org> <role> <inviter>`, `resend <id>`, `revoke <id>`).
    pub invite_calls: Mutex<Vec<String>>,
    /// Invitation calls fail as if WorkOS were down.
    pub invites_down: AtomicBool,
    /// `org_invitation` skips its org check, as a careless adapter would: the route must still refuse.
    pub ignore_invite_org: AtomicBool,
    /// `(user, org)` to `(role slug, active)`.
    pub memberships: Mutex<HashMap<(String, String), (String, bool)>>,
    /// Every `set_role` call, in order.
    pub calls: Mutex<Vec<(String, String, Role)>>,
    /// Every `remove_membership` call, `(user, org)`, in order.
    pub removals: Mutex<Vec<(String, String)>>,
    /// `set_role` and `remove_membership` fail as if WorkOS were down.
    pub down: AtomicBool,
    /// `membership` and `active_owners` fail as if WorkOS were down.
    pub reads_down: AtomicBool,
    /// How long `set_role` and `remove_membership` take, to widen a race.
    pub delay_ms: AtomicU64,
}

impl Roles {
    /// `(user, org, role slug)`, each active.
    pub fn with(memberships: &[(&str, &str, &str)]) -> Arc<Roles> {
        let r = Roles::default();
        for (u, o, role) in memberships {
            r.set(u, o, role, true);
        }
        Arc::new(r)
    }

    /// Sets a membership as the WorkOS dashboard would.
    pub fn set(&self, user: &str, org: &str, role: &str, active: bool) {
        self.memberships
            .lock()
            .unwrap()
            .insert((user.to_owned(), org.to_owned()), (role.to_owned(), active));
    }

    /// The role slug WorkOS holds for the user in the org.
    pub fn role(&self, user: &str, org: &str) -> Option<String> {
        self.memberships
            .lock()
            .unwrap()
            .get(&(user.to_owned(), org.to_owned()))
            .map(|m| m.0.clone())
    }

    pub fn calls(&self) -> Vec<(String, String, Role)> {
        self.calls.lock().unwrap().clone()
    }

    pub fn removals(&self) -> Vec<(String, String)> {
        self.removals.lock().unwrap().clone()
    }

    /// An invitation as WorkOS would hold it, e.g. one sent from its dashboard or another org.
    pub fn seed_invite(
        &self,
        email: &str,
        org: &str,
        role: Role,
        state: InviteState,
    ) -> InvitationId {
        let mut invites = self.invites.lock().unwrap();
        let n = invites.len() + 1;
        let now = OffsetDateTime::now_utc();
        let id = InvitationId::parse(&format!("invitation_01FAKE{n}")).unwrap();
        invites.push(FakeInvite {
            invite: OrgInvite {
                id: id.clone(),
                email: email.to_owned(),
                org: Some(org.to_owned()),
                role,
                state,
                inviter: None,
                expires_at: now + time::Duration::days(7),
                created_at: now,
            },
            token: format!("FAKE_INVITE_TOKEN_{n}_SECRET"),
            accept_url: format!("https://accept.example/FAKE_INVITE_TOKEN_{n}_SECRET"),
        });
        id
    }

    /// The tokens and accept URLs of every invitation: none may ever reach a response.
    pub fn invite_secrets(&self) -> Vec<String> {
        let invites = self.invites.lock().unwrap();
        invites
            .iter()
            .flat_map(|i| [i.token.clone(), i.accept_url.clone()])
            .collect()
    }

    pub fn invite_calls(&self) -> Vec<String> {
        self.invite_calls.lock().unwrap().clone()
    }

    pub fn invite_state(&self, id: &str) -> Option<InviteState> {
        let invites = self.invites.lock().unwrap();
        invites
            .iter()
            .find(|i| i.invite.id.as_str() == id)
            .map(|i| i.invite.state)
    }

    fn invite_writes(&self, call: String) -> Result<(), AuthError> {
        self.invite_calls.lock().unwrap().push(call);
        if self.invites_down.load(Ordering::SeqCst) {
            return Err(AuthError::Upstream("fake down".into()));
        }
        Ok(())
    }

    fn invite(&self, id: &InvitationId) -> Option<OrgInvite> {
        let invites = self.invites.lock().unwrap();
        invites
            .iter()
            .find(|i| i.invite.id == *id)
            .map(|i| i.invite.clone())
    }

    fn reads(&self) -> Result<(), AuthError> {
        if self.reads_down.load(Ordering::SeqCst) {
            return Err(AuthError::Upstream("fake down".into()));
        }
        Ok(())
    }
}

fn unfaked<T>() -> Result<T, AuthError> {
    Err(AuthError::Upstream("not faked".into()))
}

#[async_trait]
impl AuthProvider for Roles {
    async fn authenticate_with_password(
        &self,
        _: &str,
        _: &str,
        _: Option<&str>,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn create_magic_auth(&self, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn authenticate_with_magic_auth(
        &self,
        _: &str,
        _: &str,
        _: Option<&str>,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn authenticate_with_email_verification(
        &self,
        _: &str,
        _: &str,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn authenticate_with_totp(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn authenticate_with_organization_selection(
        &self,
        _: &str,
        _: &str,
    ) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn authenticate_with_code(&self, _: &str) -> Result<Authenticated, AuthError> {
        unfaked()
    }
    async fn sso_connection(&self, _: &str) -> Result<Option<String>, AuthError> {
        unfaked()
    }
    fn sso_authorization_url(&self, _: &str, _: &str, _: &str) -> Result<String, AuthError> {
        unfaked()
    }
    async fn create_password_reset(&self, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn confirm_password_reset(&self, _: &str, _: &str) -> Result<AuthUser, AuthError> {
        unfaked()
    }
    async fn set_password(&self, _: &str, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn invitation(&self, _: &str) -> Result<Invitation, AuthError> {
        unfaked()
    }
    async fn user(&self, _: &str) -> Result<AuthUser, AuthError> {
        unfaked()
    }
    async fn create_user(&self, _: &str, _: &str, _: &str) -> Result<AuthUser, AuthError> {
        unfaked()
    }
    async fn send_verification_email(&self, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn verify_email(&self, _: &str, _: &str) -> Result<AuthUser, AuthError> {
        unfaked()
    }
    async fn organization(&self, _: &str) -> Result<OrgRef, AuthError> {
        unfaked()
    }
    async fn create_organization(&self, _: &str) -> Result<OrgRef, AuthError> {
        unfaked()
    }
    async fn create_membership(&self, _: &str, _: &str, _: &str) -> Result<(), AuthError> {
        unfaked()
    }
    async fn memberships(&self, _: &str) -> Result<Vec<Membership>, AuthError> {
        unfaked()
    }
    async fn membership(&self, user: &str, org: &str) -> Result<Option<Membership>, AuthError> {
        self.reads()?;
        let key = (user.to_owned(), org.to_owned());
        Ok(self
            .memberships
            .lock()
            .unwrap()
            .get(&key)
            .map(|(role, active)| Membership {
                org: org.to_owned(),
                org_name: String::new(),
                role: role.clone(),
                active: *active,
            }))
    }
    async fn set_role(&self, user: &str, org: &str, role: Role) -> Result<(), AuthError> {
        self.calls
            .lock()
            .unwrap()
            .push((user.to_owned(), org.to_owned(), role));
        let delay = self.delay_ms.load(Ordering::SeqCst);
        if delay > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        if self.down.load(Ordering::SeqCst) {
            return Err(AuthError::Upstream("fake down".into()));
        }
        let key = (user.to_owned(), org.to_owned());
        match self.memberships.lock().unwrap().get_mut(&key) {
            Some(m) => {
                m.0 = role.as_str().to_owned();
                Ok(())
            }
            None => Err(AuthError::NotFound),
        }
    }
    async fn remove_membership(&self, user: &str, org: &str) -> Result<(), AuthError> {
        let key = (user.to_owned(), org.to_owned());
        self.removals.lock().unwrap().push(key.clone());
        let delay = self.delay_ms.load(Ordering::SeqCst);
        if delay > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        if self.down.load(Ordering::SeqCst) {
            return Err(AuthError::Upstream("fake down".into()));
        }
        match self.memberships.lock().unwrap().remove(&key) {
            Some(_) => Ok(()),
            None => Err(AuthError::NotFound),
        }
    }
    async fn active_owners(&self, org: &str) -> Result<Vec<String>, AuthError> {
        self.reads()?;
        let mut owners: Vec<String> = self
            .memberships
            .lock()
            .unwrap()
            .iter()
            .filter(|((_, o), (role, active))| o == org && *active && role == "owner")
            .map(|((u, _), _)| u.clone())
            .collect();
        owners.sort();
        Ok(owners)
    }
    async fn send_invitation(
        &self,
        email: &str,
        org: &str,
        role: Role,
        inviter: &str,
    ) -> Result<OrgInvite, AuthError> {
        self.invite_writes(format!("send {email} {org} {} {inviter}", role.as_str()))?;
        let taken = |e: &str, o: &str| e.eq_ignore_ascii_case(email) && o == org;
        let joined = self.joined.lock().unwrap().iter().any(|(e, o)| taken(e, o));
        let invited = self.invites.lock().unwrap().iter().any(|i| {
            i.invite.state == InviteState::Pending
                && taken(&i.invite.email, i.invite.org.as_deref().unwrap_or_default())
        });
        if joined || invited {
            return Err(AuthError::Conflict);
        }
        let id = self.seed_invite(email, org, role, InviteState::Pending);
        let mut invites = self.invites.lock().unwrap();
        let i = invites.iter_mut().find(|i| i.invite.id == id).unwrap();
        i.invite.inviter = Some(inviter.to_owned());
        Ok(i.invite.clone())
    }
    async fn pending_invitations(&self, org: &str) -> Result<Vec<OrgInvite>, AuthError> {
        if self.invites_down.load(Ordering::SeqCst) {
            return Err(AuthError::Upstream("fake down".into()));
        }
        let invites = self.invites.lock().unwrap();
        Ok(invites
            .iter()
            .map(|i| i.invite.clone())
            .filter(|i| i.org.as_deref() == Some(org) && i.state == InviteState::Pending)
            .collect())
    }
    async fn org_invitation(&self, id: &InvitationId, org: &str) -> Result<OrgInvite, AuthError> {
        if self.invites_down.load(Ordering::SeqCst) {
            return Err(AuthError::Upstream("fake down".into()));
        }
        let any_org = self.ignore_invite_org.load(Ordering::SeqCst);
        self.invite(id)
            .filter(|i| any_org || i.org.as_deref() == Some(org))
            .ok_or(AuthError::NotFound)
    }
    async fn resend_invitation(&self, id: &InvitationId) -> Result<OrgInvite, AuthError> {
        self.invite_writes(format!("resend {id}"))?;
        self.invite(id)
            .filter(|i| i.state == InviteState::Pending)
            .ok_or(AuthError::NotFound)
    }
    async fn revoke_invitation(&self, id: &InvitationId) -> Result<(), AuthError> {
        self.invite_writes(format!("revoke {id}"))?;
        let mut invites = self.invites.lock().unwrap();
        match invites
            .iter_mut()
            .find(|i| i.invite.id == *id && i.invite.state == InviteState::Pending)
        {
            Some(i) => {
                i.invite.state = InviteState::Revoked;
                Ok(())
            }
            None => Err(AuthError::NotFound),
        }
    }
    async fn enroll_auth_factor(&self, _: &str) -> Result<TotpEnrollment, AuthError> {
        unfaked()
    }
    async fn challenge_factor(&self, _: &str) -> Result<String, AuthError> {
        unfaked()
    }
    async fn verify_challenge(&self, _: &str, _: &str) -> Result<bool, AuthError> {
        unfaked()
    }
    async fn has_totp(&self, _: &str) -> Result<bool, AuthError> {
        unfaked()
    }
}

/// One GET as `who`, with the raw response: status, headers and body bytes (for non-JSON routes).
pub async fn get_raw(
    app: &App,
    uri: &str,
    who: (&TenantId, &str),
) -> (StatusCode, http::HeaderMap, Vec<u8>) {
    let token = sign_in(&app.store, who.0, who.1).await;
    let req = http::Request::builder()
        .method("GET")
        .uri(uri)
        .header(http::header::ORIGIN, WEB)
        .header(http::header::COOKIE, format!("mandate_session={token}"))
        .body(Body::empty())
        .unwrap();
    let res = app.router.clone().oneshot(req).await.unwrap();
    let (parts, body) = res.into_parts();
    let bytes = body.collect().await.unwrap().to_bytes().to_vec();
    (parts.status, parts.headers, bytes)
}
