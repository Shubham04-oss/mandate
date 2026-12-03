//! Grants routes: org admins create, list and revoke; team admins, for their teams and bots.
//! Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::app_store;
use http::StatusCode;
use mandate::ids::{AgentId, TenantId, ToolId};
use mandate::store::{self, Store};
use serde_json::{Value, json};
use time::format_description::well_known::Rfc3339;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", true).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    personal_agent(s, &t, "bob-bot", "bob").await;
    t
}

fn at(d: Duration) -> String {
    (OffsetDateTime::now_utc() + d).format(&Rfc3339).unwrap()
}

fn body(kind: &str, id: &str, tool: &str, expires: String) -> Value {
    json!({ "principal": { "kind": kind, "id": id }, "tool": tool, "standing": false, "expires_at": expires, "reason": "pilot" })
}

async fn granted(s: &Store, t: &TenantId) -> bool {
    let mut tx = s.begin(t).await.unwrap();
    store::live_grant(
        &mut tx,
        &AgentId::parse("bob-bot").unwrap(),
        &[],
        &ToolId::parse("web.read_page").unwrap(),
        OffsetDateTime::now_utc(),
    )
    .await
    .unwrap()
    .granted
}

#[tokio::test]
#[ignore]
async fn admin_creates_and_revokes_grant() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let expires = at(Duration::hours(1));
    let (st, g) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&t, "ann")),
        Some(body("agent", "bob-bot", "web.read_page", expires)),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{g}");
    assert_eq!(g["principal"], json!({ "kind": "agent", "id": "bob-bot" }));
    assert_eq!(g["tool"], json!("web.read_page"));
    assert_eq!(g["standing"], json!(false));
    assert_eq!(g["state"], json!("active"));
    assert_eq!(g["reason"], json!("pilot"));
    assert_eq!(g["granted_by"]["id"], json!("ann"));
    let id: Uuid = g["id"].as_str().unwrap().parse().unwrap();
    assert!(granted(&s, &t).await, "the gate sees the new grant");

    let (st, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["items"], json!([g]));
    // The same grant twice is a conflict, not a silent overwrite.
    let (st, _) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&t, "ann")),
        Some(body(
            "agent",
            "bob-bot",
            "web.read_page",
            at(Duration::hours(2)),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);

    let (st, _) = call(
        &app,
        "DELETE",
        &format!("/v1/grants/{id}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert!(!granted(&s, &t).await);
    let (st, _) = call(
        &app,
        "DELETE",
        &format!("/v1/grants/{id}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(
        outbox(&s, &t).await,
        [
            ("grant.created.v1".to_owned(), json!({ "grant": id })),
            ("grant.revoked.v1".to_owned(), json!({ "grant": id }))
        ]
    );
    // Both changes are audited, with fixed reasons and no arguments.
    let mut tx = s.begin(&t).await.unwrap();
    let rows: Vec<(String, Vec<u8>)> = sqlx::query_as(
        "select concat_ws(':', agent, member, tool, decision, reason), args_hash from audit order by id",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    drop(tx);
    let row = |d: &str| {
        (
            format!("bob-bot:ann:web.read_page:{d}:principal is an agent"),
            vec![0u8; 32],
        )
    };
    assert_eq!(rows, [row("grant_created"), row("grant_revoked")]);

    // Refused input: unknown tool or principal, a past expiry or one past 90 days, unknown fields,
    // bad kinds.
    for b in [
        body("agent", "bob-bot", "mail.send", at(Duration::hours(1))),
        body("agent", "nobody", "web.read_page", at(Duration::hours(1))),
        body("member", "zed", "web.read_page", at(Duration::hours(1))),
        body("team", "eng", "web.read_page", at(Duration::hours(1))),
        body(
            "agent",
            "bob-bot",
            "web.read_page",
            at(Duration::seconds(-1)),
        ),
        body("agent", "bob-bot", "web.read_page", "tomorrow".into()),
        body("agent", "bob-bot", "web.read_page", at(Duration::days(91))),
        body("org", "bob-bot", "web.read_page", at(Duration::hours(1))),
        body("agent", "Bob Bot", "web.read_page", at(Duration::hours(1))),
        json!({ "principal": { "kind": "agent", "id": "bob-bot" }, "tool": "web.read_page", "expires_at": at(Duration::hours(1)), "granted_by": "bob" }),
    ] {
        let (st, v) = call(
            &app,
            "POST",
            "/v1/grants",
            Some((&t, "ann")),
            Some(b.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{b} {v}");
        assert_eq!(v["error"]["code"], json!("invalid_input"));
    }
    // Another tenant's agent cannot be granted from here.
    let other = org(&s).await;
    let (st, _) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&other, "ann")),
        Some(body(
            "agent",
            "bob-bot",
            "web.read_page",
            at(Duration::hours(1)),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"], json!([]));
}

#[tokio::test]
#[ignore]
async fn non_admin_cannot_manage_grants() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let b = body("agent", "bob-bot", "web.read_page", at(Duration::hours(1)));
    let (st, g) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&t, "ann")),
        Some(b.clone()),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let id = g["id"].as_str().unwrap();
    // Bob may not grant himself anything, list grants, or revoke them.
    let (st, v) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&t, "bob")),
        Some(body(
            "agent",
            "bob-bot",
            "web.submit_form",
            at(Duration::hours(1)),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(v["error"]["code"], json!("forbidden"));
    assert_eq!(
        call(&app, "GET", "/v1/grants", Some((&t, "bob")), None)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("/v1/grants/{id}"),
            Some((&t, "bob")),
            None
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert!(granted(&s, &t).await);
    // Admin of another tenant: their tenant has no such grant.
    let other = org(&s).await;
    assert_eq!(
        call(
            &app,
            "DELETE",
            &format!("/v1/grants/{id}"),
            Some((&other, "ann")),
            None
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert!(granted(&s, &t).await);
    // No session at all.
    assert_eq!(
        call(&app, "POST", "/v1/grants", None, Some(b)).await.0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
#[ignore]
async fn expired_grant_is_listed_as_expired() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, _) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&t, "ann")),
        Some(body(
            "member",
            "bob",
            "web.read_page",
            at(Duration::hours(1)),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    admin_exec(
        "update grants set expires_at = now() - interval '1 second' where tenant_id = $1",
        &[t.as_str()],
    )
    .await;
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"][0]["state"], json!("expired"));
    assert_eq!(
        v["items"][0]["principal"],
        json!({ "kind": "member", "id": "bob" })
    );
}

#[tokio::test]
#[ignore]
async fn expired_grant_gives_way_to_a_new_one() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let new = |d| body("agent", "bob-bot", "web.read_page", at(d));
    let (st, old) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&t, "ann")),
        Some(new(Duration::hours(1))),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    admin_exec(
        "update grants set expires_at = now() - interval '1 second' where tenant_id = $1",
        &[t.as_str()],
    )
    .await;
    assert!(!granted(&s, &t).await);
    // Expired: granting again succeeds, as a new grant.
    let (st, g) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&t, "ann")),
        Some(new(Duration::days(90))),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{g}");
    assert_ne!(g["id"], old["id"]);
    assert_eq!(g["state"], json!("active"));
    assert!(granted(&s, &t).await);
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"], json!([g]));
    // Live: still a conflict, and the live grant is untouched.
    let (st, v) = call(
        &app,
        "POST",
        "/v1/grants",
        Some((&t, "ann")),
        Some(new(Duration::hours(1))),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["error"]["code"], json!("conflict"));
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"], json!([g]));
}

/// Admin Ann; team `eng` (bot `eng-bot`) has Bob, its admin, and Cy; team `ops` (bot `ops-bot`)
/// has Dee, its admin. Bob's operator is `bob-op`.
async fn teams_org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", true).await;
    for (id, name) in [("bob", "Bob Ray"), ("cy", "Cy Ng"), ("dee", "Dee Ko")] {
        add_member(s, &t, id, name, false).await;
    }
    personal_agent(s, &t, "bob-op", "bob").await;
    team_agent(s, &t, "eng-bot", "eng", &["bob", "cy"]).await;
    team_agent(s, &t, "ops-bot", "ops", &["dee"]).await;
    exec(
        s,
        &t,
        "update team_members set role = 'admin' where tenant_id = $1 and member_id in ('bob', 'dee')",
        &[],
    )
    .await;
    t
}

