//! Org invites routes. Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::app_store;
use http::StatusCode;
use mandate::api::auth::InviteState;
use mandate::events::Role;
use mandate::ids::TenantId;
use mandate::store::Store;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// Owner Oli, admin Ada and member Max, each linked to WorkOS user `user_<id>` with an active
/// membership in the tenant's WorkOS org.
async fn invites_org(s: &Store) -> (TenantId, String, Arc<Roles>, App) {
    let t = tenant();
    let org = format!("org_{t}");
    admin_exec(
        "insert into tenants (id, workos_org_id) values ($1, $2)",
        &[t.as_str(), &org],
    )
    .await;
    for (id, name, role) in [
        ("oli", "Oli Owner", "owner"),
        ("ada", "Ada Admin", "admin"),
        ("max", "Max Member", "member"),
    ] {
        add_member(s, &t, id, name, false).await;
        exec(
            s,
            &t,
            "update members set role = $3, workos_user_id = 'user_' || $2 where tenant_id = $1 and id = $2",
            &[id, role],
        )
        .await;
    }
    let roles = Roles::with(&[
        ("user_oli", &org, "owner"),
        ("user_ada", &org, "admin"),
        ("user_max", &org, "member"),
    ]);
    let app = app_with_auth(s.clone(), roles.clone());
    (t, org, roles, app)
}

async fn invite(app: &App, t: &TenantId, by: &str, email: &str, role: &str) -> (StatusCode, Value) {
    call(
        app,
        "POST",
        "/v1/org/invites",
        Some((t, by)),
        Some(json!({ "email": email, "role": role })),
    )
    .await
}

async fn resend(app: &App, t: &TenantId, by: &str, id: &str) -> (StatusCode, Value) {
    call(
        app,
        "POST",
        &format!("/v1/org/invites/{id}/resend"),
        Some((t, by)),
        None,
    )
    .await
}

async fn revoke(app: &App, t: &TenantId, by: &str, id: &str) -> (StatusCode, Value) {
    call(
        app,
        "DELETE",
        &format!("/v1/org/invites/{id}"),
        Some((t, by)),
        None,
    )
    .await
}

async fn list(app: &App, t: &TenantId, by: &str) -> (StatusCode, Value) {
    call(app, "GET", "/v1/org/invites", Some((t, by)), None).await
}

/// The `invite.*` events in the tenant's outbox, in order.
async fn invite_events(s: &Store, t: &TenantId) -> Vec<(String, Value)> {
    outbox(s, t)
        .await
        .into_iter()
        .filter(|(k, _)| k.starts_with("invite."))
        .collect()
}

/// No token or accept URL of any invitation the fake holds appears in `v`.
fn no_secrets(roles: &Roles, v: &Value) {
    let text = v.to_string();
    for secret in roles.invite_secrets() {
        assert!(!text.contains(&secret), "a secret leaked into a response");
    }
    assert!(!text.contains("FAKE_INVITE_TOKEN"), "a token leaked");
    assert!(
        !text.contains("token") && !text.contains("accept"),
        "{text}"
    );
}

fn oli() -> Value {
    json!({ "id": "oli", "name": "Oli Owner", "email": "oli@example.com" })
}

#[tokio::test]
#[ignore]
async fn owner_invites_with_each_role() {
    let s = app_store().await;
    let (t, org, roles, app) = invites_org(&s).await;
    let mut ids = Vec::new();
    for (email, role) in [
        ("o@new.example", "owner"),
        ("a@new.example", "admin"),
        ("m@new.example", "member"),
    ] {
        let (st, v) = invite(&app, &t, "oli", email, role).await;
        assert_eq!(st, StatusCode::CREATED, "{v}");
        no_secrets(&roles, &v);
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                "created_at",
                "email",
                "expires_at",
                "id",
                "inviter",
                "role",
                "state"
            ]
        );
        assert_eq!(v["email"], json!(email));
        assert_eq!(v["role"], json!(role));
        assert_eq!(v["state"], json!("pending"));
        assert_eq!(v["inviter"], oli());
        assert!(v["expires_at"].is_string() && v["created_at"].is_string());
        ids.push(v["id"].as_str().unwrap().to_owned());
    }
    // WorkOS gets exactly this org, the role and the caller's WorkOS user as inviter.
    assert_eq!(
        roles.invite_calls(),
        [
            format!("send o@new.example {org} owner user_oli"),
            format!("send a@new.example {org} admin user_oli"),
            format!("send m@new.example {org} member user_oli"),
        ]
    );
    // One event each, naming the invitation, the role and who sent it.
    let events = invite_events(&s, &t).await;
    let expected: Vec<(String, Value)> = ids
        .iter()
        .zip(["owner", "admin", "member"])
        .map(|(id, role)| {
            (
                "invite.sent.v1".to_owned(),
                json!({ "invitation": id, "role": role, "actor": { "kind": "member", "id": "oli" } }),
            )
        })
        .collect();
    assert_eq!(events, expected);
}

