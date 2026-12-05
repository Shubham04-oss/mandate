//! Sign-in through WorkOS's headless User Management API. WorkOS proves the person; the core
//! decides which tenant and member that is and issues its own session. The browser never sees
//! a WorkOS token, and WorkOS's error text never leaves this module.
use super::session::{self, NewPending, Session};
use super::{ApiError, ApiState, Input, ratelimit};
use crate::email::auth::sign_up_code_hash;
use crate::events::{self, Role, SignInMethod};
use crate::identity::{display_name, slug};
use crate::ids::{InvitationId, MemberId, TenantId};
use crate::store::{self, StoreError, Tx};
use async_trait::async_trait;
use axum::Router;
use axum::extract::{Path, RawQuery, Request, State};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use http::{HeaderMap, StatusCode, header};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use std::fmt;
use std::sync::Arc;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;
use uuid::Uuid;

/// A WorkOS secret (a pending authentication token, a TOTP secret); never printed.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(pub String);

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(..)")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthUser {
    pub id: String,
    pub email: String,
    pub email_verified: bool,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
}

/// A finished WorkOS authentication: who, and in which organization (if WorkOS chose one).
#[derive(Debug, Clone)]
pub struct Authenticated {
    pub user: AuthUser,
    pub org: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgRef {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Membership {
    pub org: String,
    pub org_name: String,
    pub role: String,
    pub active: bool,
}

#[derive(Debug, Clone)]
pub struct TotpEnrollment {
    pub factor: String,
    pub challenge: String,
    pub secret: Secret,
    /// The `otpauth://` URI the QR code encodes.
    pub uri: Secret,
}

#[derive(Debug, Clone)]
pub struct Invitation {
    pub email: String,
    pub org: Option<String>,
    pub inviter: Option<String>,
    pub pending: bool,
}

/// Where a WorkOS invitation stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InviteState {
    Pending,
    Accepted,
    Expired,
    Revoked,
    /// A state this crate version does not know.
    Other,
}

impl InviteState {
    pub fn as_str(self) -> &'static str {
        match self {
            InviteState::Pending => "pending",
            InviteState::Accepted => "accepted",
            InviteState::Expired => "expired",
            InviteState::Revoked => "revoked",
            InviteState::Other => "unknown",
        }
    }
}

/// An invitation to an organization, as the invites routes need it. Deliberately no token or
/// accept URL: those stay in WorkOS and the email path, so nothing here can leak them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgInvite {
    pub id: InvitationId,
    pub email: String,
    pub org: Option<String>,
    /// The role on joining; an invitation without a role slug joins as WorkOS's default, member.
    pub role: Role,
    pub state: InviteState,
    /// The inviter's WorkOS user id.
    pub inviter: Option<String>,
    pub expires_at: OffsetDateTime,
    pub created_at: OffsetDateTime,
}

/// Another step WorkOS asks for before it finishes a sign-in.
#[derive(Debug, Clone)]
pub enum Step {
    /// A TOTP code for the user's enrolled factor.
    Mfa {
        token: Secret,
        factor: String,
    },
    /// Two-step is required and the user has no factor yet.
    MfaSetup {
        token: Secret,
        user: String,
    },
    ChooseOrg {
        token: Secret,
        orgs: Vec<OrgRef>,
    },
    VerifyEmail {
        token: Secret,
        email: String,
        user: Option<String>,
    },
    Sso {
        /// WorkOS's own sso_required carries none; then SSO starts afresh.
        token: Option<Secret>,
        connection: String,
    },
    Methods {
        token: Secret,
        methods: Vec<String>,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error("another sign-in step is needed")]
    Step(Step),
    #[error("invalid credentials")]
    InvalidCredentials,
    #[error("invalid code")]
    CodeInvalid,
    #[error("expired code")]
    CodeExpired,
    #[error("pending step expired")]
    PendingExpired,
    #[error("rejected input")]
    Invalid,
    #[error("not found")]
    NotFound,
    #[error("already exists")]
    Conflict,
    /// WorkOS is limiting us; seconds to wait, if it said.
    #[error("workos rate limited")]
    RateLimited(Option<u64>),
    /// WorkOS has this sign-in method turned off for the environment, for everyone.
    #[error("sign-in method turned off")]
    MethodOff,
    /// A 4xx we have no mapping for, by kind only.
    #[error("workos rejected the request: {0}")]
    Rejected(String),
    /// By kind only (status and WorkOS error code), never WorkOS's message.
    #[error("workos request failed: {0}")]
    Upstream(String),
}

/// Every WorkOS call the sign-in API makes; WorkOS in production, a fake in tests.
#[async_trait]
pub trait AuthProvider: Send + Sync {
    async fn authenticate_with_password(
        &self,
        email: &str,
        password: &str,
        invitation: Option<&str>,
    ) -> Result<Authenticated, AuthError>;
    async fn create_magic_auth(&self, email: &str) -> Result<(), AuthError>;
    async fn authenticate_with_magic_auth(
        &self,
        email: &str,
        code: &str,
        invitation: Option<&str>,
    ) -> Result<Authenticated, AuthError>;
    async fn authenticate_with_email_verification(
        &self,
        token: &str,
        code: &str,
    ) -> Result<Authenticated, AuthError>;
    async fn authenticate_with_totp(
        &self,
        token: &str,
        challenge: &str,
        code: &str,
    ) -> Result<Authenticated, AuthError>;
    async fn authenticate_with_organization_selection(
        &self,
        token: &str,
        org: &str,
    ) -> Result<Authenticated, AuthError>;
    /// The SSO callback's authorization code.
    async fn authenticate_with_code(&self, code: &str) -> Result<Authenticated, AuthError>;
    /// The active SSO connection for an email domain, if any.
    async fn sso_connection(&self, domain: &str) -> Result<Option<String>, AuthError>;
    fn sso_authorization_url(
        &self,
        connection: &str,
        state: &str,
        redirect_uri: &str,
    ) -> Result<String, AuthError>;
    async fn create_password_reset(&self, email: &str) -> Result<(), AuthError>;
    /// The user whose password was reset.
    async fn confirm_password_reset(
        &self,
        token: &str,
        password: &str,
    ) -> Result<AuthUser, AuthError>;
    /// Replaces the user's password (used only to neutralise an unconfirmed sign-up password).
    async fn set_password(&self, user: &str, password: &str) -> Result<(), AuthError>;
    /// Empties the user's name (an unconfirmed sign-up's, when its password is neutralised).
    async fn clear_name(&self, user: &str) -> Result<(), AuthError>;
    async fn invitation(&self, token: &str) -> Result<Invitation, AuthError>;
    async fn user(&self, id: &str) -> Result<AuthUser, AuthError>;
    /// A new user whose email the caller already verified (sign-up's emailed code); `Conflict`
    /// if the email has an account.
    async fn create_user(
        &self,
        email: &str,
        password: &str,
        name: &str,
    ) -> Result<AuthUser, AuthError>;
    async fn send_verification_email(&self, user: &str) -> Result<(), AuthError>;
    async fn organization(&self, id: &str) -> Result<OrgRef, AuthError>;
    async fn create_organization(&self, name: &str) -> Result<OrgRef, AuthError>;
    async fn create_membership(&self, user: &str, org: &str, role: &str) -> Result<(), AuthError>;
    async fn memberships(&self, user: &str) -> Result<Vec<Membership>, AuthError>;
    /// The user's membership in exactly `org`, if WorkOS has one (active or not).
    async fn membership(&self, user: &str, org: &str) -> Result<Option<Membership>, AuthError>;
    /// Sets the user's role slug in exactly `org`; `NotFound` if they have no membership there.
    async fn set_role(&self, user: &str, org: &str, role: Role) -> Result<(), AuthError>;
    /// Deletes the user's membership in exactly `org`; `NotFound` if they have none there.
    async fn remove_membership(&self, user: &str, org: &str) -> Result<(), AuthError>;
    /// WorkOS user ids of the active `owner` memberships in `org`, every page.
    async fn active_owners(&self, org: &str) -> Result<Vec<String>, AuthError>;
    /// Invites `email` to `org` for `role`, from WorkOS user `inviter`, valid 7 days. `Conflict`
    /// if they are already a member or already have a pending invitation.
    async fn send_invitation(
        &self,
        email: &str,
        org: &str,
        role: Role,
        inviter: &str,
    ) -> Result<OrgInvite, AuthError>;
    /// The pending invitations to exactly `org`, every page.
    async fn pending_invitations(&self, org: &str) -> Result<Vec<OrgInvite>, AuthError>;
    /// The invitation, only if it is to exactly `org`; `NotFound` otherwise.
    async fn org_invitation(&self, id: &InvitationId, org: &str) -> Result<OrgInvite, AuthError>;
    /// Sends a pending invitation again; check it with `org_invitation` first.
    async fn resend_invitation(&self, id: &InvitationId) -> Result<OrgInvite, AuthError>;
    /// Revokes a pending invitation; check it with `org_invitation` first.
    async fn revoke_invitation(&self, id: &InvitationId) -> Result<(), AuthError>;
    async fn enroll_auth_factor(&self, user: &str) -> Result<TotpEnrollment, AuthError>;
    /// A new challenge on a factor; its id.
    async fn challenge_factor(&self, factor: &str) -> Result<String, AuthError>;
    async fn verify_challenge(&self, challenge: &str, code: &str) -> Result<bool, AuthError>;
    async fn has_totp(&self, user: &str) -> Result<bool, AuthError>;
}

impl From<AuthError> for ApiError {
    fn from(e: AuthError) -> Self {
        match e {
            AuthError::InvalidCredentials => ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid_credentials",
                "That email and password do not match.",
            ),
            AuthError::CodeInvalid => ApiError::new(
                StatusCode::BAD_REQUEST,
                "code_invalid",
                "That code is not right.",
            ),
            AuthError::CodeExpired => ApiError::new(
                StatusCode::BAD_REQUEST,
                "code_expired",
                "That code has expired. Ask for a new one.",
            ),
            AuthError::PendingExpired => pending_expired(),
            AuthError::Invalid => ApiError::invalid_input(),
            AuthError::NotFound => ApiError::new(StatusCode::NOT_FOUND, "not_found", "Not found."),
            AuthError::Conflict => {
                ApiError::new(StatusCode::CONFLICT, "conflict", "That already exists.")
            }
            // A step where none is expected (for example after SSO) is not something we can finish.
            AuthError::Step(_) => no_access(),
            AuthError::RateLimited(secs) => {
                tracing::warn!(?secs, "workos rate limited");
                // The core's own limiter waits a minute; WorkOS's hint is used when it is sane.
                let secs = secs.filter(|s| (1..=3600).contains(s)).unwrap_or(60);
                ApiError::rate_limited(secs as i64)
            }
            AuthError::MethodOff => {
                tracing::warn!("workos has this sign-in method turned off");
                ApiError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "method_off",
                    "Email codes aren't available right now. Sign in with your password instead.",
                )
            }
            AuthError::Rejected(kind) => {
                tracing::warn!(%kind, "workos rejected the request");
                ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "rejected",
                    "That could not be done. Please start again.",
                )
            }
            AuthError::Upstream(kind) => {
                tracing::warn!(%kind, "workos request failed");
                // 503, not 502: Cloudflare replaces an origin 502 with its own page, which drops the CORS headers.
                ApiError::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "internal",
                    "Sign-in is unavailable right now. Please try again.",
                )
            }
        }
    }
}

fn no_access() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        "no_access",
        "You do not have access to this organization.",
    )
}

/// WorkOS refused a new account's password; the token holder hears its rules.
fn weak_password() -> ApiError {
    ApiError::new(
        StatusCode::BAD_REQUEST,
        "invalid_input",
        "Choose a stronger password: at least 10 characters, hard to guess, and not one you use elsewhere.",
    )
}

/// A new password for an invited email that already has an account (told only to the token holder).
fn account_exists() -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        "conflict",
        "This email already has an account. Enter its password to join, or reset it with Forgot password on the sign-in page.",
    )
}

/// A sign-up for an email that already has an account: told only to whoever has its emailed code.
fn already_signed_up() -> ApiError {
    ApiError::new(
        StatusCode::CONFLICT,
        "conflict",
        "This email already has an account. Sign in instead, or reset its password with Forgot password on the sign-in page.",
    )
}

fn pending_expired() -> ApiError {
    ApiError::new(
        StatusCode::BAD_REQUEST,
        "pending_expired",
        "This sign-in has expired. Please start again.",
    )
}

/// Logs a failure the caller must not learn about (no account discovery), by kind only.
fn quietly(what: &str, r: Result<(), AuthError>) {
    match r {
        Ok(()) | Err(AuthError::NotFound | AuthError::Invalid) => {}
        Err(AuthError::Upstream(kind) | AuthError::Rejected(kind)) => {
            tracing::warn!(%kind, what, "workos request failed")
        }
        Err(e) => tracing::info!(error = %e, what, "workos refused"),
    }
}

fn bounded<'de, D: Deserializer<'de>>(
    d: D,
    max: usize,
    ok: impl Fn(char) -> bool,
) -> Result<String, D::Error> {
    let s = String::deserialize(d)?;
    if s.is_empty() || s.chars().count() > max || !s.chars().all(ok) {
        return Err(serde::de::Error::custom("invalid value"));
    }
    Ok(s)
}

/// An email as typed: trimmed, at most 254 characters, one `@` with text on both sides.
#[derive(Debug, Clone)]
pub struct Email(String);

