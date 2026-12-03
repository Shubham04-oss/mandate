//! The teams routes (ORY-93 step 4): manual teams, team admins and approvers, directory teams
//! read-only. Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::app_store;
use http::StatusCode;
use mandate::events::Actor;
use mandate::ids::TenantId;
use mandate::store::Store;
use serde_json::{Value, json};

/// Owner Olu, admin Ann, members Bob, Cy and Dee. Team `eng` (manual, with `eng-bot`) has Bob and
/// Cy; `directory_group_ops` comes from the directory, with Dee.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "olu", "Olu Ade", true).await;
    exec(
        s,
        &t,
        "update members set role = 'owner' where tenant_id = $1 and id = 'olu'",
        &[],
    )
    .await;
    add_member(s, &t, "ann", "Ann Lee", true).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cy", "Cy Ng", false).await;
    add_member(s, &t, "dee", "Dee Ko", false).await;
    team_agent(s, &t, "eng-bot", "eng", &["bob", "cy"]).await;
    exec(
        s,
        &t,
        "insert into teams (tenant_id, id, name, workos_group_id) values ($1, 'directory_group_ops', 'Operations', 'directory_group_OPS')",
        &[],
    )
    .await;
    exec(
        s,
        &t,
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'directory_group_ops', 'dee')",
        &[],
    )
    .await;
    t
}

/// The `team.*` events in the outbox, in order.
async fn team_events(s: &Store, t: &TenantId) -> Vec<(String, Value)> {
    outbox(s, t)
        .await
        .into_iter()
        .filter(|(k, _)| k.starts_with("team."))
        .collect()
}