/// Ann grants `tool` to the principal for an hour; the grant as the API returned it.
async fn grant(app: &App, t: &TenantId, kind: &str, id: &str, tool: &str) -> Value {
    let (st, g) = call(
        app,
        "POST",
        "/v1/grants",
        Some((t, "ann")),
        Some(body(kind, id, tool, at(Duration::hours(1)))),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{g}");
    g
}

#[tokio::test]
#[ignore]
async fn team_admin_sees_live_grants_of_their_teams_and_bots_only() {
    let s = app_store().await;
    let t = teams_org(&s).await;
    let app = app(s.clone());
    let team = grant(&app, &t, "team", "eng", "web.read_page").await;
    let bot = grant(&app, &t, "agent", "eng-bot", "web.submit_form").await;
    let expired = grant(&app, &t, "team", "eng", "web.submit_form").await;
    admin_exec(
        "update grants set expires_at = now() - interval '1 second' where tenant_id = $1 and id = $2::uuid",
        &[t.as_str(), expired["id"].as_str().unwrap()],
    )
    .await;
    // Another team's, a member's and a personal agent's grants are not Bob's to see.
    let ops = grant(&app, &t, "team", "ops", "web.read_page").await;
    let ops_bot = grant(&app, &t, "agent", "ops-bot", "web.read_page").await;
    grant(&app, &t, "member", "cy", "web.read_page").await;
    grant(&app, &t, "member", "bob", "web.read_page").await;
    grant(&app, &t, "agent", "bob-op", "web.read_page").await;

    let (st, v) = call(&app, "GET", "/v1/grants", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        v["items"],
        json!([bot, team]),
        "same shape as an org admin's"
    );
    let (st, v) = call(&app, "GET", "/v1/grants", Some((&t, "dee")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["items"], json!([ops_bot, ops]));
    // The org admin still sees every grant, the expired one included.
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"].as_array().unwrap().len(), 8);

    // A plain team member gets 403, as before.
    let (st, v) = call(&app, "GET", "/v1/grants", Some((&t, "cy")), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(v["error"]["code"], json!("forbidden"));
    // A team admin of another tenant sees nothing of this one.
    let other = teams_org(&s).await;
    let (st, v) = call(&app, "GET", "/v1/grants", Some((&other, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["items"], json!([]));
    // Demoted, then removed from the team: 403 again, read now and not from the session.
    exec(
        &s,
        &t,
        "update team_members set role = 'member' where tenant_id = $1 and member_id = 'bob'",
        &[],
    )
    .await;
    let (st, _) = call(&app, "GET", "/v1/grants", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    exec(
        &s,
        &t,
        "update team_members set role = 'admin' where tenant_id = $1 and member_id = 'bob'",
        &[],
    )
    .await;
    assert_eq!(
        call(&app, "GET", "/v1/grants", Some((&t, "bob")), None)
            .await
            .0,
        StatusCode::OK
    );
    exec(
        &s,
        &t,
        "delete from team_members where tenant_id = $1 and member_id = 'bob'",
        &[],
    )
    .await;
    let (st, _) = call(&app, "GET", "/v1/grants", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

/// Bob's call to the grants routes, as status and body.
async fn as_bob(
    app: &App,
    t: &TenantId,
    method: &str,
    path: &str,
    b: Option<Value>,
) -> (StatusCode, Value) {
    call(app, method, path, Some((t, "bob")), b).await
}

#[tokio::test]
#[ignore]
async fn team_admin_grants_and_revokes_for_their_team_and_bots() {
    let s = app_store().await;
    let t = teams_org(&s).await;
    let app = app(s.clone());
    // Ann's grant to Bob's bot is Bob's to revoke too: revoking only narrows.
    let anns = grant(&app, &t, "agent", "eng-bot", "web.read_page").await;
    let mut made = Vec::new();
    for b in [
        body("team", "eng", "web.read_page", at(Duration::hours(1))),
        json!({ "principal": { "kind": "agent", "id": "eng-bot" }, "tool": "web.submit_form",
                "standing": true, "expires_at": at(Duration::days(90)), "reason": "pilot" }),
    ] {
        let (st, g) = as_bob(&app, &t, "POST", "/v1/grants", Some(b)).await;
        assert_eq!(st, StatusCode::CREATED, "{g}");
        assert_eq!(g["granted_by"]["id"], json!("bob"), "{g}");
        made.push(g);
    }
    assert_eq!(made[1]["standing"], json!(true));
    let (_, v) = as_bob(&app, &t, "GET", "/v1/grants", None).await;
    assert_eq!(v["items"], json!([anns, made[1], made[0]]));
    // A live grant is still a conflict, as for an org admin.
    let (st, _) = as_bob(
        &app,
        &t,
        "POST",
        "/v1/grants",
        Some(body("team", "eng", "web.read_page", at(Duration::hours(1)))),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    for g in [&anns, &made[0]] {
        let path = format!("/v1/grants/{}", g["id"].as_str().unwrap());
        assert_eq!(
            as_bob(&app, &t, "DELETE", &path, None).await.0,
            StatusCode::NO_CONTENT
        );
    }
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"], json!([made[1]]), "Ann sees what is left");

    // Paused, the bot's grant is still Bob's to see and revoke; a new one is refused, as for Ann.
    admin_exec(
        "update agents set disabled = true, disabled_reason = 'paused' where tenant_id = $1 and id = 'eng-bot'",
        &[t.as_str()],
    )
    .await;
    let (_, v) = as_bob(&app, &t, "GET", "/v1/grants", None).await;
    assert_eq!(v["items"], json!([made[1]]));
    let b = body("agent", "eng-bot", "web.read_page", at(Duration::hours(1)));
    assert_eq!(
        as_bob(&app, &t, "POST", "/v1/grants", Some(b)).await.0,
        StatusCode::BAD_REQUEST
    );
    let path = format!("/v1/grants/{}", made[1]["id"].as_str().unwrap());
    assert_eq!(
        as_bob(&app, &t, "DELETE", &path, None).await.0,
        StatusCode::NO_CONTENT
    );
}

#[tokio::test]
#[ignore]
async fn team_admin_cannot_grant_or_revoke_outside_their_team() {
    let s = app_store().await;
    let t = teams_org(&s).await;
    let app = app(s.clone());
    // Another team, its bot, a member (Bob himself included), a personal agent, and an app
    // whose shared org account is the org's to grant.
    for b in [
        body("team", "ops", "web.read_page", at(Duration::hours(1))),
        body("agent", "ops-bot", "web.read_page", at(Duration::hours(1))),
        body("member", "cy", "web.read_page", at(Duration::hours(1))),
        body("member", "bob", "web.read_page", at(Duration::hours(1))),
        body("agent", "bob-op", "web.read_page", at(Duration::hours(1))),
        body("agent", "eng-bot", "composio.gmail", at(Duration::hours(1))),
        body(
            "team",
            "eng",
            "composio.gmail.send_email",
            at(Duration::hours(1)),
        ),
        // The kind decides what the id names: his team's id is no agent, his bot's no team.
        body("team", "eng-bot", "web.read_page", at(Duration::hours(1))),
        body("agent", "eng", "web.read_page", at(Duration::hours(1))),
    ] {
        let (st, v) = as_bob(&app, &t, "POST", "/v1/grants", Some(b.clone())).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{b} {v}");
        assert_eq!(v["error"]["code"], json!("forbidden"));
    }
    // Revoking any grant not to his team or its bots reads as not found, and changes nothing.
    let others = [
        grant(&app, &t, "team", "ops", "web.read_page").await,
        grant(&app, &t, "agent", "ops-bot", "web.read_page").await,
        grant(&app, &t, "member", "bob", "web.read_page").await,
        grant(&app, &t, "agent", "bob-op", "web.read_page").await,
    ];
    for g in &others {
        let path = format!("/v1/grants/{}", g["id"].as_str().unwrap());
        assert_eq!(
            as_bob(&app, &t, "DELETE", &path, None).await.0,
            StatusCode::NOT_FOUND
        );
    }
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"].as_array().unwrap().len(), others.len());

    // A plain team member gets 403 for their own team.
    let mine = grant(&app, &t, "team", "eng", "web.submit_form").await;
    let path = format!("/v1/grants/{}", mine["id"].as_str().unwrap());
    let b = body("team", "eng", "web.read_page", at(Duration::hours(1)));
    for (m, p, b) in [
        ("POST", "/v1/grants", Some(b.clone())),
        ("DELETE", path.as_str(), None),
    ] {
        let (st, _) = call(&app, m, p, Some((&t, "cy")), b).await;
        assert_eq!(st, StatusCode::FORBIDDEN);
    }
    // Demoted: 403, read now and not from the session.
    exec(
        &s,
        &t,
        "update team_members set role = 'member' where tenant_id = $1 and member_id = 'bob'",
        &[],
    )
    .await;
    assert_eq!(
        as_bob(&app, &t, "POST", "/v1/grants", Some(b)).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        as_bob(&app, &t, "DELETE", &path, None).await.0,
        StatusCode::FORBIDDEN
    );
    // A team admin of another tenant: this tenant's grant is not found there.
    let other = teams_org(&s).await;
    let (st, _) = call(&app, "DELETE", &path, Some((&other, "bob")), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"].as_array().unwrap().len(), others.len() + 1);
}

#[tokio::test]
#[ignore]
async fn a_team_admins_grant_waits_for_a_team_delete_under_way() {
    let s = app_store().await;
    let t = teams_org(&s).await;
    let app = app(s.clone());
    // A team delete has taken eng's members but not committed yet.
    let pool = common::admin_pool().await;
    let mut del = pool.begin().await.unwrap();
    sqlx::query("delete from team_members where tenant_id = $1 and team_id = 'eng'")
        .bind(t.as_str())
        .execute(&mut *del)
        .await
        .unwrap();
    let b = body("team", "eng", "web.read_page", at(Duration::hours(1)));
    let ((st, v), ()) = tokio::join!(as_bob(&app, &t, "POST", "/v1/grants", Some(b)), async {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        del.commit().await.unwrap();
    });
    // Bob was a team admin when he asked, but the grant waited for the delete and lost.
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    let (_, v) = call(&app, "GET", "/v1/grants", Some((&t, "ann")), None).await;
    assert_eq!(v["items"], json!([]));
}