impl Email {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    fn domain(&self) -> &str {
        self.0.rsplit_once('@').map_or("", |(_, d)| d)
    }
}

impl<'de> Deserialize<'de> for Email {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        let s = s.trim();
        let ok = s.len() <= 254
            && !s.chars().any(|c| c.is_whitespace() || c.is_control())
            && s.split_once('@').is_some_and(|(local, domain)| {
                !local.is_empty() && domain.contains('.') && !domain.contains('@')
            });
        if !ok {
            return Err(serde::de::Error::custom("invalid email"));
        }
        Ok(Email(s.to_owned()))
    }
}

/// A typed password, passed to WorkOS and never stored or printed.
#[derive(Clone)]
pub struct Password(String);

impl fmt::Debug for Password {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Password(..)")
    }
}

impl<'de> Deserialize<'de> for Password {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        bounded(d, 256, |c| c != '\0').map(Password)
    }
}

/// A one-time code (email or TOTP): letters and digits.
#[derive(Debug, Clone)]
pub struct Code(String);

impl<'de> Deserialize<'de> for Code {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        bounded(d, 64, |c| c.is_ascii_alphanumeric()).map(Code)
    }
}

/// An opaque id or token from a link or a previous step: URL-safe characters only.
#[derive(Debug, Clone)]
pub struct Opaque(String);

impl<'de> Deserialize<'de> for Opaque {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        bounded(d, 512, |c| {
            c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')
        })
        .map(Opaque)
    }
}

/// A person's or organization's name: trimmed, 1 to 128 characters, no control characters.
#[derive(Debug, Clone)]
pub struct Name(String);

impl<'de> Deserialize<'de> for Name {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        let s = s.trim();
        if s.is_empty() || s.chars().count() > 128 || s.chars().any(char::is_control) {
            return Err(serde::de::Error::custom("invalid name"));
        }
        Ok(Name(s.to_owned()))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmailOnly {
    email: Email,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmailCode {
    email: Email,
    code: Code,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmailPassword {
    email: Email,
    password: Password,
}

pub(crate) fn routes(state: &Arc<ApiState>) -> Router<Arc<ApiState>> {
    Router::new()
        .route("/v1/auth/code/start", post(code_start))
        .route("/v1/auth/code/verify", post(code_verify))
        .route("/v1/auth/password", post(password))
        .route("/v1/auth/sign-up", post(sign_up))
        .route("/v1/auth/verify-email", post(verify_email))
        .route("/v1/auth/verify-email/resend", post(resend))
        .route("/v1/auth/mfa/verify", post(mfa_verify))
        .route("/v1/auth/mfa/setup", post(mfa_setup))
        .route("/v1/auth/mfa/enable", post(mfa_enable))
        .route("/v1/auth/choose-org", post(choose_org))
        .route("/v1/auth/sso/start", post(sso_start))
        .route("/v1/auth/sso/callback", get(sso_callback))
        .route("/v1/auth/password/forgot", post(forgot))
        .route("/v1/auth/password/reset", post(reset))
        .route("/v1/auth/invite/{token}", get(invite))
        .route("/v1/auth/invite/{token}/accept", post(invite_accept))
        .route("/v1/auth/sign-out", post(sign_out))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            replace_session,
        ))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            ratelimit::limit,
        ))
        .route("/v1/me", get(me_route))
}

async fn code_start(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<EmailOnly>,
) -> Result<StatusCode, ApiError> {
    match unsent(s.auth.create_magic_auth(b.email.as_str()).await) {
        Some(e) => Err(e.into()),
        None => Ok(StatusCode::ACCEPTED),
    }
}

/// Why no code went out, when that is true for every email alike: WorkOS down (ORY-280).
/// Anything about one account stays a quiet 202, so the answer never says who has one.
fn unsent(r: Result<(), AuthError>) -> Option<AuthError> {
    match r {
        Err(e @ AuthError::Upstream(_)) => Some(e),
        // One organization's SSO policy refuses codes the same way, so this must read like a sent
        // code; the warning lets us notice codes turned off for everyone.
        Err(AuthError::MethodOff) => {
            tracing::warn!("workos refused a magic code: method not allowed");
            None
        }
        r => {
            quietly("magic code", r);
            None
        }
    }
}

async fn code_verify(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<EmailCode>,
) -> Result<Response, ApiError> {
    let r = s
        .auth
        .authenticate_with_magic_auth(b.email.as_str(), &b.code.0, None)
        .await;
    outcome(&s, r, Via::new(SignInMethod::MagicCode)).await
}

async fn password(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<EmailPassword>,
) -> Result<Response, ApiError> {
    let r = s
        .auth
        .authenticate_with_password(b.email.as_str(), &b.password.0, None)
        .await;
    let r = guard_password(&s, b.email.as_str(), r).await?;
    outcome(&s, r, Via::new(SignInMethod::Password)).await
}

/// Whether WorkOS took the credentials: signed in, or a further step other than proving the email.
fn accepted(r: &Result<Authenticated, AuthError>) -> bool {
    match r {
        Ok(_) => true,
        Err(AuthError::Step(step)) => !matches!(step, Step::VerifyEmail { .. }),
        Err(_) => false,
    }
}

/// The old sign-up's row for this WorkOS user or email: its user id and whether its password was
/// already neutralised. Sign-up makes no rows since ORY-291; one with no user (WorkOS never
/// answered) guards nobody, so it no longer blocks an account that existed before it.
// ponytail: the guard and `sign_up_passwords` go once the rows made before ORY-291 drain.
async fn sign_up_row(
    s: &ApiState,
    user: Option<&str>,
    email: &str,
) -> Result<Option<(Option<String>, bool)>, ApiError> {
    let mut tx = s.store.begin_untenanted().await?;
    let row = sqlx::query_as(
        "select workos_user_id, neutralised_at is not null from sign_up_passwords \
         where workos_user_id is not null and (workos_user_id = $1 or email = lower($2)) \
         order by workos_user_id = $1 desc limit 1",
    )
    .bind(user)
    .bind(email.trim())
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row)
}