#[tokio::test]
#[ignore]
async fn admin_invites_members_and_admins_only() {
    let s = app_store().await;
    let (t, _, roles, app) = invites_org(&s).await;
    for (email, role) in [("m@new.example", "member"), ("a@new.example", "admin")] {
        let (st, v) = invite(&app, &t, "ada", email, role).await;
        assert_eq!(st, StatusCode::CREATED, "{v}");
        assert_eq!(v["inviter"]["id"], json!("ada"));
    }
    let (st, v) = invite(&app, &t, "ada", "o@new.example", "owner").await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["error"]["code"], json!("forbidden"));
    assert_eq!(roles.invite_calls().len(), 2);
    assert_eq!(invite_events(&s, &t).await.len(), 2);
}

#[tokio::test]
#[ignore]
async fn a_member_may_do_nothing_with_invites() {
    let s = app_store().await;
    let (t, org, roles, app) = invites_org(&s).await;
    let id = roles.seed_invite("x@new.example", &org, Role::Member, InviteState::Pending);
    let id = id.as_str();
    for (st, v) in [
        invite(&app, &t, "max", "m@new.example", "member").await,
        list(&app, &t, "max").await,
        resend(&app, &t, "max", id).await,
        revoke(&app, &t, "max", id).await,
    ] {
        assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
        // Not even the invitee's email.
        assert!(!v.to_string().contains("x@new.example"));
    }
    // Signed out: 401 everywhere.
    for (method, uri) in [
        ("POST", "/v1/org/invites".to_owned()),
        ("GET", "/v1/org/invites".to_owned()),
        ("POST", format!("/v1/org/invites/{id}/resend")),
        ("DELETE", format!("/v1/org/invites/{id}")),
    ] {
        let body = (uri == "/v1/org/invites" && method == "POST")
            .then(|| json!({ "email": "m@new.example", "role": "member" }));
        let (st, _) = call(&app, method, &uri, None, body).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "{method} {uri}");
    }
    assert!(roles.invite_calls().is_empty());
    assert_eq!(roles.invite_state(id), Some(InviteState::Pending));
    assert!(invite_events(&s, &t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_caller_demoted_in_workos_is_refused() {
    let s = app_store().await;
    let (t, org, roles, app) = invites_org(&s).await;
    let owner_invite = roles.seed_invite("o@new.example", &org, Role::Owner, InviteState::Pending);
    let member_invite =
        roles.seed_invite("m@new.example", &org, Role::Member, InviteState::Pending);
    // Ada is still an admin locally, within the re-check window, but a member in WorkOS.
    roles.set("user_ada", &org, "member", true);
    for (st, v) in [
        invite(&app, &t, "ada", "x@new.example", "member").await,
        list(&app, &t, "ada").await,
        resend(&app, &t, "ada", member_invite.as_str()).await,
        revoke(&app, &t, "ada", member_invite.as_str()).await,
    ] {
        assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    }
    // Out of the org (an inactive membership): refused too.
    roles.set("user_ada", &org, "admin", false);
    let (st, _) = invite(&app, &t, "ada", "x@new.example", "member").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    // Oli demoted to admin in WorkOS: the owner-only rules apply at once.
    roles.set("user_oli", &org, "admin", true);
    let (st, _) = invite(&app, &t, "oli", "x@new.example", "owner").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = resend(&app, &t, "oli", owner_invite.as_str()).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = revoke(&app, &t, "oli", owner_invite.as_str()).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert!(roles.invite_calls().is_empty());
    // Still an admin in WorkOS, a member invite is fine.
    let (st, v) = invite(&app, &t, "oli", "x@new.example", "member").await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    // And Max, made admin in WorkOS but a member locally, is refused by the stored role first.
    roles.set("user_max", &org, "admin", true);
    let (st, _) = invite(&app, &t, "max", "y@new.example", "member").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(roles.invite_calls().len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_bad_body_is_invalid_input() {
    let s = app_store().await;
    let (t, _, roles, app) = invites_org(&s).await;
    for body in [
        json!({ "email": "not-an-email", "role": "member" }),
        json!({ "email": "a b@new.example", "role": "member" }),
        json!({ "email": "", "role": "member" }),
        json!({ "email": "m@new.example", "role": "king" }),
        json!({ "email": "m@new.example", "role": "Owner" }),
        json!({ "email": "m@new.example" }),
        json!({ "role": "member" }),
        json!({ "email": "m@new.example", "role": "member", "expires_in_days": 30 }),
        json!({ "email": "m@new.example", "role": "member", "inviter_user_id": "user_x" }),
        json!({}),
        json!([]),
    ] {
        let (st, v) = call(
            &app,
            "POST",
            "/v1/org/invites",
            Some((&t, "oli")),
            Some(body.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(v["error"]["code"], json!("invalid_input"));
        // Our message, never an echo of what was typed.
        assert!(!v.to_string().contains("not-an-email"));
    }
    assert!(roles.invite_calls().is_empty());
}

#[tokio::test]
#[ignore]
async fn already_a_member_or_invited_is_a_conflict() {
    let s = app_store().await;
    let (t, org, roles, app) = invites_org(&s).await;
    roles
        .joined
        .lock()
        .unwrap()
        .push(("max@example.com".into(), org.clone()));
    let (st, v) = invite(&app, &t, "oli", "max@example.com", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], json!("conflict"));
    assert!(v["error"]["message"].as_str().unwrap().contains("already"));
    let (st, _) = invite(&app, &t, "oli", "new@new.example", "member").await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, v) = invite(&app, &t, "ada", "new@new.example", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert_eq!(invite_events(&s, &t).await.len(), 1);
}

#[tokio::test]
#[ignore]
async fn the_list_is_this_orgs_pending_invites() {
    let s = app_store().await;
    let (t, org, roles, app) = invites_org(&s).await;
    let (_, sent) = invite(&app, &t, "oli", "a@new.example", "admin").await;
    // Sent from the WorkOS dashboard: no inviter.
    let dashboard = roles.seed_invite("d@new.example", &org, Role::Member, InviteState::Pending);
    roles.seed_invite("gone@new.example", &org, Role::Member, InviteState::Revoked);
    roles.seed_invite(
        "took@new.example",
        &org,
        Role::Member,
        InviteState::Accepted,
    );
    roles.seed_invite(
        "other@new.example",
        "org_other",
        Role::Member,
        InviteState::Pending,
    );
    for by in ["oli", "ada"] {
        let (st, v) = list(&app, &t, by).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        no_secrets(&roles, &v);
        let items = v["items"].as_array().unwrap();
        let emails: Vec<&str> = items.iter().map(|i| i["email"].as_str().unwrap()).collect();
        assert_eq!(emails.len(), 2, "{v}");
        assert!(emails.contains(&"a@new.example") && emails.contains(&"d@new.example"));
        let mine = items.iter().find(|i| i["id"] == sent["id"]).unwrap();
        assert_eq!(mine, &sent);
        let theirs = items
            .iter()
            .find(|i| i["id"] == json!(dashboard.as_str()))
            .unwrap();
        assert_eq!(theirs["inviter"], Value::Null);
        assert_eq!(theirs["role"], json!("member"));
        assert_eq!(theirs["state"], json!("pending"));
    }
    let (st, _) = list(&app, &t, "max").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
#[ignore]
async fn resend_and_revoke() {
    let s = app_store().await;
    let (t, org, roles, app) = invites_org(&s).await;
    let (_, v) = invite(&app, &t, "ada", "m@new.example", "member").await;
    let id = v["id"].as_str().unwrap().to_owned();
    let (st, v) = resend(&app, &t, "oli", &id).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    no_secrets(&roles, &v);
    assert_eq!(v["id"], json!(id));
    assert_eq!(v["state"], json!("pending"));
    assert_eq!(v["inviter"]["id"], json!("ada"));
    let (st, v) = revoke(&app, &t, "ada", &id).await;
    assert_eq!(st, StatusCode::NO_CONTENT, "{v}");
    assert_eq!(v, Value::Null);
    assert_eq!(roles.invite_state(&id), Some(InviteState::Revoked));
    // No longer pending: nothing more to resend or revoke.
    let (st, v) = resend(&app, &t, "oli", &id).await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    let (st, _) = revoke(&app, &t, "oli", &id).await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(
        invite_events(&s, &t).await,
        [
            (
                "invite.sent.v1".to_owned(),
                json!({ "invitation": id, "role": "member", "actor": { "kind": "member", "id": "ada" } })
            ),
            (
                "invite.resent.v1".to_owned(),
                json!({ "invitation": id, "actor": { "kind": "member", "id": "oli" } })
            ),
            (
                "invite.revoked.v1".to_owned(),
                json!({ "invitation": id, "actor": { "kind": "member", "id": "ada" } })
            ),
        ]
    );
    // An owner invite: an admin may neither resend nor revoke it; an owner may.
    let owner = roles.seed_invite("o@new.example", &org, Role::Owner, InviteState::Pending);
    let owner = owner.as_str();
    let calls = roles.invite_calls().len();
    let (st, _) = resend(&app, &t, "ada", owner).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = revoke(&app, &t, "ada", owner).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(roles.invite_calls().len(), calls);
    let (st, v) = resend(&app, &t, "oli", owner).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["role"], json!("owner"));
    let (st, _) = revoke(&app, &t, "oli", owner).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
}

#[tokio::test]
#[ignore]
async fn another_orgs_or_a_malformed_invite_is_not_found() {
    let s = app_store().await;
    let (t, _, roles, app) = invites_org(&s).await;
    let other = roles.seed_invite(
        "x@new.example",
        "org_other",
        Role::Member,
        InviteState::Pending,
    );
    for id in [
        other.as_str(),
        "invitation_01NOPE",
        "bad-id",
        "invitation%2F..",
        "invitation.1",
        &"x".repeat(65),
    ] {
        for by in ["oli", "ada"] {
            let (st, v) = resend(&app, &t, by, id).await;
            assert_eq!(st, StatusCode::NOT_FOUND, "resend {id}: {v}");
            assert_eq!(v["error"]["code"], json!("not_found"));
            assert!(!v.to_string().contains("x@new.example"));
            let (st, _) = revoke(&app, &t, by, id).await;
            assert_eq!(st, StatusCode::NOT_FOUND, "revoke {id}");
        }
    }
    // The route checks the org itself, even if the WorkOS adapter forgot to.
    roles.ignore_invite_org.store(true, Ordering::SeqCst);
    for by in ["oli", "ada"] {
        let (st, _) = resend(&app, &t, by, other.as_str()).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "resend by {by}");
        let (st, _) = revoke(&app, &t, by, other.as_str()).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "revoke by {by}");
    }
    assert!(roles.invite_calls().is_empty());
    assert_eq!(
        roles.invite_state(other.as_str()),
        Some(InviteState::Pending)
    );
    assert!(invite_events(&s, &t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_workos_outage_is_503_and_publishes_nothing() {
    let s = app_store().await;
    let (t, org, roles, app) = invites_org(&s).await;
    let id = roles.seed_invite("x@new.example", &org, Role::Member, InviteState::Pending);
    roles.invites_down.store(true, Ordering::SeqCst);
    for (st, v) in [
        invite(&app, &t, "oli", "m@new.example", "member").await,
        list(&app, &t, "oli").await,
        resend(&app, &t, "oli", id.as_str()).await,
        revoke(&app, &t, "oli", id.as_str()).await,
    ] {
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    }
    // The role check's own read failing is an outage too, before any write.
    roles.invites_down.store(false, Ordering::SeqCst);
    roles.reads_down.store(true, Ordering::SeqCst);
    let (st, _) = invite(&app, &t, "oli", "m@new.example", "member").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        roles.invite_calls(),
        [format!("send m@new.example {org} member user_oli")]
    );
    assert!(invite_events(&s, &t).await.is_empty());
    assert_eq!(roles.invite_state(id.as_str()), Some(InviteState::Pending));
}

/// Sets the caller's send count for the current clock hour, as `ratelimit::hit_window` keys it.
async fn sends_this_hour(t: &TenantId, member: &str, count: &str) {
    let key = format!("invites-hour:{t}:{member}");
    admin_exec(
        "insert into rate_limits (key, window_start, count) \
         values (sha256(convert_to($1, 'UTF8')), to_timestamp(floor(extract(epoch from now()) / 3600) * 3600), $2::int) \
         on conflict (key, window_start) do update set count = excluded.count",
        &[&key, count],
    )
    .await;
}

#[tokio::test]
#[ignore]
async fn about_thirty_sends_an_hour_per_person() {
    let s = app_store().await;
    let (t, _, roles, app) = invites_org(&s).await;
    // 29 sends by Oli this hour; Ada's count is her own.
    sends_this_hour(&t, "oli", "29").await;
    sends_this_hour(&t, "ada", "30").await;
    let (st, v) = invite(&app, &t, "oli", "a@new.example", "member").await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    let (st, v) = invite(&app, &t, "oli", "b@new.example", "member").await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{v}");
    assert_eq!(v["error"]["code"], json!("rate_limited"));
    let (_, sent) = list(&app, &t, "oli").await;
    let id = sent["items"][0]["id"].as_str().unwrap().to_owned();
    let (st, _) = resend(&app, &t, "oli", &id).await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
    // Revoking is not a send; Ada is over her own limit, not Oli's.
    let (st, _) = revoke(&app, &t, "oli", &id).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let (st, _) = invite(&app, &t, "ada", "c@new.example", "member").await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(roles.invite_calls().len(), 2);
}

/// Sets a rate-limit key's count for the current clock hour, as `ratelimit::hit_window` keys it.
async fn hits_this_hour(key: &str, count: &str) {
    admin_exec(
        "insert into rate_limits (key, window_start, count) \
         values (sha256(convert_to($1, 'UTF8')), to_timestamp(floor(extract(epoch from now()) / 3600) * 3600), $2::int) \
         on conflict (key, window_start) do update set count = excluded.count",
        &[key, count],
    )
    .await;
}

#[tokio::test]
#[ignore]
async fn an_org_sends_at_most_fifty_an_hour_whoever_sends() {
    let s = app_store().await;
    let (t, _, roles, app) = invites_org(&s).await;
    // Oli has sent nothing, but the org has used its 50.
    hits_this_hour(&format!("invites-tenant:{t}"), "50").await;
    let (st, v) = invite(&app, &t, "oli", "a@new.example", "member").await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{v}");
    assert!(roles.invite_calls().is_empty());
}

#[tokio::test]
#[ignore]
async fn one_invitation_is_resent_at_most_three_times_an_hour() {
    let s = app_store().await;
    let (t, _, _, app) = invites_org(&s).await;
    let (_, v) = invite(&app, &t, "ada", "m@new.example", "member").await;
    let id = v["id"].as_str().unwrap().to_owned();
    for _ in 0..3 {
        let (st, v) = resend(&app, &t, "oli", &id).await;
        assert_eq!(st, StatusCode::OK, "{v}");
    }
    let (st, v) = resend(&app, &t, "ada", &id).await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{v}");
}

#[tokio::test]
#[ignore]
async fn the_web_origin_may_preflight_post_and_delete() {
    use tower::ServiceExt;
    let s = app_store().await;
    let router = mandate::api::router(state(s));
    for (method, uri) in [
        ("POST", "/v1/org/invites"),
        ("DELETE", "/v1/org/invites/invitation_01HX"),
        ("POST", "/v1/org/invites/invitation_01HX/resend"),
    ] {
        let req = http::Request::builder()
            .method("OPTIONS")
            .uri(uri)
            .header(http::header::ORIGIN, WEB)
            .header("access-control-request-method", method)
            .header("access-control-request-headers", "content-type,x-mandate")
            .body(axum::body::Body::empty())
            .unwrap();
        let res = router.clone().oneshot(req).await.unwrap();
        assert!(
            res.status().is_success(),
            "{method} {uri}: {}",
            res.status()
        );
        let h = res.headers();
        assert_eq!(h["access-control-allow-origin"], WEB);
        let allowed = h["access-control-allow-methods"].to_str().unwrap();
        assert!(allowed.contains(method), "{allowed}");
    }
}