fn member_ids(v: &Value) -> Vec<String> {
    v["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
#[ignore]
async fn teams_list() {
    let s = app_store().await;
    let t = org(&s).await;
    exec(
        &s,
        &t,
        "update team_members set role = 'admin' where tenant_id = $1 and team_id = 'eng' and member_id = 'bob'",
        &[],
    )
    .await;
    let app = app(s.clone());
    let (st, v) = call(&app, "GET", "/v1/org/teams", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        v["items"],
        json!([
            { "id": "directory_group_ops", "name": "Operations", "source": "directory", "members": 1,
              "approvals": "any_member", "is_admin": false, "can_manage": false },
            { "id": "eng", "name": "eng", "source": "manual", "members": 2,
              "approvals": "any_member", "is_admin": true, "can_manage": true },
        ])
    );
    // An org admin manages every team without being a team admin.
    let (_, v) = call(&app, "GET", "/v1/org/teams", Some((&t, "ann")), None).await;
    assert_eq!(v["items"][0]["can_manage"], json!(true));
    assert_eq!(v["items"][0]["is_admin"], json!(false));
    // The same member id in another tenant sees none of these.
    let other = tenant();
    add_member(&s, &other, "ann", "Ann Other", true).await;
    let (_, v) = call(&app, "GET", "/v1/org/teams", Some((&other, "ann")), None).await;
    assert_eq!(v["items"], json!([]));
}

#[tokio::test]
#[ignore]
async fn only_org_owners_and_admins_create_teams() {
    let s = app_store().await;
    let t = org(&s).await;
    exec(
        &s,
        &t,
        "update team_members set role = 'admin' where tenant_id = $1 and team_id = 'eng' and member_id = 'bob'",
        &[],
    )
    .await;
    let app = app(s.clone());
    // A member, even a team admin, may not create one.
    for who in ["bob", "cy"] {
        let (st, _) = call(
            &app,
            "POST",
            "/v1/org/teams",
            Some((&t, who)),
            Some(json!({ "name": "Design" })),
        )
        .await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{who}");
    }
    let (st, v) = call(
        &app,
        "POST",
        "/v1/org/teams",
        Some((&t, "ann")),
        Some(json!({ "name": "  Design   Team " })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    let id = v["id"].as_str().unwrap().to_owned();
    assert!(id.starts_with("team-"), "{id}");
    assert_eq!(v["name"], json!("Design Team"));
    assert_eq!(v["source"], json!("manual"));
    assert_eq!(member_ids(&v), ["ann"], "the creator joins it");
    let (st, v) = call(
        &app,
        "POST",
        "/v1/org/teams",
        Some((&t, "olu")),
        Some(json!({ "name": "Sales" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    // Names are unique among hand-made teams, whatever their case.
    let (st, _) = call(
        &app,
        "POST",
        "/v1/org/teams",
        Some((&t, "ann")),
        Some(json!({ "name": "design team" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    for bad in [
        json!({ "name": "" }),
        json!({ "name": "   " }),
        json!({ "name": "x".repeat(65) }),
        json!({ "name": "a\u{0}b" }),
        json!({}),
        json!({ "name": "Ok", "source": "directory" }),
    ] {
        let (st, _) = call(
            &app,
            "POST",
            "/v1/org/teams",
            Some((&t, "ann")),
            Some(bad.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");
    }
    let events = team_events(&s, &t).await;
    let sales = &events[2].1["team"];
    assert_eq!(
        events,
        [
            (
                "team.created.v1".to_owned(),
                json!({ "team": id, "source": "manual", "actor": { "kind": "member", "id": "ann" } })
            ),
            (
                "team.member_added.v1".to_owned(),
                json!({ "team": id, "member": "ann", "actor": { "kind": "member", "id": "ann" } })
            ),
            (
                "team.created.v1".to_owned(),
                json!({ "team": sales, "source": "manual", "actor": { "kind": "member", "id": "olu" } })
            ),
            (
                "team.member_added.v1".to_owned(),
                json!({ "team": sales, "member": "olu", "actor": { "kind": "member", "id": "olu" } })
            ),
        ]
    );
}

/// ORY-198: whoever creates a team joins it as its admin, in the create's own transaction, and
/// leaves it like any other member.
#[tokio::test]
#[ignore]
async fn a_teams_creator_joins_it_as_team_admin() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, v) = call(
        &app,
        "POST",
        "/v1/org/teams",
        Some((&t, "ann")),
        Some(json!({ "name": "Design" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    let id = v["id"].as_str().unwrap().to_owned();
    assert_eq!(
        v["members"],
        json!([{ "id": "ann", "name": "Ann Lee", "email": "ann@example.com", "role": "admin", "approver": false, "agent": null }])
    );
    assert_eq!(v["is_admin"], json!(true));
    assert_eq!(v["approvals"], json!("any_member"), "not an approver");
    // The same event a hand add publishes, right after the team's own.
    let ann = json!({ "kind": "member", "id": "ann" });
    assert_eq!(
        team_events(&s, &t).await,
        [
            (
                "team.created.v1".to_owned(),
                json!({ "team": id, "source": "manual", "actor": ann })
            ),
            (
                "team.member_added.v1".to_owned(),
                json!({ "team": id, "member": "ann", "actor": ann })
            ),
        ]
    );
    // The team, the creator's row and both events were written by one transaction.
    let mut tx = s.begin(&t).await.unwrap();
    let writers: Vec<String> = sqlx::query_scalar(
        "select xmin::text from teams where id = $1 \
         union select xmin::text from team_members where team_id = $1 \
         union select xmin::text from outbox where data->>'team' = $1",
    )
    .bind(&id)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    drop(tx);
    assert_eq!(writers.len(), 1, "{writers:?}");
    // A create that fails leaves no team, no member row and no event.
    let (st, _) = call(
        &app,
        "POST",
        "/v1/org/teams",
        Some((&t, "olu")),
        Some(json!({ "name": "design" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    let (_, v) = call(&app, "GET", "/v1/org/teams", Some((&t, "olu")), None).await;
    assert_eq!(v["items"].as_array().unwrap().len(), 3, "{v}");
    assert_eq!(team_events(&s, &t).await.len(), 2);
    // Olu removes the creator like any other member; the team stays, and Ann still manages it
    // as an org admin, no longer as its admin.
    let (st, _) = call(
        &app,
        "DELETE",
        &format!("/v1/org/teams/{id}/members/ann"),
        Some((&t, "olu")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let (st, v) = call(
        &app,
        "GET",
        &format!("/v1/org/teams/{id}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["members"], json!([]));
    assert_eq!(v["is_admin"], json!(false));
    assert_eq!(v["can_manage"], json!(true));
    assert_eq!(
        team_events(&s, &t).await[2],
        (
            "team.member_removed.v1".to_owned(),
            json!({ "team": id, "member": "ann", "actor": { "kind": "member", "id": "olu" } })
        )
    );
}

#[tokio::test]
#[ignore]
async fn manual_team_lifecycle_publishes_each_change() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let base = "/v1/org/teams/eng";
    // Ann (org admin) adds Dee as an approver and makes Bob a team admin.
    let (st, v) = call(
        &app,
        "POST",
        &format!("{base}/members"),
        Some((&t, "ann")),
        Some(json!({ "member": "dee", "approver": true })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    assert_eq!(
        v,
        json!({ "id": "dee", "name": "Dee Ko", "email": "dee@example.com", "role": "member", "approver": true })
    );
    let (st, v) = call(
        &app,
        "PATCH",
        &format!("{base}/members/bob"),
        Some((&t, "ann")),
        Some(json!({ "role": "admin" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["role"], json!("admin"));
    // Adding someone already in the team is a conflict.
    let (st, _) = call(
        &app,
        "POST",
        &format!("{base}/members"),
        Some((&t, "ann")),
        Some(json!({ "member": "bob" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    // Bob, now a team admin, renames it, adds Ann and removes Cy.
    let (st, v) = call(
        &app,
        "PATCH",
        base,
        Some((&t, "bob")),
        Some(json!({ "name": "Engineering" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["name"], json!("Engineering"));
    assert_eq!(
        v["approvals"],
        json!("approvers"),
        "choosing an approver restricts"
    );
    let (st, _) = call(
        &app,
        "POST",
        &format!("{base}/members"),
        Some((&t, "bob")),
        Some(json!({ "member": "ann" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let (st, _) = call(
        &app,
        "DELETE",
        &format!("{base}/members/cy"),
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let (st, _) = call(
        &app,
        "DELETE",
        &format!("{base}/members/cy"),
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "no longer in the team");
    // Anyone in the org may read the team.
    let (st, v) = call(&app, "GET", base, Some((&t, "cy")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(member_ids(&v), ["ann", "bob", "dee"]);
    assert_eq!(v["can_manage"], json!(false));
    // A team admin may not delete the team; an org admin may, and its bot is disabled.
    let (st, _) = call(&app, "DELETE", base, Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = call(&app, "DELETE", base, Some((&t, "ann")), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let (st, _) = call(&app, "GET", base, Some((&t, "ann")), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let mut tx = s.begin(&t).await.unwrap();
    let disabled: bool =
        sqlx::query_scalar("select disabled from agents where tenant_id = $1 and id = 'eng-bot'")
            .bind(t.as_str())
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert!(disabled);
    drop(tx);
    let actor = |m: &str| json!({ "kind": "member", "id": m });
    assert_eq!(
        team_events(&s, &t).await,
        [
            (
                "team.member_added.v1".to_owned(),
                json!({ "team": "eng", "member": "dee", "actor": actor("ann") })
            ),
            // Choosing an approver turned the team to approvers.
            (
                "team.updated.v1".to_owned(),
                json!({ "team": "eng", "actor": actor("ann") })
            ),
            (
                "team.updated.v1".to_owned(),
                json!({ "team": "eng", "member": "bob", "actor": actor("ann") })
            ),
            (
                "team.updated.v1".to_owned(),
                json!({ "team": "eng", "actor": actor("bob") })
            ),
            (
                "team.member_added.v1".to_owned(),
                json!({ "team": "eng", "member": "ann", "actor": actor("bob") })
            ),
            (
                "team.member_removed.v1".to_owned(),
                json!({ "team": "eng", "member": "cy", "actor": actor("bob") })
            ),
            (
                "team.deleted.v1".to_owned(),
                json!({ "team": "eng", "actor": actor("ann") })
            ),
        ]
    );
}

#[tokio::test]
#[ignore]
async fn members_and_other_teams_admins_cannot_manage() {
    let s = app_store().await;
    let t = org(&s).await;
    // Dee administers the directory team, not `eng`.
    exec(
        &s,
        &t,
        "update team_members set role = 'admin' where tenant_id = $1 and member_id = 'dee'",
        &[],
    )
    .await;
    let app = app(s.clone());
    for who in ["cy", "dee"] {
        for (method, uri, body) in [
            ("PATCH", "/v1/org/teams/eng", Some(json!({ "name": "X" }))),
            ("DELETE", "/v1/org/teams/eng", None),
            (
                "POST",
                "/v1/org/teams/eng/members",
                Some(json!({ "member": "ann" })),
            ),
            (
                "PATCH",
                "/v1/org/teams/eng/members/bob",
                Some(json!({ "approver": true })),
            ),
            ("DELETE", "/v1/org/teams/eng/members/bob", None),
        ] {
            let (st, _) = call(&app, method, uri, Some((&t, who)), body).await;
            assert_eq!(st, StatusCode::FORBIDDEN, "{who} {method} {uri}");
        }
    }
    assert_eq!(team_events(&s, &t).await, []);
}

#[tokio::test]
#[ignore]
async fn directory_teams_change_only_admins_and_approvers() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let base = "/v1/org/teams/directory_group_ops";
    for (method, uri, body) in [
        ("PATCH", base.to_owned(), Some(json!({ "name": "X" }))),
        ("DELETE", base.to_owned(), None),
        (
            "POST",
            format!("{base}/members"),
            Some(json!({ "member": "ann" })),
        ),
        ("DELETE", format!("{base}/members/dee"), None),
    ] {
        let (st, v) = call(&app, method, &uri, Some((&t, "olu")), body).await;
        assert_eq!(st, StatusCode::CONFLICT, "{method} {uri}");
        assert_eq!(v["error"]["code"], json!("conflict"));
    }
    // Team admins and approvers are Mandate's, so they can be set on a directory team.
    let (st, v) = call(
        &app,
        "PATCH",
        &format!("{base}/members/dee"),
        Some((&t, "ann")),
        Some(json!({ "role": "admin", "approver": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        (&v["role"], &v["approver"]),
        (&json!("admin"), &json!(true))
    );
    // And so can the approvals rule, but not the name alongside it.
    let (st, v) = call(
        &app,
        "PATCH",
        base,
        Some((&t, "dee")),
        Some(json!({ "approvals": "any_member" })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["approvals"], json!("any_member"));
    let (st, _) = call(
        &app,
        "PATCH",
        base,
        Some((&t, "dee")),
        Some(json!({ "approvals": "approvers", "name": "Ops" })),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    let (_, v) = call(&app, "GET", base, Some((&t, "dee")), None).await;
    assert_eq!(
        (&v["name"], &v["approvals"]),
        (&json!("Operations"), &json!("any_member"))
    );
}

#[tokio::test]
#[ignore]
async fn other_tenants_teams_and_members_are_not_found() {
    let s = app_store().await;
    let t = org(&s).await;
    // Another org with the same ids: its owner and its team `eng`, and a member only it has.
    let other = org(&s).await;
    add_member(&s, &other, "zed", "Zed Q", false).await;
    let app = app(s.clone());
    let (st, _) = call(
        &app,
        "POST",
        "/v1/org/teams/eng/members",
        Some((&t, "ann")),
        Some(json!({ "member": "zed" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "a member of another org");
    let (st, v) = call(
        &app,
        "POST",
        "/v1/org/teams",
        Some((&other, "ann")),
        Some(json!({ "name": "Secret" })),
    )
    .await;
    assert_eq!(st, StatusCode::CREATED);
    let theirs = v["id"].as_str().unwrap().to_owned();
    for (method, uri, body) in [
        ("GET", format!("/v1/org/teams/{theirs}"), None),
        (
            "PATCH",
            format!("/v1/org/teams/{theirs}"),
            Some(json!({ "name": "Mine" })),
        ),
        ("DELETE", format!("/v1/org/teams/{theirs}"), None),
        (
            "POST",
            format!("/v1/org/teams/{theirs}/members"),
            Some(json!({ "member": "bob" })),
        ),
        (
            "PATCH",
            format!("/v1/org/teams/{theirs}/members/bob"),
            Some(json!({ "role": "admin" })),
        ),
        (
            "DELETE",
            format!("/v1/org/teams/{theirs}/members/bob"),
            None,
        ),
        ("GET", "/v1/org/teams/NOT-AN-ID".to_owned(), None),
    ] {
        let (st, _) = call(&app, method, &uri, Some((&t, "olu")), body).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{method} {uri}");
    }
    // Their `eng` is untouched by everything done to ours.
    let (st, _) = call(&app, "DELETE", "/v1/org/teams/eng", Some((&t, "ann")), None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let (st, v) = call(
        &app,
        "GET",
        "/v1/org/teams/eng",
        Some((&other, "bob")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(member_ids(&v), ["bob", "cy"]);
    assert_eq!(
        team_events(&s, &other).await.len(),
        2,
        "only their own create, which Ann joined"
    );
}

#[tokio::test]
#[ignore]
async fn removed_members_lose_team_rights_and_cannot_be_added() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, _) = call(
        &app,
        "PATCH",
        "/v1/org/teams/eng/members/bob",
        Some((&t, "ann")),
        Some(json!({ "role": "admin", "approver": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    // Removed from the team: Bob's rights there end at once, on his next call.
    let bob = sign_in(&s, &t, "bob").await;
    let (st, _) = call(
        &app,
        "DELETE",
        "/v1/org/teams/eng/members/bob",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    let (st, _) = call_with(
        &app,
        "PATCH",
        "/v1/org/teams/eng",
        Some(&bob),
        Some(json!({ "name": "Mine" })),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    // Removed from the org: his session ends, and he can no longer be added.
    let mut tx = s.begin(&t).await.unwrap();
    mandate::identity::remove_member(&mut tx, &member("bob"), Actor::System)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let (st, _) = call_with(&app, "GET", "/v1/org/teams", Some(&bob), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = call(
        &app,
        "POST",
        "/v1/org/teams/eng/members",
        Some((&t, "ann")),
        Some(json!({ "member": "bob" })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    // A team admin removed from the org drops out of every team in the same transaction.
    exec(
        &s,
        &t,
        "update team_members set role = 'admin' where tenant_id = $1 and team_id = 'eng' and member_id = 'cy'",
        &[],
    )
    .await;
    let mut tx = s.begin(&t).await.unwrap();
    mandate::identity::remove_member(&mut tx, &member("cy"), Actor::System)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let (_, v) = call(&app, "GET", "/v1/org/teams/eng", Some((&t, "ann")), None).await;
    assert_eq!(member_ids(&v), Vec::<String>::new());
    // The approvers rule stays: the last approver leaving never widens who may decide.
    assert_eq!(v["approvals"], json!("approvers"));
}

#[tokio::test]
#[ignore]
async fn adding_a_member_racing_their_removal_leaves_no_team_row() {
    let s = app_store().await;
    let t = org(&s).await;
    // The removal is under way (not committed) when the add runs.
    let mut removal = s.begin(&t).await.unwrap();
    mandate::identity::remove_member(&mut removal, &member("dee"), Actor::System)
        .await
        .unwrap();
    let app = app(s.clone());
    let add = tokio::spawn({
        let t = t.clone();
        async move {
            call(
                &app,
                "POST",
                "/v1/org/teams/eng/members",
                Some((&t, "ann")),
                Some(json!({ "member": "dee" })),
            )
            .await
            .0
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    removal.commit().await.unwrap();
    assert_eq!(add.await.unwrap(), StatusCode::NOT_FOUND);
    let mut tx = s.begin(&t).await.unwrap();
    let rows: i64 = sqlx::query_scalar(
        "select count(*) from team_members where tenant_id = $1 and member_id = 'dee'",
    )
    .bind(t.as_str())
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(rows, 0);
}

#[tokio::test]
#[ignore]
async fn bad_input_is_refused() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    for (method, uri, body) in [
        (
            "POST",
            "/v1/org/teams/eng/members",
            json!({ "member": "Not An Id" }),
        ),
        (
            "POST",
            "/v1/org/teams/eng/members",
            json!({ "member": "dee", "role": "owner" }),
        ),
        (
            "PATCH",
            "/v1/org/teams/eng/members/bob",
            json!({ "role": "boss" }),
        ),
        ("PATCH", "/v1/org/teams/eng/members/bob", json!({})),
        ("PATCH", "/v1/org/teams/eng", json!({})),
        (
            "PATCH",
            "/v1/org/teams/eng",
            json!({ "approvals": "nobody" }),
        ),
    ] {
        let (st, _) = call(&app, method, uri, Some((&t, "ann")), Some(body.clone())).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{method} {uri} {body}");
    }
    let (st, _) = call(
        &app,
        "PATCH",
        "/v1/org/teams/eng/members/dee",
        Some((&t, "ann")),
        Some(json!({ "approver": true })),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND, "Dee is not in eng");
    assert_eq!(team_events(&s, &t).await, []);
}

/// Sets the caller's team-change count for this clock minute and the next, as `ratelimit::hit`
/// keys it, so a minute boundary passing mid-test finds the same count.
async fn team_changes_this_minute(t: &TenantId, member: &str, count: &str) {
    let key = format!("team-change:{t}:{member}");
    admin_exec(
        "insert into rate_limits (key, window_start, count) \
         select sha256(convert_to($1, 'UTF8')), to_timestamp((floor(extract(epoch from now()) / 60) + m) * 60), $2::int \
         from generate_series(0, 1) m \
         on conflict (key, window_start) do update set count = excluded.count",
        &[&key, count],
    )
    .await;
}

#[tokio::test]
#[ignore]
async fn team_changes_are_rate_limited() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    // The 60th change this minute runs.
    team_changes_this_minute(&t, "ann", "59").await;
    let (st, v) = call(
        &app,
        "PATCH",
        "/v1/org/teams/eng/members/bob",
        Some((&t, "ann")),
        Some(json!({ "approver": true })),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    // The 61st waits.
    team_changes_this_minute(&t, "ann", "60").await;
    let (st, v) = call(
        &app,
        "PATCH",
        "/v1/org/teams/eng/members/bob",
        Some((&t, "ann")),
        Some(json!({ "approver": false })),
    )
    .await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{v}");
    assert_eq!(v["error"]["code"], json!("rate_limited"));
}

#[tokio::test]
#[ignore]
async fn a_removal_racing_an_add_already_made_still_takes_the_team_row() {
    let s = app_store().await;
    let t = org(&s).await;
    // The add has passed its checks and written the row (not committed) when the removal starts.
    let mut add = s.begin(&t).await.unwrap();
    let eng = mandate::teams::lock(&mut add, &mandate::ids::TeamId::parse("eng").unwrap())
        .await
        .unwrap()
        .unwrap();
    let role = mandate::teams::TeamRole::Member;
    let dee = member("dee");
    assert!(
        mandate::teams::add_member(&mut add, &eng, &dee, role, false, Actor::System)
            .await
            .unwrap()
    );
    let removal = tokio::spawn({
        let (s, t) = (s.clone(), t.clone());
        async move {
            let mut tx = s.begin(&t).await.unwrap();
            mandate::identity::remove_member(&mut tx, &member("dee"), Actor::System)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    add.commit().await.unwrap();
    removal.await.unwrap();
    let mut tx = s.begin(&t).await.unwrap();
    let rows: i64 = sqlx::query_scalar(
        "select count(*) from team_members where tenant_id = $1 and member_id = 'dee'",
    )
    .bind(t.as_str())
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(rows, 0, "a removed member left a team row behind");
}

#[tokio::test]
#[ignore]
async fn adding_a_member_already_in_the_team_racing_their_removal_does_not_deadlock() {
    let s = app_store().await;
    let t = org(&s).await;
    // The add has checked Bob is still a member (its key share held) but not written its row yet
    // when the removal starts.
    let mut add = s.begin(&t).await.unwrap();
    let eng = mandate::teams::lock(&mut add, &mandate::ids::TeamId::parse("eng").unwrap())
        .await
        .unwrap()
        .unwrap();
    sqlx::query(
        "select 1 from members where tenant_id = current_setting('mandate.tenant', true) \
         and id = 'bob' for key share",
    )
    .execute(&mut *add)
    .await
    .unwrap();
    let removal = tokio::spawn({
        let (s, t) = (s.clone(), t.clone());
        async move {
            let mut tx = s.begin(&t).await?;
            mandate::identity::remove_member(&mut tx, &member("bob"), Actor::System).await?;
            tx.commit().await?;
            Ok::<_, mandate::store::StoreError>(())
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let role = mandate::teams::TeamRole::Member;
    let added =
        mandate::teams::add_member(&mut add, &eng, &member("bob"), role, false, Actor::System)
            .await;
    assert!(
        matches!(added, Ok(false)),
        "Bob is already in eng: {added:?}"
    );
    add.commit().await.unwrap();
    removal.await.unwrap().expect("the removal completes");
    let mut tx = s.begin(&t).await.unwrap();
    let rows: i64 = sqlx::query_scalar(
        "select count(*) from team_members where tenant_id = $1 and member_id = 'bob'",
    )
    .bind(t.as_str())
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(rows, 0);
}