/// Deletes the row: its password was confirmed (only while not neutralised) or, with `all`,
/// replaced by its owner through a reset.
async fn forget_sign_up_password(
    s: &ApiState,
    user: Option<&str>,
    email: &str,
    all: bool,
) -> Result<(), ApiError> {
    let mut tx = s.store.begin_untenanted().await?;
    sqlx::query(
        "delete from sign_up_passwords where (workos_user_id = $1 or email = lower($2)) \
         and ($3 or neutralised_at is null)",
    )
    .bind(user)
    .bind(email.trim())
    .bind(all)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Sets 256 random bits as the user's password through WorkOS (nobody ever learns it), then
/// marks the row. The row stays: a password WorkOS took before the new one landed is still refused.
async fn neutralise(s: &ApiState, user: &str) -> Result<(), ApiError> {
    s.auth.set_password(user, &session::secret()?).await?;
    // The name came from the same unconfirmed sign-up (F25). Best effort: the password is the guard.
    quietly("clear sign-up name", s.auth.clear_name(user).await);
    let mut tx = s.store.begin_untenanted().await?;
    sqlx::query(
        "update sign_up_passwords set neutralised_at = now() \
         where workos_user_id = $1 and neutralised_at is null",
    )
    .bind(user)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// A password WorkOS took while our sign-up row exists for that user (confirmed by nobody, or
/// already neutralised) is refused; an unneutralised password is neutralised first.
async fn guard_password(
    s: &ApiState,
    typed_email: &str,
    r: Result<Authenticated, AuthError>,
) -> Result<Result<Authenticated, AuthError>, ApiError> {
    if !accepted(&r) {
        return Ok(r);
    }
    // By the user WorkOS names; only a step that names nobody falls back to the typed email.
    let (user, email) = match &r {
        Ok(a) => (Some(a.user.id.as_str()), a.user.email.as_str()),
        Err(_) => (None, typed_email),
    };
    let Some((row_user, neutralised)) = sign_up_row(s, user, email).await? else {
        return Ok(r);
    };
    if !neutralised
        && let Some(row_user) = &row_user
        && user.is_none_or(|u| u == row_user)
    {
        neutralise(s, row_user).await?;
    }
    Ok(Err(AuthError::InvalidCredentials))
}

/// A new session and the `Me` it shows; becomes the JSON answer or the SSO redirect.
pub(crate) struct SignedIn {
    token: String,
    me: Value,
}

impl SignedIn {
    fn into_json(self) -> Result<Response, ApiError> {
        let mut r = axum::Json(json!({ "status": "signed_in", "me": self.me })).into_response();
        r.headers_mut()
            .insert(header::SET_COOKIE, session::set_cookie(&self.token)?);
        Ok(r)
    }
}

/// How a sign-in began and what its steps did so far; kept with each step it leaves, so the
/// step that finishes it records them.
#[derive(Debug, Clone, Copy)]
struct Via {
    method: SignInMethod,
    chose_org: bool,
    enabled_two_step: bool,
}

impl Via {
    fn new(method: SignInMethod) -> Via {
        Via {
            method,
            chose_org: false,
            enabled_two_step: false,
        }
    }

    /// A stored step's. Only password and code sign-ins leave steps (SSO's landing runs none),
    /// and a step stored before `via` named every method was a code sign-in's.
    fn of(data: &Value) -> Via {
        let method = match data["via"].as_str() {
            Some("password") => SignInMethod::Password,
            Some("sso") => SignInMethod::Sso,
            _ => SignInMethod::MagicCode,
        };
        Via {
            method,
            chose_org: data["chose_org"] == true,
            enabled_two_step: data["enabled_two_step"] == true,
        }
    }

    fn password(self) -> bool {
        self.method == SignInMethod::Password
    }

    fn keep(self, data: &mut Value) {
        data["via"] = json!(self.method.as_str());
        if self.chose_org {
            data["chose_org"] = json!(true);
        }
        if self.enabled_two_step {
            data["enabled_two_step"] = json!(true);
        }
    }
}

/// Spec 4.2: signed in, another step, or an error.
async fn outcome(
    s: &ApiState,
    r: Result<Authenticated, AuthError>,
    via: Via,
) -> Result<Response, ApiError> {
    match r {
        Ok(a) => finish(s, a, via).await?.into_json(),
        Err(AuthError::Step(step)) => next(s, step, via).await,
        Err(e) => Err(e.into()),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SignUp {
    email: Email,
    password: Password,
    name: Name,
    org_name: Name,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PendingCode {
    pending: Opaque,
    code: Code,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct VerifyCode {
    pending: Opaque,
    code: Code,
    /// Sign-up's step only: the password chosen at sign-up, sent again (the core never keeps it).
    #[serde(default)]
    password: Option<Password>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PendingOnly {
    pending: Opaque,
}

/// The unexpired tenantless step with this id and one of `kinds`.
async fn find_pending(
    s: &ApiState,
    id: &str,
    kinds: &[&str],
) -> Result<session::Pending, ApiError> {
    let mut tx = s.store.begin_untenanted().await?;
    let p = session::pending(&mut tx, id, kinds, OffsetDateTime::now_utc()).await?;
    tx.commit().await?;
    p.ok_or_else(pending_expired)
}

/// `find_pending`, spent in the same statement: a double submit gets `pending_expired`.
async fn take_pending(
    s: &ApiState,
    id: &str,
    kinds: &[&str],
) -> Result<session::Pending, ApiError> {
    let mut tx = s.store.begin_untenanted().await?;
    let p = session::take_pending(&mut tx, id, kinds, OffsetDateTime::now_utc()).await?;
    tx.commit().await?;
    p.ok_or_else(pending_expired)
}

async fn drop_pending(s: &ApiState, id: &str) -> Result<(), ApiError> {
    let mut tx = s.store.begin_untenanted().await?;
    session::delete_pending(&mut tx, id).await?;
    tx.commit().await?;
    Ok(())
}

/// The outcome of finishing a step: a wrong code may be retried on the same step (the rate
/// limit caps guesses); anything else uses the step up.
async fn settle(
    s: &ApiState,
    pending: &str,
    r: Result<Authenticated, AuthError>,
    via: Via,
) -> Result<Response, ApiError> {
    if !matches!(
        r,
        Err(AuthError::CodeInvalid | AuthError::CodeExpired | AuthError::Invalid)
    ) {
        drop_pending(s, pending).await?;
    }
    outcome(s, r, via).await
}

/// WorkOS's own password rules apply too; this floor is checked first, for every email alike.
const MIN_PASSWORD: usize = 10;
/// Wrong codes a sign-up takes; the last drops it. The per-email limit also caps guesses a minute.
const SIGN_UP_TRIES: i32 = 3;
/// Wrong sign-up codes one email takes in a UTC day, across sign-ups, before its sign-ups are
/// refused until the next: a fresh sign-up per 3 guesses must not mean thousands a day.
pub const SIGN_UP_FAILS_PER_DAY: i32 = 10;
/// Codes one sign-up may be sent, its first included.
const SIGN_UP_SENDS: i32 = 5;

/// Answers and works the same whether or not the email already has an account (no account
/// discovery, by answer or by timing): nothing reaches WorkOS until the emailed code is verified,
/// so an unverified sign-up claims no email and sets no password or name (ORY-291).
async fn sign_up(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<SignUp>,
) -> Result<Response, ApiError> {
    if b.password.0.chars().count() < MIN_PASSWORD {
        return Err(ApiError::invalid_input());
    }
    let now = OffsetDateTime::now_utc();
    let id = Uuid::new_v4();
    let mut tx = s.store.begin_untenanted().await?;
    sqlx::query("delete from sign_ups where expires_at <= $1")
        .bind(now)
        .execute(&mut *tx)
        .await?;
    // The auth email loop sends its code: the same work for every email.
    sqlx::query(
        "insert into sign_ups (id, email, name, org_name, expires_at) values ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(b.email.as_str())
    .bind(&b.name.0)
    .bind(&b.org_name.0)
    .bind(now + session::PENDING_TTL)
    .execute(&mut *tx)
    .await?;
    let step = NewPending {
        kind: "sign_up",
        workos_token: None,
        email: Some(b.email.as_str()),
        data: json!({ "sign_up": id }),
        tenant: None,
    };
    let pending = session::create_pending(&mut tx, step, now).await?;
    tx.commit().await?;
    let body = json!({ "status": "next", "next": "verify_email", "pending": pending });
    Ok((StatusCode::ACCEPTED, axum::Json(body)).into_response())
}

/// A sign-up step's sign-up; none for a step from before ORY-291, which can't finish.
fn sign_up_id(p: &session::Pending) -> Option<Uuid> {
    p.data["sign_up"]
        .as_str()
        .and_then(|v| Uuid::parse_str(v).ok())
}

struct SignUpRow {
    email: String,
    name: String,
    org_name: String,
}

enum CodeCheck {
    /// The right code: the sign-up is claimed, so a double submit gets `Gone`.
    Right(SignUpRow),
    Wrong,
    /// Expired, being verified, dropped after its last wrong code, or never there.
    Gone,
}

/// Checks a code against the sign-up's under its row lock: a right one claims the sign-up; a
/// wrong one counts, and the last allowed drops it.
async fn check_sign_up_code(s: &ApiState, id: Uuid, code: &str) -> Result<CodeCheck, ApiError> {
    let now = OffsetDateTime::now_utc();
    let mut tx = s.store.begin_untenanted().await?;
    let row: Option<(String, String, String, Option<Vec<u8>>)> = sqlx::query_as(
        "select email, name, org_name, code_hash from sign_ups \
         where id = $1 and claimed_at is null and expires_at > $2 for update",
    )
    .bind(id)
    .bind(now)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((email, name, org_name, hash)) = row else {
        return Ok(CodeCheck::Gone);
    };
    // Before any code was sent there is no hash, and every code is wrong.
    let right = hash.is_some_and(|h| bool::from(sign_up_code_hash(id, code).ct_eq(h.as_slice())));
    if right {
        sqlx::query("update sign_ups set claimed_at = $2 where id = $1")
            .bind(id)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok(CodeCheck::Right(SignUpRow {
            email,
            name,
            org_name,
        }));
    }
    let wrong: i32 = sqlx::query_scalar(
        "update sign_ups set wrong_codes = wrong_codes + 1 where id = $1 returning wrong_codes",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    let last = wrong >= SIGN_UP_TRIES;
    if last {
        sqlx::query("delete from sign_ups where id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(if last {
        CodeCheck::Gone
    } else {
        CodeCheck::Wrong
    })
}

/// Ends a claimed sign-up: spent (`done`), or released so its right code can be tried again.
async fn settle_sign_up(s: &ApiState, id: Uuid, done: bool) -> Result<(), ApiError> {
    let mut tx = s.store.begin_untenanted().await?;
    let sql = if done {
        "delete from sign_ups where id = $1"
    } else {
        "update sign_ups set claimed_at = null where id = $1"
    };
    sqlx::query(sql).bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

async fn verify_email(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<VerifyCode>,
) -> Result<Response, ApiError> {
    let p = find_pending(&s, &b.pending.0, &["verify_email", "sign_up"]).await?;
    // Per email too: a new step (a new sign-up, another password sign-in) must not mean new guesses.
    let email = p.email.as_deref().ok_or_else(pending_expired)?;
    ratelimit::charge(&s, &ratelimit::email_key(email)).await?;
    if p.kind == "verify_email" {
        let token = p.workos_token.ok_or_else(pending_expired)?;
        let r = s
            .auth
            .authenticate_with_email_verification(&token, &b.code.0)
            .await;
        let via = Via::of(&p.data);
        // A password sign-in's step: the password and the emailed code together are as good as
        // sign-up's own verify step. Any other step confirms nothing.
        if via.password() && accepted(&r) {
            forget_sign_up_password(&s, None, email, false).await?;
        }
        return settle(&s, &b.pending.0, r, via).await;
    }
    let id = sign_up_id(&p).ok_or_else(pending_expired)?;
    let password = b
        .password
        .filter(|pw| pw.0.chars().count() >= MIN_PASSWORD)
        .ok_or_else(ApiError::invalid_input)?;
    // Each guess takes one of the email's slots for the day before it is compared; a right one
    // gives it back.
    let fails = format!("sign-up-fails:{}", email.trim().to_lowercase());
    if ratelimit::day_count(&s.store, &fails, 1).await? > SIGN_UP_FAILS_PER_DAY {
        drop_pending(&s, &b.pending.0).await?;
        return Err(TWO_STEP_LOCKED);
    }
    let su = match check_sign_up_code(&s, id, &b.code.0).await? {
        CodeCheck::Right(su) => {
            if let Err(error) = ratelimit::day_count(&s.store, &fails, -1).await {
                tracing::warn!(%error, "sign-up guess slot not given back");
            }
            su
        }
        CodeCheck::Wrong => return Err(AuthError::CodeInvalid.into()),
        CodeCheck::Gone => return Err(pending_expired()),
    };
    // Only the inbox's holder gets this far, so only they learn whether the email has an account.
    match s.auth.create_user(&su.email, &password.0, &su.name).await {
        Ok(user) => {
            settle_sign_up(&s, id, true).await?;
            drop_pending(&s, &b.pending.0).await?;
            create_org(&s, user, &su.org_name).await?.into_json()
        }
        Err(AuthError::Conflict) => {
            settle_sign_up(&s, id, true).await?;
            drop_pending(&s, &b.pending.0).await?;
            Err(already_signed_up())
        }
        // A password WorkOS refuses, or WorkOS down: the right code stands for another try.
        // ponytail: if WorkOS made the user but the answer was lost, the retry hears "already has
        // an account" and the org is never made; signing up again can't make it either.
        Err(e) => {
            settle_sign_up(&s, id, false).await?;
            Err(match e {
                AuthError::Invalid => weak_password(),
                e => e.into(),
            })
        }
    }
}

/// Self-serve sign-up: a new WorkOS organization and tenant with this person as its owner.
async fn create_org(s: &ApiState, user: AuthUser, org_name: &str) -> Result<SignedIn, ApiError> {
    // ponytail: a failure after the org is created leaves it without a tenant; signing up again
    // makes another. Fine for v1; a retry key would make it idempotent.
    let org = s.auth.create_organization(org_name).await?;
    s.auth
        .create_membership(&user.id, &org.id, Role::Owner.as_str())
        .await?;
    let memberships = s.auth.memberships(&user.id).await?;
    let tenant = tenant_for(s, &org.id).await?;
    let profile = profile(&user, &org.name, &memberships, false);
    let mut tx = s.store.begin(&tenant).await?;
    let member = insert_member(&mut tx, &user, Role::Owner)
        .await?
        .ok_or_else(no_access)?;
    let actor = || events::Actor::Member(member.clone());
    events::publish(
        &mut tx,
        events::Event::OrganizationCreated { actor: actor() },
    )
    .await?;
    events::publish(
        &mut tx,
        events::Event::MemberCreated {
            member: member.clone(),
            actor: actor(),
        },
    )
    .await?;
    let via = Via::new(SignInMethod::Password);
    events::publish(
        &mut tx,
        events::Event::MemberSignedUp {
            member: member.clone(),
            method: via.method,
        },
    )
    .await?;
    sign_in(tx, &tenant, &member, &user.id, Role::Owner, &profile, via).await
}

/// Always 202 for a step that exists: a sign-up's code is queued again for the auth email loop
/// (at most `SIGN_UP_SENDS` in all), and WorkOS sends a sign-in's again.
async fn resend(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<PendingOnly>,
) -> Result<StatusCode, ApiError> {
    let p = find_pending(&s, &b.pending.0, &["verify_email", "sign_up"]).await?;
    if p.kind == "sign_up" {
        if let Some(id) = sign_up_id(&p) {
            let mut tx = s.store.begin_untenanted().await?;
            sqlx::query(
                "update sign_ups set sent_at = null where id = $1 and sent_at is not null \
                 and claimed_at is null and sends < $2 and expires_at > $3",
            )
            .bind(id)
            .bind(SIGN_UP_SENDS)
            .bind(OffsetDateTime::now_utc())
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
        }
    } else if let Some(user) = p.data["user"].as_str() {
        quietly(
            "verification email",
            s.auth.send_verification_email(user).await,
        );
    }
    Ok(StatusCode::ACCEPTED)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MfaSetup {
    #[serde(default)]
    pending: Option<Opaque>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MfaEnable {
    #[serde(default)]
    pending: Option<Opaque>,
    challenge: Opaque,
    code: Code,
}

/// Wrong two-step codes one factor takes in a UTC day before it is locked until the next: about
/// 10 guesses a day for someone holding the password, not the 7,200 the minute bucket allows.
pub const TOTP_FAILS_PER_DAY: i32 = 10;
/// Wrong codes one sign-in step takes before it is dropped, so more guesses need the password again.
pub const TOTP_STEP_TRIES: i32 = 3;

/// `daily_limit`, as for phone codes, so the web shows this sentence as it is.
const TWO_STEP_LOCKED: ApiError = ApiError::new(
    StatusCode::TOO_MANY_REQUESTS,
    "daily_limit",
    "Too many wrong codes today. Please try again tomorrow.",
);

async fn mfa_verify(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<PendingCode>,
) -> Result<Response, ApiError> {
    let p = find_pending(&s, &b.pending.0, &["mfa"]).await?;
    let via = Via::of(&p.data);
    let (Some(token), Some(challenge), Some(factor)) = (
        p.workos_token,
        p.data["challenge"].as_str(),
        p.data["factor"].as_str(),
    ) else {
        return Err(pending_expired());
    };
    // The factor is the user's own: a fresh step per guess draws on the same bucket.
    ratelimit::charge(&s, &format!("factor:{factor}")).await?;
    // Each guess takes one of the day's slots before WorkOS sees it, so parallel guesses can't
    // pass the cap; a code WorkOS took, or couldn't check, gives its slot back.
    let fails = format!("totp-fails:{factor}");
    let today = ratelimit::day_count(&s.store, &fails, 1).await?;
    if today > TOTP_FAILS_PER_DAY {
        if today == TOTP_FAILS_PER_DAY + 1 {
            tracing::warn!("two-step locked for the day after wrong codes");
        }
        drop_pending(&s, &b.pending.0).await?;
        return Err(TWO_STEP_LOCKED);
    }
    let r = s
        .auth
        .authenticate_with_totp(&token, challenge, &b.code.0)
        .await;
    // Not guesses: WorkOS couldn't check the code, or the step or method was gone before it did.
    let unchecked = matches!(
        r,
        Err(AuthError::Upstream(_)
            | AuthError::RateLimited(_)
            | AuthError::PendingExpired
            | AuthError::MethodOff)
    );
    if accepted(&r) || unchecked {
        if let Err(error) = ratelimit::day_count(&s.store, &fails, -1).await {
            // Failing to give it back only costs the person a guess.
            tracing::warn!(%error, "two-step guess slot not given back");
        }
    } else if ratelimit::day_count(&s.store, &format!("totp-step:{}", b.pending.0), 1).await?
        >= TOTP_STEP_TRIES
    {
        drop_pending(&s, &b.pending.0).await?;
        // Says the step is gone now, so the web starts over instead of taking a fourth code.
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "pending_expired",
            "Too many wrong codes. Please sign in again.",
        ));
    }
    settle(&s, &b.pending.0, r, via).await
}

fn qr_svg(uri: &str) -> Result<String, ApiError> {
    let code = qrcode::QrCode::new(uri.as_bytes()).map_err(|_| ApiError::internal())?;
    Ok(code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(200, 200)
        .build())
}

/// Enrolls a TOTP factor, either to finish a sign-in that requires two-step (`pending`) or
/// for the signed-in member. `challenge` is our own step id, never WorkOS's.
async fn mfa_setup(
    State(s): State<Arc<ApiState>>,
    headers: HeaderMap,
    Input(b): Input<MfaSetup>,
) -> Result<Response, ApiError> {
    let now = OffsetDateTime::now_utc();
    let (mut tx, user, token, member, tenant, via) = match &b.pending {
        Some(pending) => {
            let p = find_pending(&s, &pending.0, &["mfa_setup"]).await?;
            let user = p.data["user"]
                .as_str()
                .ok_or_else(pending_expired)?
                .to_owned();
            let tx = s.store.begin_untenanted().await?;
            let via = Via::of(&p.data);
            (tx, user, p.workos_token, None, None, Some(via))
        }
        None => {
            let me = session::current(&s, &headers).await?;
            let mut tx = s.store.begin(&me.tenant).await?;
            let user: Option<String> = sqlx::query_scalar(
                "select workos_user_id from members where tenant_id = current_setting('mandate.tenant', true) and id = $1",
            )
            .bind(me.member.as_str())
            .fetch_one(&mut *tx)
            .await?;
            let user = user.ok_or_else(ApiError::signed_out)?;
            (tx, user, None, Some(me.member), Some(me.tenant), None)
        }
    };
    let e = s.auth.enroll_auth_factor(&user).await?;
    let mut data = json!({ "challenge": e.challenge, "member": member, "user": user });
    if let Some(via) = via {
        via.keep(&mut data);
    }
    let challenge = session::create_pending(
        &mut tx,
        NewPending {
            kind: "mfa_enable",
            workos_token: token.as_deref(),
            email: None,
            data,
            tenant: tenant.as_ref(),
        },
        now,
    )
    .await?;
    if let Some(pending) = &b.pending {
        session::delete_pending(&mut tx, &pending.0).await?;
    }
    tx.commit().await?;
    let body = json!({ "qr_svg": qr_svg(&e.uri.0)?, "secret": e.secret.0, "challenge": challenge });
    Ok(axum::Json(body).into_response())
}

/// With `pending`, finishes the sign-in; without, turns two-step on for the signed-in member.
async fn mfa_enable(
    State(s): State<Arc<ApiState>>,
    headers: HeaderMap,
    Input(b): Input<MfaEnable>,
) -> Result<Response, ApiError> {
    if b.pending.is_some() {
        let p = find_pending(&s, &b.challenge.0, &["mfa_enable"]).await?;
        let (Some(token), Some(challenge), Some(user)) = (
            p.workos_token,
            p.data["challenge"].as_str(),
            p.data["user"].as_str(),
        ) else {
            return Err(pending_expired());
        };
        // Per WorkOS user: setting up again gives a new challenge, not new guesses.
        ratelimit::charge(&s, &format!("user:{user}")).await?;
        let r = s
            .auth
            .authenticate_with_totp(&token, challenge, &b.code.0)
            .await;
        // Recorded as a setting change once the sign-in it belongs to has a member.
        let via = Via {
            enabled_two_step: matches!(r, Ok(_) | Err(AuthError::Step(_))),
            ..Via::of(&p.data)
        };
        return settle(&s, &b.challenge.0, r, via).await;
    }
    let me = session::current(&s, &headers).await?;
    let now = OffsetDateTime::now_utc();
    let mut tx = s.store.begin(&me.tenant).await?;
    let p = session::pending(&mut tx, &b.challenge.0, &["mfa_enable"], now).await?;
    tx.commit().await?;
    let p = p.ok_or_else(pending_expired)?;
    let (challenge, user) = match (
        p.data["member"].as_str(),
        p.data["challenge"].as_str(),
        p.data["user"].as_str(),
    ) {
        (Some(m), Some(c), Some(u)) if m == me.member.as_str() && p.workos_token.is_none() => {
            (c, u)
        }
        _ => return Err(pending_expired()),
    };
    ratelimit::charge(&s, &format!("user:{user}")).await?;
    if !s.auth.verify_challenge(challenge, &b.code.0).await? {
        return Err(AuthError::CodeInvalid.into());
    }
    let mut tx = s.store.begin(&me.tenant).await?;
    session::delete_pending(&mut tx, &b.challenge.0).await?;
    sqlx::query(
        "update sessions set profile = jsonb_set(profile, '{mfa_enabled}', 'true') \
         where tenant_id = current_setting('mandate.tenant', true) and member = $1",
    )
    .bind(me.member.as_str())
    .execute(&mut *tx)
    .await?;
    events::publish(
        &mut tx,
        events::Event::SettingChanged {
            by: me.member.clone(),
            setting: events::Setting::TwoStep,
            space: None,
            kind: None,
            agent: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChooseOrg {
    pending: Opaque,
    org: TenantId,
}

/// Only an org WorkOS offered for this step; WorkOS checks the membership again.
async fn choose_org(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<ChooseOrg>,
) -> Result<Response, ApiError> {
    let p = find_pending(&s, &b.pending.0, &["choose_org"]).await?;
    let org = p.data["orgs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|o| o["id"].as_str())
        .find(|id| slug(id) == b.org.as_str())
        .ok_or_else(no_access)?
        .to_owned();
    let token = p.workos_token.ok_or_else(pending_expired)?;
    let r = s
        .auth
        .authenticate_with_organization_selection(&token, &org)
        .await;
    let via = Via {
        chose_org: true,
        ..Via::of(&p.data)
    };
    settle(&s, &b.pending.0, r, via).await
}

async fn sso_start(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<EmailOnly>,
) -> Result<Response, ApiError> {
    let domain = b.email.domain().to_lowercase();
    let connection = s
        .auth
        .sso_connection(&domain)
        .await?
        .ok_or(AuthError::NotFound)?;
    let (_, url, cookie) = sso_redirect(&s, &connection, None).await?;
    let mut r = axum::Json(json!({ "redirect_url": url })).into_response();
    r.headers_mut().insert(header::SET_COOKIE, cookie);
    Ok(r)
}

fn redirect(to: &str, cookies: &[http::HeaderValue]) -> Response {
    let mut r = StatusCode::FOUND.into_response();
    if let Ok(v) = http::HeaderValue::from_str(to) {
        r.headers_mut().insert(header::LOCATION, v);
    }
    for c in cookies {
        r.headers_mut().append(header::SET_COOKIE, c.clone());
    }
    r
}

/// WorkOS sends the browser back here: the state must match this browser's cookie and an
/// unused SSO step. Lands on the web app either way, signed in or with an error code.
async fn sso_callback(
    State(s): State<Arc<ApiState>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let clear = session::clear_sso_cookie();
    match sso_finish(&s, &headers, query.as_deref().unwrap_or_default()).await {
        Ok(signed_in) => match session::set_cookie(&signed_in.token) {
            Ok(c) => redirect(&format!("{}/", s.web_origin), &[c, clear]),
            Err(e) => redirect(
                &format!("{}/sign-in?error={}", s.web_origin, e.code()),
                &[clear],
            ),
        },
        Err(e) => redirect(
            &format!("{}/sign-in?error={}", s.web_origin, e.code()),
            &[clear],
        ),
    }
}

async fn sso_finish(s: &ApiState, headers: &HeaderMap, query: &str) -> Result<SignedIn, ApiError> {
    let param = |name: &str| {
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
            .filter(|v| !v.is_empty() && v.len() <= 512)
    };
    let (Some(code), Some(state)) = (param("code"), param("state")) else {
        return Err(ApiError::forbidden());
    };
    if session::named_cookie(headers, session::SSO_COOKIE) != Some(state.as_str()) {
        return Err(ApiError::forbidden());
    }
    // Single use, whatever happens next.
    take_pending(s, &state, &["sso"])
        .await
        .map_err(|_| ApiError::forbidden())?;
    match s.auth.authenticate_with_code(&code).await {
        Ok(a) => finish(s, a, Via::new(SignInMethod::Sso)).await,
        Err(AuthError::Step(step)) => Err(step_error(&step)),
        Err(e) => Err(e.into()),
    }
}

/// A step the SSO landing cannot run: tells the sign-in page which one.
fn step_error(step: &Step) -> ApiError {
    match step {
        Step::Mfa { .. } | Step::MfaSetup { .. } => ApiError::new(
            StatusCode::UNAUTHORIZED,
            "mfa_required",
            "Two-step verification is required.",
        ),
        Step::ChooseOrg { .. } => ApiError::new(
            StatusCode::BAD_REQUEST,
            "org_required",
            "Choose an organization.",
        ),
        Step::VerifyEmail { .. } => ApiError::new(
            StatusCode::FORBIDDEN,
            "email_unverified",
            "Please verify your email.",
        ),
        Step::Sso { .. } | Step::Methods { .. } => no_access(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reset {
    token: Opaque,
    password: Password,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Accept {
    #[serde(default)]
    password: Option<Password>,
    #[serde(default)]
    name: Option<Name>,
    #[serde(default)]
    code: Option<Code>,
}

/// Always 202: whether the email has an account is not the caller's to learn.
async fn forgot(State(s): State<Arc<ApiState>>, Input(b): Input<EmailOnly>) -> StatusCode {
    quietly(
        "password reset",
        s.auth.create_password_reset(b.email.as_str()).await,
    );
    StatusCode::ACCEPTED
}

async fn reset(
    State(s): State<Arc<ApiState>>,
    Input(b): Input<Reset>,
) -> Result<StatusCode, ApiError> {
    let user = match s
        .auth
        .confirm_password_reset(&b.token.0, &b.password.0)
        .await
    {
        Ok(user) => user,
        Err(AuthError::NotFound) => return Err(AuthError::CodeInvalid.into()),
        Err(e) => return Err(e.into()),
    };
    // First, while nothing else can fail first: every session in every tenant ends.
    // ponytail: the password is changed and the token spent before this runs, so if it fails the
    // reset cannot be retried and sessions live on; a failure here needs an operator.
    let mut tx = s.store.begin_untenanted().await?;
    sqlx::query("select end_sessions_for_workos_user($1)")
        .bind(&user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    // The owner chose this password through the emailed link: nothing unconfirmed is left.
    forget_sign_up_password(&s, Some(&user.id), &user.email, true).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A pending invitation, or 404 for anything else (unknown, used, revoked, malformed).
async fn pending_invitation(s: &ApiState, token: &str) -> Result<Invitation, ApiError> {
    let ok = !token.is_empty()
        && token.len() <= 512
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !ok {
        return Err(AuthError::NotFound.into());
    }
    match s.auth.invitation(token).await? {
        i if i.pending && i.org.is_some() => Ok(i),
        _ => Err(AuthError::NotFound.into()),
    }
}

async fn invite(
    State(s): State<Arc<ApiState>>,
    Path(token): Path<String>,
) -> Result<axum::Json<Value>, ApiError> {
    let inv = pending_invitation(&s, &token).await?;
    let org_id = inv.org.as_deref().unwrap_or_default();
    let org = s.auth.organization(org_id).await?;
    let inviter = match &inv.inviter {
        Some(id) => Some(s.auth.user(id).await?),
        None => None,
    };
    let mut summary = None;
    let mut inviter_id = inviter.as_ref().map(|u| slug(&u.id));
    if let Some(tenant) = s.store.tenant_for_org(org_id).await? {
        let mut tx = s.store.begin(&tenant).await?;
        summary = Some(
            sqlx::query_as(
                "select (select count(*) from members where tenant_id = current_setting('mandate.tenant', true)), \
                        (select count(*) from agents where tenant_id = current_setting('mandate.tenant', true) and not disabled)",
            )
            .fetch_one(&mut *tx)
            .await?,
        );
        if let Some(u) = &inviter
            && let Some(m) = store::member_for_workos_user(&mut tx, &u.id).await?
        {
            inviter_id = Some(m.to_string());
        }
        tx.commit().await?;
    }
    let inviter = inviter.map(|u| {
        json!({
            "id": inviter_id,
            "name": u.name.unwrap_or_else(|| u.email.clone()),
            "email": u.email,
            "avatar_url": u.avatar_url,
        })
    });
    Ok(axum::Json(json!({
        "org": org_json(&slug(&org.id), &org.name, summary),
        "inviter": inviter,
        "email": inv.email,
    })))
}

/// A new account (`password`, `name`) or an existing one (`code` from `code/start`) accepts the
/// invitation through WorkOS; then the normal outcome.
async fn invite_accept(
    State(s): State<Arc<ApiState>>,
    Path(token): Path<String>,
    Input(b): Input<Accept>,
) -> Result<Response, ApiError> {
    let inv = pending_invitation(&s, &token).await?;
    // The layer counted the token; another invitation for the same email must not mean new guesses.
    ratelimit::charge(&s, &ratelimit::email_key(&inv.email)).await?;
    let via = Via::new(match b.password {
        Some(_) => SignInMethod::Password,
        None => SignInMethod::MagicCode,
    });
    let r = match (b.password, b.name, b.code) {
        (Some(password), Some(name), None) => {
            // The invitation fixes the email, so a create WorkOS refuses is its password rules.
            let existed = match s.auth.create_user(&inv.email, &password.0, &name.0).await {
                Ok(_) => false,
                Err(AuthError::Conflict) => true,
                Err(AuthError::Invalid) => return Err(weak_password()),
                Err(e) => return Err(e.into()),
            };
            let r = s
                .auth
                .authenticate_with_password(&inv.email, &password.0, Some(&token))
                .await;
            match guard_password(&s, &inv.email, r).await? {
                // "New here?" for an email that has an account: say so, not "do not match".
                Err(AuthError::InvalidCredentials) if existed => return Err(account_exists()),
                r => r,
            }
        }
        (None, None, Some(code)) => {
            s.auth
                .authenticate_with_magic_auth(&inv.email, &code.0, Some(&token))
                .await
        }
        _ => return Err(ApiError::invalid_input()),
    };
    outcome(&s, r, via).await
}

async fn me_route(
    State(s): State<Arc<ApiState>>,
    who: Session,
    headers: HeaderMap,
) -> Result<axum::Json<Value>, ApiError> {
    let token = session::cookie(&headers).ok_or_else(ApiError::signed_out)?;
    let mut tx = s.store.begin(&who.tenant).await?;
    let profile = session::profile(&mut tx, token)
        .await?
        .ok_or_else(ApiError::signed_out)?;
    let me = me(&mut tx, &who.tenant, &who.member, who.role, &profile).await?;
    tx.commit().await?;
    Ok(axum::Json(me))
}

/// Deletes the session a cookie names, in whichever tenant it is.
async fn end_session(s: &ApiState, token: &str) -> Result<(), ApiError> {
    if let Some(tenant) = session::token_tenant(token) {
        let mut tx = s.store.begin(&tenant).await?;
        session::delete(&mut tx, token).await?;
        tx.commit().await?;
    }
    Ok(())
}

/// A response that signs someone in ends the session the request carried, so the previous
/// person's (or this person's other org's) session does not live on unseen in this browser.
async fn replace_session(State(s): State<Arc<ApiState>>, req: Request, next: Next) -> Response {
    let old = session::cookie(req.headers()).map(str::to_owned);
    let r = next.run(req).await;
    let signed_in = r
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|v| {
            v.starts_with(&format!("{}=", session::COOKIE))
                && !v.starts_with(&format!("{}=;", session::COOKIE))
        });
    match old {
        Some(old) if signed_in => match end_session(&s, &old).await {
            Ok(()) => r,
            // Fail closed: the new cookie is not handed out while the old session may live.
            Err(e) => e.into_response(),
        },
        _ => r,
    }
}

/// Ends this browser's session at once; 204 even without one, so a stale tab can sign out.
async fn sign_out(
    State(s): State<Arc<ApiState>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if let Some(token) = session::cookie(&headers) {
        end_session(&s, token).await?;
    }
    let mut r = StatusCode::NO_CONTENT.into_response();
    r.headers_mut()
        .insert(header::SET_COOKIE, session::clear_cookie());
    Ok(r)
}

/// An org as the web app sees it; its id is the tenant id the org has (or will have).
/// `summary` is null where the core reads no counts, never made-up zeros.
fn org_json(id: &str, name: &str, summary: Option<(i64, i64)>) -> Value {
    let summary = summary.map(|(people, agents)| json!({ "people": people, "agents": agents }));
    json!({ "id": id, "name": name, "summary": summary })
}

/// Stores a tenantless step for 10 minutes; returns the id the browser holds.
async fn store_pending(
    s: &ApiState,
    kind: &'static str,
    workos_token: Option<&Secret>,
    email: Option<&str>,
    data: Value,
) -> Result<String, ApiError> {
    let mut tx = s.store.begin_untenanted().await?;
    let id = session::create_pending(
        &mut tx,
        NewPending {
            kind,
            workos_token: workos_token.map(|t| t.0.as_str()),
            email,
            data,
            tenant: None,
        },
        OffsetDateTime::now_utc(),
    )
    .await?;
    tx.commit().await?;
    Ok(id)
}

/// An SSO redirect whose state is a pending step bound to this browser by a cookie.
async fn sso_redirect(
    s: &ApiState,
    connection: &str,
    workos_token: Option<&Secret>,
) -> Result<(String, String, http::HeaderValue), ApiError> {
    let state = store_pending(s, "sso", workos_token, None, json!({})).await?;
    let url = s
        .auth
        .sso_authorization_url(connection, &state, &s.sso_redirect_uri)?;
    let cookie = session::sso_cookie(&state)?;
    Ok((state, url, cookie))
}

/// Stores the step (with WorkOS's token) and tells the browser what comes next.
async fn next(s: &ApiState, step: Step, via: Via) -> Result<Response, ApiError> {
    let mut body = json!({ "status": "next" });
    let (next, kind, token, email, data) = match step {
        Step::Mfa { token, factor } => {
            let challenge = s.auth.challenge_factor(&factor).await?;
            let data = json!({ "challenge": challenge, "factor": factor });
            ("mfa", "mfa", token, None, data)
        }
        Step::MfaSetup { token, user } => (
            "mfa_setup",
            "mfa_setup",
            token,
            None,
            json!({ "user": user }),
        ),
        Step::ChooseOrg { token, orgs } => {
            // No counts: sign-in hasn't finished (MFA may follow), so no tenant data is read yet.
            body["orgs"] = orgs
                .iter()
                .map(|o| org_json(&slug(&o.id), &o.name, None))
                .collect();
            let offered: Vec<Value> = orgs
                .iter()
                .map(|o| json!({ "id": o.id, "name": o.name }))
                .collect();
            (
                "choose_org",
                "choose_org",
                token,
                None,
                json!({ "orgs": offered }),
            )
        }
        Step::VerifyEmail { token, email, user } => (
            "verify_email",
            "verify_email",
            token,
            Some(email),
            json!({ "user": user }),
        ),
        Step::Sso { token, connection } => {
            let (pending, url, cookie) = sso_redirect(s, &connection, token.as_ref()).await?;
            body["next"] = json!("sso_required");
            body["pending"] = json!(pending);
            body["redirect_url"] = json!(url);
            let mut r = axum::Json(body).into_response();
            r.headers_mut().insert(header::SET_COOKIE, cookie);
            return Ok(r);
        }
        Step::Methods { token, methods } => {
            body["methods"] = json!(methods);
            ("method_required", "method_required", token, None, json!({}))
        }
    };
    let mut data = data;
    // Kept with the step, so whatever finishes it knows whether a password started this sign-in.
    via.keep(&mut data);
    let pending = store_pending(s, kind, Some(&token), email.as_deref(), data).await?;
    body["next"] = json!(next);
    body["pending"] = json!(pending);
    Ok(axum::Json(body).into_response())
}

/// WorkOS proved the person: map the org to its tenant, the user to a member, and sign in.
async fn finish(s: &ApiState, mut a: Authenticated, via: Via) -> Result<SignedIn, ApiError> {
    // First, whatever happens next: this sign-in may have just verified the email in WorkOS.
    if let Some((row_user, neutralised)) = sign_up_row(s, Some(&a.user.id), &a.user.email).await? {
        if !neutralised && row_user.as_deref() == Some(a.user.id.as_str()) {
            neutralise(s, &a.user.id).await?;
        }
        // Whoever signed up unconfirmed chose that name; it is not copied into the org.
        a.user.name = None;
        // A password never signs in while our sign-up's password is unconfirmed.
        if via.password() {
            return Err(AuthError::InvalidCredentials.into());
        }
    }
    let org = a.org.ok_or_else(no_access)?;
    let memberships = s.auth.memberships(&a.user.id).await?;
    let current = memberships
        .iter()
        .find(|m| m.active && m.org == org)
        .ok_or_else(no_access)?;
    let role = Role::from_workos(&current.role);
    let mfa = s.auth.has_totp(&a.user.id).await?;
    let tenant = tenant_for(s, &org).await?;
    let profile = profile(&a.user, &current.org_name, &memberships, mfa);
    let mut tx = s.store.begin(&tenant).await?;
    let member = member_for(&mut tx, &a.user, via.method, role).await?;
    follow_name(&mut tx, &member, a.user.name.as_deref()).await?;
    sign_in(tx, &tenant, &member, &a.user.id, role, &profile, via).await
}

/// The person's name follows WorkOS at every sign-in, so the web shows it rather than their email
/// (ORY-176); a name the directory gave stays the directory's, and no name in WorkOS keeps ours.
async fn follow_name(tx: &mut Tx, member: &MemberId, name: Option<&str>) -> Result<(), ApiError> {
    let Some(name) = name.and_then(display_name) else {
        return Ok(());
    };
    let changed = sqlx::query(
        "update members set name = $2 where tenant_id = current_setting('mandate.tenant', true) \
         and id = $1 and (workos_directory_user_id is null or name is null) and name is distinct from $2",
    )
    .bind(member.as_str())
    .bind(&name)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        > 0;
    if changed {
        let event = events::Event::MemberUpdated {
            member: member.clone(),
            actor: events::Actor::System,
        };
        events::publish(tx, event).await?;
    }
    Ok(())
}

/// The org's tenant, created on its first sign-in (orgs without directory sync still work).
async fn tenant_for(s: &ApiState, org: &str) -> Result<TenantId, ApiError> {
    if let Some(t) = s.store.tenant_for_org(org).await? {
        return Ok(t);
    }
    let id = TenantId::parse(&slug(org)).map_err(|_| no_access())?;
    // `None`: the id belongs to another org. Fail closed rather than share a tenant.
    s.store.ensure_tenant(org, &id).await?.ok_or_else(no_access)
}

fn profile(user: &AuthUser, org_name: &str, memberships: &[Membership], mfa: bool) -> Value {
    let orgs: Vec<Value> = memberships
        .iter()
        .filter(|m| m.active)
        .map(|m| json!({ "id": slug(&m.org), "name": m.org_name }))
        .collect();
    json!({
        "name": user.name.clone().unwrap_or_else(|| user.email.clone()),
        "email": user.email,
        "avatar_url": user.avatar_url,
        "org_name": org_name,
        "orgs": orgs,
        "mfa_enabled": mfa,
    })
}

/// The member this WorkOS user is in the transaction's tenant: already linked, else the one
/// directory member with their verified email, else a new member (first sign-in: a sign-up).
async fn member_for(
    tx: &mut Tx,
    user: &AuthUser,
    method: SignInMethod,
    role: Role,
) -> Result<MemberId, ApiError> {
    if let Some(m) = store::member_for_workos_user(tx, &user.id).await? {
        return Ok(m);
    }
    if user.email_verified
        && let Some(m) = store::link_member_by_email(tx, &user.email, &user.id).await?
    {
        return Ok(m);
    }
    if let Some(id) = insert_member(tx, user, role).await? {
        events::publish(
            tx,
            events::Event::MemberCreated {
                member: id.clone(),
                actor: events::Actor::System,
            },
        )
        .await?;
        events::publish(
            tx,
            events::Event::MemberSignedUp {
                member: id.clone(),
                method,
            },
        )
        .await?;
        return Ok(id);
    }
    // A concurrent first sign-in won; anything else holding the id is someone else: refuse.
    store::member_for_workos_user(tx, &user.id)
        .await?
        .ok_or_else(no_access)
}

/// A new member for this WorkOS user, its id taken from the user id; `None` if that is taken.
async fn insert_member(
    tx: &mut Tx,
    user: &AuthUser,
    role: Role,
) -> Result<Option<MemberId>, ApiError> {
    let id = MemberId::parse(&slug(&user.id)).map_err(|_| no_access())?;
    let created: Option<String> = sqlx::query_scalar(
        "insert into members (tenant_id, id, workos_user_id, email, role, name) \
         values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5) on conflict do nothing returning id",
    )
    .bind(id.as_str())
    .bind(&user.id)
    .bind(&user.email)
    .bind(role.as_str())
    .bind(user.name.as_deref().and_then(display_name))
    .fetch_optional(&mut **tx)
    .await?;
    Ok(created.map(|_| id))
}

/// The role follows WorkOS at every sign-in; a session, and the `Me` to show.
async fn sign_in(
    mut tx: Tx,
    tenant: &TenantId,
    member: &MemberId,
    user: &str,
    role: Role,
    profile: &Value,
    via: Via,
) -> Result<SignedIn, ApiError> {
    store::ensure_personal_agent(&mut tx, member).await?;
    session::follow_role(&mut tx, member, role, events::Actor::System).await?;
    let now = OffsetDateTime::now_utc();
    let token = session::create(&mut tx, tenant, member, user, profile, now).await?;
    // The sign-in's first tenant-scoped transaction, so its earlier steps are recorded here.
    if via.chose_org {
        let e = events::Event::OrganizationChosen {
            member: member.clone(),
        };
        events::publish(&mut tx, e).await?;
    }
    if via.enabled_two_step {
        let e = events::Event::SettingChanged {
            by: member.clone(),
            setting: events::Setting::TwoStep,
            space: None,
            kind: None,
            agent: None,
        };
        events::publish(&mut tx, e).await?;
    }
    let e = events::Event::MemberSignedIn {
        member: member.clone(),
        method: via.method,
    };
    events::publish(&mut tx, e).await?;
    let me = me(&mut tx, tenant, member, role, profile).await?;
    tx.commit().await?;
    Ok(SignedIn { token, me })
}

/// `Me` (spec 4.3) from the session's profile and the tenant's own tables.
pub(crate) async fn me(
    tx: &mut Tx,
    tenant: &TenantId,
    member: &MemberId,
    role: Role,
    profile: &Value,
) -> Result<Value, StoreError> {
    let (people, agents): (i64, i64) = sqlx::query_as(
        "select (select count(*) from members where tenant_id = current_setting('mandate.tenant', true)), \
                (select count(*) from agents where tenant_id = current_setting('mandate.tenant', true) and not disabled)",
    )
    .fetch_one(&mut **tx)
    .await?;
    let teams: Vec<(String, Option<String>)> = sqlx::query_as(
        "select tm.team_id, t.name from team_members tm join teams t \
         on t.tenant_id = tm.tenant_id and t.id = tm.team_id \
         where tm.tenant_id = current_setting('mandate.tenant', true) \
         and tm.member_id = $1 order by tm.team_id",
    )
    .bind(member.as_str())
    .fetch_all(&mut **tx)
    .await?;
    let name = |v: &Value| v.as_str().unwrap_or_default().to_owned();
    // Counts only for the tenant this session is in; other orgs are not read from here.
    let orgs: Vec<Value> = profile["orgs"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|o| {
            let id = name(&o["id"]);
            let summary = (id == tenant.as_str()).then_some((people, agents));
            org_json(&id, &name(&o["name"]), summary)
        })
        .collect();
    Ok(json!({
        "person": {
            "id": member,
            "name": profile["name"],
            "email": profile["email"],
            "avatar_url": profile["avatar_url"],
        },
        "org": org_json(tenant.as_str(), &name(&profile["org_name"]), Some((people, agents))),
        "orgs": orgs,
        "mfa_enabled": profile["mfa_enabled"].as_bool().unwrap_or(false),
        "is_admin": role.is_admin(),
        "role": role,
        // A team with no name yet (a directory group before its name syncs) shows its id, as in
        // `GET /v1/org/teams`.
        "teams": teams
            .into_iter()
            .map(|(id, name)| json!({ "name": name.unwrap_or_else(|| id.clone()), "id": id }))
            .collect::<Vec<_>>(),
    }))
}

/// The production `AuthProvider`: WorkOS's User Management API.
pub struct WorkosAuth {
    client: workos::Client,
}

impl WorkosAuth {
    /// `client` must carry the client id (`workos::Client::builder().client_id(..)`).
    pub fn new(client: workos::Client) -> Self {
        WorkosAuth { client }
    }
}

/// A WorkOS failure by kind only: the status and WorkOS's fixed error code, never its message
/// or a transport error's text (which carries the request URL).
fn kind(e: &workos::Error) -> String {
    match e {
        workos::Error::Api(a) => {
            let safe =
                |c: &&str| c.len() <= 64 && c.bytes().all(|b| b.is_ascii_lowercase() || b == b'_');
            let mut out = match a.code.as_deref().filter(safe) {
                Some(c) => format!("status {} {c}", a.status),
                None => format!("status {}", a.status),
            };
            // WorkOS names the reason in `errors[].code`; only codes are kept, never messages (they can hold emails).
            let body: Value = serde_json::from_slice(&a.raw_body).unwrap_or(Value::Null);
            let reasons: Vec<&str> = body
                .get("errors")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|e| e.get("code")?.as_str())
                .filter(safe)
                .take(5)
                .collect();
            if !reasons.is_empty() {
                out.push_str(&format!(" ({})", reasons.join(", ")));
            }
            out
        }
        workos::Error::Network(t) => format!("network ({:?})", t.kind),
        workos::Error::Decode(_) => "decode".into(),
        _ => "other".into(),
    }
}

/// The further step a WorkOS error body asks for; only the fields we need are read.
fn step(code: &str, b: &Value) -> Option<Step> {
    let text = |v: &Value| v.as_str().map(str::to_owned);
    let pending = b
        .get("pending_authentication_token")
        .and_then(Value::as_str);
    if code == "sso_required" {
        return Some(Step::Sso {
            token: pending.map(|t| Secret(t.to_owned())),
            connection: text(b.get("connection_ids")?.as_array()?.first()?)?,
        });
    }
    let token = Secret(pending?.to_owned());
    Some(match code {
        "mfa_challenge" => {
            let factors = b.get("authentication_factors")?.as_array()?;
            let totp = factors.iter().find(|f| f["type"] == "totp")?;
            Step::Mfa {
                token,
                factor: text(&totp["id"])?,
            }
        }
        "mfa_enrollment" => Step::MfaSetup {
            token,
            user: text(&b["user"]["id"])?,
        },
        "organization_selection_required" => Step::ChooseOrg {
            token,
            orgs: b
                .get("organizations")?
                .as_array()?
                .iter()
                .filter_map(|o| {
                    Some(OrgRef {
                        id: text(&o["id"])?,
                        name: text(&o["name"])?,
                    })
                })
                .collect(),
        },
        "email_verification_required" => Step::VerifyEmail {
            token,
            email: text(&b["email"])?,
            user: text(&b["user"]["id"]),
        },
        "organization_authentication_methods_required" => Step::Methods {
            token,
            methods: b
                .get("auth_methods")?
                .as_object()?
                .iter()
                .filter(|(_, on)| on.as_bool() == Some(true))
                .map(|(m, _)| m.clone())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect(),
        },
        _ => return None,
    })
}

fn classify(e: workos::Error) -> AuthError {
    let workos::Error::Api(a) = &e else {
        return AuthError::Upstream(kind(&e));
    };
    let code = a.code.as_deref().unwrap_or_default();
    let body: Value = serde_json::from_slice(&a.raw_body).unwrap_or(Value::Null);
    if let Some(step) = step(code, &body) {
        return AuthError::Step(step);
    }
    // A failed create names its real reason in `errors[].code`; classify by that reason.
    let reason = (code == "user_creation_error")
        .then(|| body.pointer("/errors/0/code").and_then(Value::as_str))
        .flatten();
    match reason.unwrap_or(code) {
        "invalid_credentials" | "invalid_grant" => AuthError::InvalidCredentials,
        "invalid_one_time_code"
        | "one_time_code_previously_used"
        | "one_time_code_too_many_attempts"
        | "email_verification_code_incorrect"
        | "email_verification_code_previously_used"
        | "too_many_failed_verification_attempts" => AuthError::CodeInvalid,
        "one_time_code_expired" | "email_verification_code_expired" => AuthError::CodeExpired,
        "invalid_pending_authentication_token" => AuthError::PendingExpired,
        "authentication_method_not_allowed" => AuthError::MethodOff,
        "user_already_exists"
        | "email_not_available"
        | "email_already_in_use"
        | "user_already_organization_member" => AuthError::Conflict,
        "password_strength_error"
        | "password_not_allowed"
        | "invalid_email"
        | "invalid_request_parameters" => AuthError::Invalid,
        "entity_not_found"
        | "organization_not_found"
        | "invalid_invite"
        | "invite_expired"
        | "invite_revoked"
        | "invite_accepted"
        | "invite_not_pending" => AuthError::NotFound,
        _ if a.status == 404 => AuthError::NotFound,
        _ if a.status == 429 => AuthError::RateLimited(a.retry_after.map(|d| d.as_secs())),
        // 401 is WorkOS refusing our API key: our outage, not the caller's mistake.
        _ if (400..500).contains(&a.status) && a.status != 401 => AuthError::Rejected(kind(&e)),
        _ => AuthError::Upstream(kind(&e)),
    }
}

/// The codes WorkOS gives for an invitee already in the org or already invited.
const INVITE_CONFLICTS: &[&str] = &[
    "email_already_invited",
    "email_already_invited_to_organization",
    "user_already_organization_member",
];

/// `classify`, except that an invitee already in the org or already invited is `Conflict`
/// whether WorkOS names it in `code` or in `errors[].code`.
fn invite_error(e: workos::Error) -> AuthError {
    if let workos::Error::Api(a) = &e {
        let body: Value = serde_json::from_slice(&a.raw_body).unwrap_or(Value::Null);
        let nested = body
            .get("errors")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|e| e.get("code")?.as_str());
        if a.code
            .as_deref()
            .into_iter()
            .chain(nested)
            .any(|c| INVITE_CONFLICTS.contains(&c))
        {
            return AuthError::Conflict;
        }
    }
    classify(e)
}

/// The invite without its token and accept URL; a malformed id or timestamp is WorkOS's fault.
fn org_invite(i: workos::UserInvite) -> Result<OrgInvite, AuthError> {
    let at = |t: &str| {
        OffsetDateTime::parse(t, &time::format_description::well_known::Rfc3339)
            .map_err(|_| AuthError::Upstream("invitation timestamp".into()))
    };
    Ok(OrgInvite {
        id: InvitationId::parse(&i.id).map_err(|_| AuthError::Upstream("invitation id".into()))?,
        state: match i.state {
            workos::UserInviteState::Pending => InviteState::Pending,
            workos::UserInviteState::Accepted => InviteState::Accepted,
            workos::UserInviteState::Expired => InviteState::Expired,
            workos::UserInviteState::Revoked => InviteState::Revoked,
            _ => InviteState::Other,
        },
        role: Role::from_workos(i.role_slug.as_deref().unwrap_or_default()),
        expires_at: at(&i.expires_at)?,
        created_at: at(&i.created_at)?,
        email: i.email,
        org: i.organization_id,
        inviter: i.inviter_user_id,
    })
}

fn auth_user(u: workos::User) -> AuthUser {
    let joined = [u.first_name.as_deref(), u.last_name.as_deref()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" ");
    // A cleared name is empty, not missing.
    let name = u
        .name
        .filter(|n| !n.trim().is_empty())
        .or((!joined.trim().is_empty()).then_some(joined));
    AuthUser {
        id: u.id,
        email: u.email,
        email_verified: u.email_verified,
        name,
        avatar_url: u.profile_picture_url,
    }
}

fn authenticated(r: workos::AuthenticateResponse) -> Authenticated {
    Authenticated {
        user: auth_user(r.user),
        org: r.organization_id,
    }
}

#[async_trait]
impl AuthProvider for WorkosAuth {
    #[tracing::instrument(name = "workos.authenticate_with_password", skip_all)]
    async fn authenticate_with_password(
        &self,
        email: &str,
        password: &str,
        invitation: Option<&str>,
    ) -> Result<Authenticated, AuthError> {
        let mut p = workos::user_management::AuthenticateWithPasswordParams::new(email, password);
        p.invitation_token = invitation.map(Into::into);
        let r = self
            .client
            .user_management()
            .authenticate_with_password(p)
            .await;
        r.map(authenticated).map_err(classify)
    }

    #[tracing::instrument(name = "workos.create_magic_auth", skip_all)]
    async fn create_magic_auth(&self, email: &str) -> Result<(), AuthError> {
        let p =
            workos::user_management::CreateMagicAuthParams::new(workos::CreateMagicCodeAndReturn {
                email: email.to_owned(),
                invitation_token: None,
                ip_address: None,
                user_agent: None,
                radar_auth_attempt_id: None,
                signals_id: None,
                locale: None,
            });
        let r = self.client.user_management().create_magic_auth(p).await;
        r.map(|_| ()).map_err(classify)
    }

    #[tracing::instrument(name = "workos.authenticate_with_magic_auth", skip_all)]
    async fn authenticate_with_magic_auth(
        &self,
        email: &str,
        code: &str,
        invitation: Option<&str>,
    ) -> Result<Authenticated, AuthError> {
        let mut p = workos::user_management::AuthenticateWithMagicAuthParams::new(code, email);
        p.invitation_token = invitation.map(Into::into);
        let r = self
            .client
            .user_management()
            .authenticate_with_magic_auth(p)
            .await;
        r.map(authenticated).map_err(classify)
    }

    #[tracing::instrument(name = "workos.authenticate_with_email_verification", skip_all)]
    async fn authenticate_with_email_verification(
        &self,
        token: &str,
        code: &str,
    ) -> Result<Authenticated, AuthError> {
        let p = workos::user_management::AuthenticateWithEmailVerificationParams::new(code, token);
        let r = self
            .client
            .user_management()
            .authenticate_with_email_verification(p)
            .await;
        r.map(authenticated).map_err(classify)
    }

    #[tracing::instrument(name = "workos.authenticate_with_totp", skip_all)]
    async fn authenticate_with_totp(
        &self,
        token: &str,
        challenge: &str,
        code: &str,
    ) -> Result<Authenticated, AuthError> {
        let p = workos::user_management::AuthenticateWithTotpParams::new(code, token, challenge);
        let r = self
            .client
            .user_management()
            .authenticate_with_totp(p)
            .await;
        r.map(authenticated).map_err(classify)
    }

    #[tracing::instrument(name = "workos.authenticate_with_organization_selection", skip_all)]
    async fn authenticate_with_organization_selection(
        &self,
        token: &str,
        org: &str,
    ) -> Result<Authenticated, AuthError> {
        let p =
            workos::user_management::AuthenticateWithOrganizationSelectionParams::new(token, org);
        let r = self
            .client
            .user_management()
            .authenticate_with_organization_selection(p)
            .await;
        r.map(authenticated).map_err(classify)
    }

    #[tracing::instrument(name = "workos.authenticate_with_code", skip_all)]
    async fn authenticate_with_code(&self, code: &str) -> Result<Authenticated, AuthError> {
        let p = workos::user_management::AuthenticateWithCodeParams::new(code);
        let r = self
            .client
            .user_management()
            .authenticate_with_code(p)
            .await;
        r.map(authenticated).map_err(classify)
    }

    #[tracing::instrument(name = "workos.sso_connection", skip_all)]
    async fn sso_connection(&self, domain: &str) -> Result<Option<String>, AuthError> {
        let p = workos::sso::ListConnectionsParams {
            domain: Some(domain.to_owned()),
            ..Default::default()
        };
        let r = self
            .client
            .sso()
            .list_connections(p)
            .await
            .map_err(classify)?;
        Ok(r.data
            .into_iter()
            .find(|c| matches!(c.state, workos::ConnectionState::Active))
            .map(|c| c.id))
    }

    fn sso_authorization_url(
        &self,
        connection: &str,
        state: &str,
        redirect_uri: &str,
    ) -> Result<String, AuthError> {
        let mut p = workos::user_management::GetAuthorizationUrlParams::new(redirect_uri);
        p.connection_id = Some(connection.to_owned());
        p.state = Some(state.to_owned());
        self.client
            .user_management()
            .get_authorization_url(p)
            .map_err(classify)
    }

    #[tracing::instrument(name = "workos.create_password_reset", skip_all)]
    async fn create_password_reset(&self, email: &str) -> Result<(), AuthError> {
        let p =
            workos::user_management::ResetPasswordParams::new(workos::CreatePasswordResetToken {
                email: email.to_owned(),
                locale: None,
            });
        let r = self.client.user_management().reset_password(p).await;
        r.map(|_| ()).map_err(classify)
    }

    #[tracing::instrument(name = "workos.confirm_password_reset", skip_all)]
    async fn confirm_password_reset(
        &self,
        token: &str,
        password: &str,
    ) -> Result<AuthUser, AuthError> {
        let p =
            workos::user_management::ConfirmPasswordResetParams::new(workos::CreatePasswordReset {
                token: token.into(),
                new_password: password.into(),
            });
        let r = self
            .client
            .user_management()
            .confirm_password_reset(p)
            .await;
        r.map(|r| auth_user(r.user)).map_err(classify)
    }

    #[tracing::instrument(name = "workos.set_password", skip_all)]
    async fn set_password(&self, user: &str, password: &str) -> Result<(), AuthError> {
        let mut body = workos::user_management::UpdateUserParamsBody::new();
        body.password = Some(workos::user_management::Password::Plaintext {
            password: password.to_owned(),
        });
        let p = workos::user_management::UpdateUserParams::new(body);
        let r = self.client.user_management().update_user(user, p).await;
        r.map(|_| ()).map_err(classify)
    }

    #[tracing::instrument(name = "workos.clear_name", skip_all)]
    async fn clear_name(&self, user: &str) -> Result<(), AuthError> {
        let mut body = workos::user_management::UpdateUserParamsBody::new();
        body.name = Some(String::new());
        body.first_name = Some(String::new());
        body.last_name = Some(String::new());
        let p = workos::user_management::UpdateUserParams::new(body);
        let r = self.client.user_management().update_user(user, p).await;
        r.map(|_| ()).map_err(classify)
    }

    #[tracing::instrument(name = "workos.invitation", skip_all)]
    async fn invitation(&self, token: &str) -> Result<Invitation, AuthError> {
        let i = self
            .client
            .user_management()
            .find_invitation_by_token(token)
            .await
            .map_err(classify)?;
        Ok(Invitation {
            email: i.email,
            org: i.organization_id,
            inviter: i.inviter_user_id,
            pending: matches!(i.state, workos::UserInviteState::Pending),
        })
    }

    #[tracing::instrument(name = "workos.user", skip_all)]
    async fn user(&self, id: &str) -> Result<AuthUser, AuthError> {
        let r = self.client.user_management().get_user(id).await;
        r.map(auth_user).map_err(classify)
    }

    #[tracing::instrument(name = "workos.create_user", skip_all)]
    async fn create_user(
        &self,
        email: &str,
        password: &str,
        name: &str,
    ) -> Result<AuthUser, AuthError> {
        let (first, last) = match name.trim().split_once(char::is_whitespace) {
            Some((f, l)) => (f.to_owned(), Some(l.trim().to_owned())),
            None => (name.trim().to_owned(), None),
        };
        let mut body = workos::user_management::CreateUserParamsBody::new(email);
        body.first_name = Some(first);
        body.last_name = last;
        // Only ever called once our own emailed code proved the address.
        body.email_verified = Some(true);
        body.password = Some(workos::user_management::Password::Plaintext {
            password: password.to_owned(),
        });
        let p = workos::user_management::CreateUserParams::new(body);
        let u = self
            .client
            .user_management()
            .create_user(p)
            .await
            .map_err(classify)?;
        Ok(AuthUser {
            id: u.id,
            email: u.email,
            email_verified: u.email_verified,
            name: Some(name.trim().to_owned()),
            avatar_url: u.profile_picture_url,
        })
    }

    #[tracing::instrument(name = "workos.send_verification_email", skip_all)]
    async fn send_verification_email(&self, user: &str) -> Result<(), AuthError> {
        let p = workos::user_management::SendVerificationEmailParams::new(
            workos::SendVerificationEmail { locale: None },
        );
        let r = self
            .client
            .user_management()
            .send_verification_email(user, p)
            .await;
        r.map(|_| ()).map_err(classify)
    }

    #[tracing::instrument(name = "workos.organization", skip_all)]
    async fn organization(&self, id: &str) -> Result<OrgRef, AuthError> {
        let o = self
            .client
            .organizations()
            .get_organization(id)
            .await
            .map_err(classify)?;
        Ok(OrgRef {
            id: o.id,
            name: o.name,
        })
    }

    // `OrganizationInput` has no constructor, so its deprecated `domains` must be named.
    #[allow(deprecated)]
    #[tracing::instrument(name = "workos.create_organization", skip_all)]
    async fn create_organization(&self, name: &str) -> Result<OrgRef, AuthError> {
        let p = workos::organizations::CreateOrganizationParams::new(workos::OrganizationInput {
            name: name.to_owned(),
            allow_profiles_outside_organization: None,
            domains: None,
            domain_data: None,
            metadata: None,
            external_id: None,
        });
        let o = self
            .client
            .organizations()
            .create_organization(p)
            .await
            .map_err(classify)?;
        Ok(OrgRef {
            id: o.id,
            name: o.name,
        })
    }

    #[tracing::instrument(name = "workos.create_membership", skip_all)]
    async fn create_membership(&self, user: &str, org: &str, role: &str) -> Result<(), AuthError> {
        let mut body =
            workos::organization_membership::CreateOrganizationMembershipParamsBody::new(user, org);
        body.role = Some(workos::organization_membership::Role::Single {
            role_slug: role.to_owned(),
        });
        let p = workos::organization_membership::CreateOrganizationMembershipParams::new(body);
        let r = self
            .client
            .organization_membership()
            .create_organization_membership(p)
            .await;
        r.map(|_| ()).map_err(classify)
    }

    #[tracing::instrument(name = "workos.membership", skip_all)]
    async fn membership(&self, user: &str, org: &str) -> Result<Option<Membership>, AuthError> {
        let p = workos::organization_membership::ListOrganizationMembershipsParams {
            user_id: Some(user.to_owned()),
            organization_id: Some(org.to_owned()),
            ..Default::default()
        };
        let r = self
            .client
            .organization_membership()
            .list_organization_memberships(p)
            .await
            .map_err(classify)?;
        let mut ms: Vec<Membership> = r
            .data
            .into_iter()
            .map(|m| Membership {
                org_name: m.organization_name.unwrap_or_default(),
                org: m.organization_id,
                role: m.role.slug,
                active: matches!(m.status, workos::UserOrganizationMembershipStatus::Active),
            })
            .collect();
        // One per user and org in practice; an active one wins if there were ever more.
        ms.sort_by_key(|m| !m.active);
        Ok(ms.into_iter().find(|m| m.org == org))
    }

    #[tracing::instrument(name = "workos.set_role", skip_all)]
    async fn set_role(&self, user: &str, org: &str, role: Role) -> Result<(), AuthError> {
        use workos::organization_membership as om;
        let p = om::ListOrganizationMembershipsParams {
            user_id: Some(user.to_owned()),
            organization_id: Some(org.to_owned()),
            ..Default::default()
        };
        let api = self.client.organization_membership();
        let list = api
            .list_organization_memberships(p)
            .await
            .map_err(classify)?;
        let id = list
            .data
            .into_iter()
            .find(|m| m.organization_id == org)
            .map(|m| m.id)
            .ok_or(AuthError::NotFound)?;
        let mut body = om::UpdateOrganizationMembershipParamsBody::new();
        body.role = Some(om::Role::Single {
            role_slug: role.as_str().to_owned(),
        });
        api.update_organization_membership(&id, om::UpdateOrganizationMembershipParams::new(body))
            .await
            .map(|_| ())
            .map_err(classify)
    }

    #[tracing::instrument(name = "workos.remove_membership", skip_all)]
    async fn remove_membership(&self, user: &str, org: &str) -> Result<(), AuthError> {
        use workos::organization_membership as om;
        let p = om::ListOrganizationMembershipsParams {
            user_id: Some(user.to_owned()),
            organization_id: Some(org.to_owned()),
            ..Default::default()
        };
        let api = self.client.organization_membership();
        let list = api
            .list_organization_memberships(p)
            .await
            .map_err(classify)?;
        let id = list
            .data
            .into_iter()
            .find(|m| m.organization_id == org)
            .map(|m| m.id)
            .ok_or(AuthError::NotFound)?;
        api.delete_organization_membership(&id)
            .await
            .map_err(classify)
    }

    #[tracing::instrument(name = "workos.active_owners", skip_all)]
    async fn active_owners(&self, org: &str) -> Result<Vec<String>, AuthError> {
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
        let all: Vec<_> = self
            .client
            .organization_membership()
            .list_organization_memberships_auto_paging(p)
            .try_collect()
            .await
            .map_err(classify)?;
        // Filtered again here: the answer decides whether an org keeps an owner.
        Ok(all
            .into_iter()
            .filter(|m| {
                m.organization_id == org
                    && matches!(m.status, workos::UserOrganizationMembershipStatus::Active)
                    && Role::from_workos(&m.role.slug) == Role::Owner
            })
            .map(|m| m.user_id)
            .collect())
    }

    #[tracing::instrument(name = "workos.memberships", skip_all)]
    async fn memberships(&self, user: &str) -> Result<Vec<Membership>, AuthError> {
        let p = workos::organization_membership::ListOrganizationMembershipsParams {
            user_id: Some(user.to_owned()),
            limit: Some(100),
            ..Default::default()
        };
        let r = self
            .client
            .organization_membership()
            .list_organization_memberships(p)
            .await
            .map_err(classify)?;
        Ok(r.data
            .into_iter()
            .map(|m| Membership {
                org_name: m.organization_name.unwrap_or_default(),
                org: m.organization_id,
                role: m.role.slug,
                active: matches!(m.status, workos::UserOrganizationMembershipStatus::Active),
            })
            .collect())
    }

    #[tracing::instrument(name = "workos.send_invitation", skip_all)]
    async fn send_invitation(
        &self,
        email: &str,
        org: &str,
        role: Role,
        inviter: &str,
    ) -> Result<OrgInvite, AuthError> {
        let body = workos::CreateUserInviteOptions {
            email: email.to_owned(),
            organization_id: Some(org.to_owned()),
            role_slug: Some(role.as_str().to_owned()),
            expires_in_days: Some(7),
            inviter_user_id: Some(inviter.to_owned()),
            locale: None,
        };
        let p = workos::user_management::SendInvitationParams::new(body);
        let i = self
            .client
            .user_management()
            .send_invitation(p)
            .await
            .map_err(invite_error)?;
        org_invite(i)
    }

    #[tracing::instrument(name = "workos.pending_invitations", skip_all)]
    async fn pending_invitations(&self, org: &str) -> Result<Vec<OrgInvite>, AuthError> {
        use futures::TryStreamExt;
        let p = workos::user_management::ListInvitationsParams {
            organization_id: Some(org.to_owned()),
            limit: Some(100),
            ..Default::default()
        };
        let all: Vec<_> = self
            .client
            .user_management()
            .list_invitations_auto_paging(p)
            .try_collect()
            .await
            .map_err(classify)?;
        // Filtered again here: the list shows invitees' emails, so only this org's.
        all.into_iter()
            .filter(|i| {
                i.organization_id.as_deref() == Some(org)
                    && matches!(i.state, workos::UserInviteState::Pending)
            })
            .map(org_invite)
            .collect()
    }

    #[tracing::instrument(name = "workos.org_invitation", skip_all)]
    async fn org_invitation(&self, id: &InvitationId, org: &str) -> Result<OrgInvite, AuthError> {
        let r = self
            .client
            .user_management()
            .get_invitation(id.as_str())
            .await;
        let i = org_invite(r.map_err(classify)?)?;
        // Another org's invitation is as good as missing.
        if i.org.as_deref() != Some(org) {
            return Err(AuthError::NotFound);
        }
        Ok(i)
    }

    #[tracing::instrument(name = "workos.resend_invitation", skip_all)]
    async fn resend_invitation(&self, id: &InvitationId) -> Result<OrgInvite, AuthError> {
        let p =
            workos::user_management::ResendInvitationParams::new(workos::ResendUserInviteOptions {
                locale: None,
            });
        let r = self
            .client
            .user_management()
            .resend_invitation(id.as_str(), p)
            .await;
        org_invite(r.map_err(classify)?)
    }

    #[tracing::instrument(name = "workos.revoke_invitation", skip_all)]
    async fn revoke_invitation(&self, id: &InvitationId) -> Result<(), AuthError> {
        let r = self
            .client
            .user_management()
            .revoke_invitation(id.as_str())
            .await;
        r.map(|_| ()).map_err(classify)
    }

    #[tracing::instrument(name = "workos.enroll_auth_factor", skip_all)]
    async fn enroll_auth_factor(&self, user: &str) -> Result<TotpEnrollment, AuthError> {
        let p = workos::multi_factor_auth::CreateUserAuthFactorParams::new(
            workos::EnrollUserAuthenticationFactor {
                type_: "totp".into(),
                totp_issuer: Some("Mandate".into()),
                totp_user: None,
                totp_secret: None,
            },
        );
        let r = self
            .client
            .multi_factor_auth()
            .create_user_auth_factor(user, p)
            .await
            .map_err(classify)?;
        let totp = r
            .authentication_factor
            .totp
            .ok_or_else(|| AuthError::Upstream("enroll: no totp".into()))?;
        Ok(TotpEnrollment {
            factor: r.authentication_factor.id,
            challenge: r.authentication_challenge.id,
            secret: Secret(totp.secret.into_inner()),
            uri: Secret(totp.uri.into_inner()),
        })
    }

    #[tracing::instrument(name = "workos.challenge_factor", skip_all)]
    async fn challenge_factor(&self, factor: &str) -> Result<String, AuthError> {
        let p = workos::multi_factor_auth::ChallengeFactorParams::new(
            workos::ChallengeAuthenticationFactor { sms_template: None },
        );
        let r = self
            .client
            .multi_factor_auth()
            .challenge_factor(factor, p)
            .await;
        r.map(|c| c.id).map_err(classify)
    }

    #[tracing::instrument(name = "workos.verify_challenge", skip_all)]
    async fn verify_challenge(&self, challenge: &str, code: &str) -> Result<bool, AuthError> {
        let p = workos::multi_factor_auth::VerifyChallengeParams::new(
            workos::AuthenticationChallengesVerifyRequest { code: code.into() },
        );
        let r = self
            .client
            .multi_factor_auth()
            .verify_challenge(challenge, p)
            .await;
        r.map(|r| r.valid).map_err(classify)
    }

    #[tracing::instrument(name = "workos.has_totp", skip_all)]
    async fn has_totp(&self, user: &str) -> Result<bool, AuthError> {
        let p = workos::multi_factor_auth::ListUserAuthFactorsParams::default();
        let r = self
            .client
            .multi_factor_auth()
            .list_user_auth_factors(user, p)
            .await
            .map_err(classify)?;
        Ok(r.data
            .iter()
            .any(|f| matches!(f.type_, workos::AuthenticationFactorType::Totp)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn api_error(status: u16, body: Value) -> workos::Error {
        let code = body
            .get("code")
            .or_else(|| body.get("error"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        workos::Error::Api(Box::new(workos::ApiError {
            status,
            code,
            message: "ann@x.com: secret detail".into(),
            request_id: None,
            retry_after: None,
            raw_body: serde_json::to_vec(&body).unwrap().into(),
            headers: Default::default(),
        }))
    }

    #[test]
    fn workos_steps_are_parsed_from_error_bodies() {
        let user = json!({ "id": "user_1", "email": "ann@x.com" });
        let mfa = api_error(
            403,
            json!({ "code": "mfa_challenge", "pending_authentication_token": "pat",
                    "authentication_factors": [{ "id": "f_sms", "type": "sms" }, { "id": "f_totp", "type": "totp" }],
                    "user": user }),
        );
        assert!(matches!(classify(mfa),
            AuthError::Step(Step::Mfa { token, factor }) if token.0 == "pat" && factor == "f_totp"));
        let setup = api_error(
            403,
            json!({ "code": "mfa_enrollment", "pending_authentication_token": "pat", "user": user }),
        );
        assert!(
            matches!(classify(setup), AuthError::Step(Step::MfaSetup { user, .. }) if user == "user_1")
        );
        let orgs = api_error(
            403,
            json!({ "code": "organization_selection_required", "pending_authentication_token": "pat",
                    "organizations": [{ "id": "org_a", "name": "A" }, { "id": "org_b", "name": "B" }] }),
        );
        let AuthError::Step(Step::ChooseOrg { orgs, .. }) = classify(orgs) else {
            panic!("not choose_org")
        };
        assert_eq!(
            orgs.iter().map(|o| o.id.as_str()).collect::<Vec<_>>(),
            ["org_a", "org_b"]
        );
        let verify = api_error(
            403,
            json!({ "code": "email_verification_required", "pending_authentication_token": "pat", "email": "ann@x.com" }),
        );
        assert!(matches!(
            classify(verify),
            AuthError::Step(Step::VerifyEmail { user: None, .. })
        ));
        let sso = api_error(
            400,
            json!({ "error": "sso_required", "pending_authentication_token": "pat", "connection_ids": ["conn_1"] }),
        );
        assert!(
            matches!(classify(sso), AuthError::Step(Step::Sso { connection, .. }) if connection == "conn_1")
        );
        // WorkOS's real sso_required body carries no pending token; it is still the SSO step.
        let sso_bare = api_error(
            400,
            json!({ "error": "sso_required", "error_description": "use SSO", "connection_ids": ["conn_2"] }),
        );
        assert!(
            matches!(classify(sso_bare), AuthError::Step(Step::Sso { token: None, connection }) if connection == "conn_2")
        );
        let methods = api_error(
            400,
            json!({ "error": "organization_authentication_methods_required", "pending_authentication_token": "pat",
                    "auth_methods": { "password": false, "magic_auth": true, "google_oauth": true } }),
        );
        let AuthError::Step(Step::Methods { methods, .. }) = classify(methods) else {
            panic!("not methods")
        };
        assert_eq!(methods, ["google_oauth", "magic_auth"]);
        // A step without its token, or a TOTP challenge without a TOTP factor, is not a step.
        let tokenless = api_error(403, json!({ "code": "mfa_enrollment", "user": user }));
        assert!(matches!(classify(tokenless), AuthError::Rejected(_)));
        let sms_only = api_error(
            403,
            json!({ "code": "mfa_challenge", "pending_authentication_token": "pat",
                    "authentication_factors": [{ "id": "f_sms", "type": "sms" }] }),
        );
        assert!(matches!(classify(sms_only), AuthError::Rejected(_)));
    }

    #[test]
    fn workos_errors_map_by_code_and_never_carry_text() {
        let cases = [
            ("invalid_credentials", "invalid credentials"),
            ("invalid_one_time_code", "invalid code"),
            ("email_verification_code_expired", "expired code"),
            (
                "invalid_pending_authentication_token",
                "pending step expired",
            ),
            ("user_already_exists", "already exists"),
            ("password_strength_error", "rejected input"),
            ("invite_revoked", "not found"),
        ];
        for (code, want) in cases {
            let e = classify(api_error(
                400,
                json!({ "code": code, "message": "ann@x.com" }),
            ));
            assert_eq!(e.to_string(), want, "{code}");
        }
        let e = classify(api_error(
            500,
            json!({ "code": "Weird Code ann@x.com", "message": "ann@x.com" }),
        ));
        assert_eq!(e.to_string(), "workos request failed: status 500");
        // Our own API key refused is our fault, not the caller's: still unavailable.
        let e = classify(api_error(401, json!({ "code": "unauthorized" })));
        assert_eq!(
            e.to_string(),
            "workos request failed: status 401 unauthorized"
        );
        // WorkOS wraps the real reason of a failed create in `errors[].code`.
        for (reason, want) in [
            ("email_not_available", "already exists"),
            ("email_already_in_use", "already exists"),
            ("user_already_exists", "already exists"),
            ("password_strength_error", "rejected input"),
            ("password_not_allowed", "rejected input"),
            ("invalid_email", "rejected input"),
        ] {
            let e = classify(api_error(
                400,
                json!({ "code": "user_creation_error", "message": "ann@x.com",
                        "errors": [{ "code": reason, "message": "ann@x.com" }] }),
            ));
            assert_eq!(e.to_string(), want, "{reason}");
        }
        let e = classify(api_error(
            400,
            json!({ "code": "user_creation_error", "message": "ann@x.com",
                    "errors": [{ "code": "something_new", "message": "ann@x.com" }, { "code": "Bad ann@x.com" }] }),
        ));
        assert_eq!(
            e.to_string(),
            "workos rejected the request: status 400 user_creation_error (something_new)"
        );
        let leak = "error sending request for url (https://api.workos.com/x?email=ann%40x.com)";
        let net = workos::Error::Network(workos::transport::TransportError::new(
            workos::transport::TransportErrorKind::Connect,
            leak,
        ));
        assert_eq!(
            classify(net).to_string(),
            "workos request failed: network (Connect)"
        );
    }

    #[test]
    fn code_start_says_when_workos_is_down_but_not_who_has_an_account() {
        let r =
            ApiError::from(unsent(Err(AuthError::Upstream("status 503".into()))).expect("shown"))
                .into_response();
        assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE);
        // Codes off (ORY-280) can be one organization's SSO policy, so it reads like a sent code.
        let off = classify(api_error(
            400,
            json!({ "code": "authentication_method_not_allowed", "message": "ann@x.com" }),
        ));
        assert!(matches!(off, AuthError::MethodOff), "{off:?}");
        // Per-account answers read like a sent code.
        for quiet in [
            Err(off),
            Ok(()),
            Err(AuthError::NotFound),
            Err(AuthError::Invalid),
            Err(AuthError::RateLimited(Some(30))),
            Err(AuthError::Rejected("status 422 x".into())),
        ] {
            assert!(unsent(quiet).is_none());
        }
    }

    #[test]
    fn workos_rate_limits_and_rejections_are_not_outages() {
        let mut limited = api_error(
            429,
            json!({ "code": "rate_limit_exceeded", "message": "ann@x.com" }),
        );
        if let workos::Error::Api(a) = &mut limited {
            a.retry_after = Some(std::time::Duration::from_secs(30));
        }
        let e = classify(limited);
        assert!(matches!(e, AuthError::RateLimited(Some(30))), "{e:?}");
        let r = ApiError::from(e).into_response();
        assert_eq!(r.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(r.headers()[header::RETRY_AFTER], "30");
        // Without WorkOS's hint, the core's own one-minute wait.
        let e = classify(api_error(429, json!({ "code": "rate_limit_exceeded" })));
        let r = ApiError::from(e).into_response();
        assert_eq!(r.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(r.headers()[header::RETRY_AFTER], "60");

        let e = classify(api_error(
            422,
            json!({ "code": "something_new", "message": "ann@x.com" }),
        ));
        assert!(matches!(e, AuthError::Rejected(_)), "{e:?}");
        let r = ApiError::from(e).into_response();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);

        for status in [500, 502, 503] {
            let e = classify(api_error(status, json!({ "code": "server_error" })));
            assert!(matches!(e, AuthError::Upstream(_)), "{status}");
            let r = ApiError::from(e).into_response();
            assert_eq!(r.status(), StatusCode::SERVICE_UNAVAILABLE);
        }
    }

    #[test]
    fn typed_input_is_validated() {
        let email = |s: &str| serde_json::from_value::<Email>(json!(s)).ok().map(|e| e.0);
        assert_eq!(email(" ann@x.com ").as_deref(), Some("ann@x.com"));
        assert_eq!(email("ann@x.com\n").as_deref(), Some("ann@x.com"));
        for bad in [
            "",
            "ann",
            "@x.com",
            "ann@",
            "ann@x",
            "a b@x.com",
            "ann@x@y.com",
        ] {
            assert!(email(bad).is_none(), "{bad:?}");
        }
        assert!(email("ann@x.com\u{0}").is_none());
        let code = |s: &str| serde_json::from_value::<Code>(json!(s)).is_ok();
        assert!(code("123456") && !code("12 34") && !code("") && !code(&"1".repeat(65)));
        let password = |s: &str| serde_json::from_value::<Password>(json!(s)).is_ok();
        assert!(password("p@ss wörd") && !password("") && !password("a\u{0}b"));
        assert_eq!(format!("{:?}", Password("hunter22".into())), "Password(..)");
        assert_eq!(format!("{:?}", Secret("pat".into())), "Secret(..)");
    }

    #[test]
    fn an_invitee_already_in_or_invited_is_a_conflict() {
        for body in [
            json!({ "code": "email_already_invited_to_organization" }),
            json!({ "code": "email_already_invited" }),
            json!({ "code": "user_already_organization_member" }),
            json!({ "code": "invalid_request_parameters",
                    "errors": [{ "code": "user_already_organization_member" }] }),
        ] {
            for status in [400, 409, 422] {
                assert!(
                    matches!(
                        invite_error(api_error(status, body.clone())),
                        AuthError::Conflict
                    ),
                    "{status} {body}"
                );
            }
        }
        // Anything else is classified as every other WorkOS answer.
        assert!(matches!(
            invite_error(api_error(422, json!({ "code": "invalid_email" }))),
            AuthError::Invalid
        ));
        assert!(matches!(
            invite_error(api_error(503, json!({}))),
            AuthError::Upstream(_)
        ));
    }

    fn user_invite(state: &str, role: Option<&str>) -> workos::UserInvite {
        serde_json::from_value(json!({
            "object": "invitation",
            "id": "invitation_01HXYZ",
            "email": "ann@x.com",
            "state": state,
            "expires_at": "2026-12-06T10:00:00.000Z",
            "organization_id": "org_1",
            "inviter_user_id": "user_oli",
            "role_slug": role,
            "created_at": "2026-11-29T10:00:00.000Z",
            "updated_at": "2026-11-29T10:00:00.000Z",
            "token": "TOKEN_DO_NOT_LEAK",
            "accept_invitation_url": "https://accept.example/TOKEN_DO_NOT_LEAK",
        }))
        .unwrap()
    }

    #[test]
    fn an_org_invite_keeps_no_token_or_accept_url() {
        let i = org_invite(user_invite("pending", Some("owner"))).unwrap();
        assert_eq!(i.id.as_str(), "invitation_01HXYZ");
        assert_eq!(i.state, InviteState::Pending);
        assert_eq!(i.role, Role::Owner);
        assert_eq!(i.org.as_deref(), Some("org_1"));
        assert_eq!(i.inviter.as_deref(), Some("user_oli"));
        assert_eq!(i.expires_at - i.created_at, time::Duration::days(7));
        assert!(!format!("{i:?}").contains("TOKEN_DO_NOT_LEAK"));
        // No role slug joins as member; a state this crate doesn't know is not pending.
        let i = org_invite(user_invite("revoked", None)).unwrap();
        assert_eq!((i.role, i.state), (Role::Member, InviteState::Revoked));
        let i = org_invite(user_invite("bounced", Some("admin"))).unwrap();
        assert_eq!((i.role, i.state), (Role::Admin, InviteState::Other));
        let mut bad = user_invite("pending", None);
        bad.id = "invitation/../x".into();
        assert!(matches!(org_invite(bad), Err(AuthError::Upstream(_))));
    }
}
