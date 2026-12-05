//! "Always allow" (ORY-210): a decider suggests a standing grant, an org admin confirms or
//! declines it. Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::{admin_pool, app_store};
use http::StatusCode;
use mandate::api::approvals::{Decision, decide_approval};
use mandate::channels::ChannelKind;
use mandate::ids::{AgentId, TenantId, ToolId};
use mandate::store::{self, Store};
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

const TOOL: &str = "web.submit_form";

/// Ann owns `ann-bot`; Ann and Cy are on team `eng` with `eng-bot`; Bob is in neither; Dee and
/// Eve are org admins, on no team.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", false).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cy", "Cy Ng", false).await;
    add_member(s, &t, "dee", "Dee Ko", true).await;
    add_member(s, &t, "eve", "Eve Do", true).await;
    personal_agent(s, &t, "ann-bot", "ann").await;
    team_agent(s, &t, "eng-bot", "eng", &["ann", "cy"]).await;
    t
}

async fn decide(s: &Store, t: &TenantId, approval: Uuid, by: &str, d: Decision) {
    let mut tx = s.begin(t).await.unwrap();
    let now = OffsetDateTime::now_utc();
    decide_approval(&mut tx, approval, &member(by), d, now, ChannelKind::Web)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

async fn suggest(app: &App, t: &TenantId, who: &str, approval: Uuid) -> (StatusCode, Value) {
    call(
        app,
        "POST",
        &format!("/v1/approvals/{approval}/suggest-standing"),
        Some((t, who)),
        None,
    )
    .await
}

async fn settle(app: &App, t: &TenantId, who: &str, id: &str, verb: &str) -> (StatusCode, Value) {
    call(
        app,
        "POST",
        &format!("/v1/standing-suggestions/{id}/{verb}"),
        Some((t, who)),
        None,
    )
    .await
}

/// `(principal_kind, principal_id, tool, standing, granted_by)` of every grant in the tenant.
async fn grants(t: &TenantId) -> Vec<(String, String, String, bool, String)> {
    sqlx::query_as(
        "select principal_kind, principal_id, tool, standing, granted_by from grants \
         where tenant_id = $1 order by principal_id",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap()
}

/// `agent:member:tool:decision` of every audit row that is not a tool call, in order.
async fn audit(t: &TenantId) -> Vec<String> {
    sqlx::query_scalar(
        "select concat_ws(':', agent, member, tool, decision) from audit \
         where tenant_id = $1 and decision not in ('approved', 'denied') order by id",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap()
}

async fn inbox(app: &App, t: &TenantId, who: &str, tab: &str) -> Vec<Value> {
    let (s, body) = call(
        app,
        "GET",
        &format!("/v1/inbox?tab={tab}&type=standing_suggestion"),
        Some((t, who)),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{body}");
    body["items"].as_array().unwrap().clone()
}

async fn gate_sees(s: &Store, t: &TenantId, agent: &str) -> store::GrantState {
    let mut tx = s.begin(t).await.unwrap();
    store::live_grant(
        &mut tx,
        &AgentId::parse(agent).unwrap(),
        &[],
        &ToolId::parse(TOOL).unwrap(),
        OffsetDateTime::now_utc(),
    )
    .await
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn suggesting_never_creates_a_grant_and_a_repeat_returns_the_open_one() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    // In the last 14 days Ann approved two of her agent's asks and denied one; a fourth waits.
    for (n, d) in [
        (1, Decision::Approved),
        (2, Decision::Approved),
        (3, Decision::Denied),
    ] {
        let a = ask(&s, &t, "ann-bot", "ann", json!({ "n": n })).await;
        decide(&s, &t, a, "ann", d).await;
    }
    // Older than the window, and another tool: neither counts.
    let old = ask(&s, &t, "ann-bot", "ann", json!({ "n": "old" })).await;
    decide(&s, &t, old, "ann", Decision::Approved).await;
    admin_exec(
        "update approvals set requested_at = now() - interval '15 days' where tenant_id = $1 and id = $2::uuid",
        &[t.as_str(), &old.to_string()],
    )
    .await;
    admin_exec(
        "insert into approvals (tenant_id, id, agent, tool, args, args_hash, requested_by, approved_by, approved_at, expires_at) \
         values ($1, gen_random_uuid(), 'ann-bot', 'web.read_page', '{}', '\\x00', 'ann', 'ann', now(), now() + interval '1 hour')",
        &[t.as_str()],
    )
    .await;
    let waiting = ask(&s, &t, "ann-bot", "ann", json!({ "n": 4 })).await;

    let (st, v) = suggest(&app, &t, "ann", waiting).await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    assert_eq!(v["state"], "open");
    assert_eq!(v["approval"], waiting.to_string());
    assert_eq!(
        v["grant"],
        json!({
            "principal": { "kind": "agent", "id": "ann-bot" },
            "tool": TOOL,
            "standing": true,
            "days": 90,
        })
    );
    assert_eq!(
        v["evidence"],
        json!({ "approved": 2, "asked": 4, "days": 14 })
    );
    assert_eq!(v["suggested_by"]["id"], "ann");
    assert_eq!(v["decided_by"], Value::Null);
    assert_eq!(v["granted"], Value::Null);
    let id = v["id"].as_str().unwrap().to_owned();

    // Nothing is granted until an admin confirms.
    assert!(grants(&t).await.is_empty());
    assert!(!gate_sees(&s, &t, "ann-bot").await.granted);
    // The approval itself is untouched: still Ann's to decide.
    let (st, a) = call(&app, "GET", "/v1/approvals", Some((&t, "ann")), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(a["items"][0]["id"], waiting.to_string());
    assert_eq!(a["items"][0]["state"], "pending");

    // Asking again, from this approval or another of the same agent and tool, returns the open one.
    let (st, again) = suggest(&app, &t, "ann", waiting).await;
    assert_eq!(st, StatusCode::OK, "{again}");
    assert_eq!(again["id"], id.as_str());
    let other = ask(&s, &t, "ann-bot", "ann", json!({ "n": 5 })).await;
    let (st, again) = suggest(&app, &t, "ann", other).await;
    assert_eq!(st, StatusCode::OK, "{again}");
    assert_eq!(again["id"], id.as_str());

    let created: Vec<_> = outbox(&s, &t)
        .await
        .into_iter()
        .filter(|(k, _)| k.starts_with("standing_suggestion."))
        .collect();
    assert_eq!(
        created,
        [(
            "standing_suggestion.created.v1".to_owned(),
            json!({ "suggestion": id, "approval": waiting, "agent": "ann-bot", "by": "ann" })
        )]
    );
    assert_eq!(
        audit(&t).await,
        [format!("ann-bot:ann:{TOOL}:standing_suggested")]
    );

    // Org admins see it to decide; the suggester waits on it; nobody else sees it.
    for admin in ["dee", "eve"] {
        let items = inbox(&app, &t, admin, "needs_you").await;
        assert_eq!(items.len(), 1, "{admin}");
        assert_eq!(items[0]["id"], format!("standing_suggestion:{id}"));
        assert_eq!(items[0]["agent"]["id"], "ann-bot");
        assert_eq!(items[0]["owner"]["id"], "ann");
        assert_eq!(items[0]["tool"], TOOL);
        assert_eq!(items[0]["suggestion"]["evidence"]["approved"], 2);
        assert_eq!(items[0]["suggestion"]["grant"]["days"], 90);
    }
    let fyi = inbox(&app, &t, "ann", "fyi").await;
    assert_eq!(fyi.len(), 1);
    assert_eq!(fyi[0]["id"], format!("standing_suggestion:{id}"));
    assert!(inbox(&app, &t, "ann", "needs_you").await.is_empty());
    for who in ["bob", "cy"] {
        for tab in ["needs_you", "fyi", "done"] {
            assert!(inbox(&app, &t, who, tab).await.is_empty(), "{who} {tab}");
        }
    }
    let (_, c) = call(&app, "GET", "/v1/inbox/count", Some((&t, "dee")), None).await;
    assert_eq!(c["needs_you_by_type"]["standing_suggestion"], 1);
}

#[tokio::test]
#[ignore]
async fn only_a_decider_of_the_approval_may_suggest() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let team = ask(&s, &t, "eng-bot", "ann", json!({})).await;
    // The requester never decides their own ask of a team bot, so cannot suggest from it either.
    assert_eq!(
        suggest(&app, &t, "ann", team).await.0,
        StatusCode::FORBIDDEN
    );
    // Someone the approval is hidden from, an org admin included, sees no such approval.
    assert_eq!(
        suggest(&app, &t, "bob", team).await.0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        suggest(&app, &t, "dee", team).await.0,
        StatusCode::NOT_FOUND
    );
    for bad in [Uuid::new_v4().to_string(), "nope".to_owned()] {
        let (st, _) = call(
            &app,
            "POST",
            &format!("/v1/approvals/{bad}/suggest-standing"),
            Some((&t, "cy")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{bad}");
    }
    let (st, _) = call(
        &app,
        "POST",
        &format!("/v1/approvals/{team}/suggest-standing"),
        None,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert!(
        outbox(&s, &t)
            .await
            .iter()
            .all(|(k, _)| k != "standing_suggestion.created.v1")
    );

    // A teammate who may decide it suggests the grant for the team's bot, never for the team.
    let (st, v) = suggest(&app, &t, "cy", team).await;
    assert_eq!(st, StatusCode::CREATED, "{v}");
    assert_eq!(
        v["grant"]["principal"],
        json!({ "kind": "agent", "id": "eng-bot" })
    );
    assert_eq!(
        v["evidence"],
        json!({ "approved": 0, "asked": 1, "days": 14 })
    );
    let items = inbox(&app, &t, "dee", "needs_you").await;
    assert_eq!(items[0]["team"]["id"], "eng");

    // A paused bot is no one's to decide, so no one suggests for it.
    let later = ask(&s, &t, "eng-bot", "ann", json!({ "n": 2 })).await;
    admin_exec(
        "update agents set disabled = true where tenant_id = $1 and id = 'eng-bot'",
        &[t.as_str()],
    )
    .await;
    assert_eq!(suggest(&app, &t, "cy", later).await.0, StatusCode::CONFLICT);
}

#[tokio::test]
#[ignore]
async fn confirming_creates_exactly_one_standing_grant_audited() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let a = ask(&s, &t, "ann-bot", "ann", json!({})).await;
    decide(&s, &t, a, "ann", Decision::Approved).await;
    let (_, v) = suggest(&app, &t, "ann", a).await;
    let id = v["id"].as_str().unwrap().to_owned();

    let before = OffsetDateTime::now_utc();
    let (st, v) = settle(&app, &t, "dee", &id, "confirm").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["state"], "confirmed");
    assert_eq!(v["decided_by"]["id"], "dee");
    let grant: Uuid = v["granted"].as_str().unwrap().parse().unwrap();

    assert_eq!(
        grants(&t).await,
        [(
            "agent".to_owned(),
            "ann-bot".to_owned(),
            TOOL.to_owned(),
            true,
            "dee".to_owned()
        )]
    );
    let gate = gate_sees(&s, &t, "ann-bot").await;
    assert!(gate.granted && gate.standing);
    let expires: OffsetDateTime =
        sqlx::query_scalar("select expires_at from grants where tenant_id = $1 and id = $2")
            .bind(t.as_str())
            .bind(grant)
            .fetch_one(&admin_pool().await)
            .await
            .unwrap();
    assert!(
        expires > before + Duration::days(89)
            && expires <= OffsetDateTime::now_utc() + Duration::days(90)
    );

    // Settled once: a second confirm, or a decline, by anyone finds it decided.
    assert_eq!(
        settle(&app, &t, "eve", &id, "confirm").await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(
        settle(&app, &t, "dee", &id, "decline").await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(grants(&t).await.len(), 1);

    let ours: Vec<_> = outbox(&s, &t)
        .await
        .into_iter()
        .filter(|(k, _)| k.starts_with("standing_suggestion.") || k.starts_with("grant."))
        .collect();
    assert_eq!(
        ours,
        [
            (
                "standing_suggestion.created.v1".to_owned(),
                json!({ "suggestion": id, "approval": a, "agent": "ann-bot", "by": "ann" })
            ),
            ("grant.created.v1".to_owned(), json!({ "grant": grant })),
            (
                "standing_suggestion.confirmed.v1".to_owned(),
                json!({ "suggestion": id, "grant": grant, "by": "dee" })
            ),
        ]
    );
    assert_eq!(
        audit(&t).await,
        [
            format!("ann-bot:ann:{TOOL}:standing_suggested"),
            format!("ann-bot:dee:{TOOL}:grant_created"),
            format!("ann-bot:dee:{TOOL}:standing_confirmed"),
        ]
    );

    // The admins see it done; so does the suggester: a decided suggestion waits on no one
    // (live test 5 Dec: a declined one sat in Waiting on others).
    assert!(inbox(&app, &t, "dee", "needs_you").await.is_empty());
    let done = inbox(&app, &t, "eve", "done").await;
    assert_eq!(done[0]["id"], format!("standing_suggestion:{id}"));
    assert_eq!(done[0]["resolution"]["how"], "confirmed");
    assert_eq!(
        done[0]["resolution"]["by"],
        json!({ "id": "dee", "name": "Dee Ko" })
    );
    assert_eq!(done[0]["grant"], grant.to_string());
    let mine = inbox(&app, &t, "ann", "done").await;
    assert_eq!(mine[0]["id"], format!("standing_suggestion:{id}"));
    assert_eq!(mine[0]["resolution"]["how"], "confirmed");
    assert!(inbox(&app, &t, "ann", "fyi").await.is_empty());
}

#[tokio::test]
#[ignore]
async fn only_org_admins_settle_a_suggestion_and_other_tenants_never_see_it() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let a = ask(&s, &t, "ann-bot", "ann", json!({})).await;
    let (_, v) = suggest(&app, &t, "ann", a).await;
    let id = v["id"].as_str().unwrap().to_owned();

    // The suggester and other members may not settle it.
    for who in ["ann", "bob", "cy"] {
        for verb in ["confirm", "decline"] {
            let (st, _) = settle(&app, &t, who, &id, verb).await;
            assert_eq!(st, StatusCode::FORBIDDEN, "{who} {verb}");
        }
    }
    // Another org's admin with the same id finds nothing, to settle or in their inbox.
    let other = tenant();
    add_member(&s, &other, "dee", "Dee Ko", true).await;
    for verb in ["confirm", "decline"] {
        let (st, _) = settle(&app, &other, "dee", &id, verb).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{verb}");
    }
    for tab in ["needs_you", "fyi", "done"] {
        assert!(inbox(&app, &other, "dee", tab).await.is_empty());
    }
    for bad in [Uuid::new_v4().to_string(), "nope".to_owned()] {
        assert_eq!(
            settle(&app, &t, "dee", &bad, "confirm").await.0,
            StatusCode::NOT_FOUND
        );
    }
    assert!(grants(&t).await.is_empty());

    // Declining grants nothing, and a later suggestion starts afresh.
    let (st, v) = settle(&app, &t, "dee", &id, "decline").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["state"], "declined");
    assert_eq!(v["granted"], Value::Null);
    assert!(grants(&t).await.is_empty());
    assert_eq!(
        settle(&app, &t, "eve", &id, "confirm").await.0,
        StatusCode::CONFLICT
    );
    let declined: Vec<_> = outbox(&s, &t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "standing_suggestion.declined.v1")
        .collect();
    assert_eq!(
        declined,
        [(
            "standing_suggestion.declined.v1".to_owned(),
            json!({ "suggestion": id, "by": "dee" })
        )]
    );
    assert_eq!(
        audit(&t).await,
        [
            format!("ann-bot:ann:{TOOL}:standing_suggested"),
            format!("ann-bot:dee:{TOOL}:standing_declined"),
        ]
    );
    let done = inbox(&app, &t, "ann", "done").await;
    assert_eq!(done[0]["resolution"]["how"], "declined");
    let (st, again) = suggest(&app, &t, "ann", a).await;
    assert_eq!(st, StatusCode::CREATED);
    assert_ne!(again["id"], id.as_str());

    // The table is tenant-scoped by forced row-level security.
    let (on, forced): (bool, bool) = sqlx::query_as(
        "select relrowsecurity, relforcerowsecurity from pg_class where relname = 'standing_suggestions'",
    )
    .fetch_one(&admin_pool().await)
    .await
    .unwrap();
    assert!(on && forced);
}

#[tokio::test]
#[ignore]
async fn a_grant_that_already_exists_or_can_no_longer_be_made_is_set_aside() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let a = ask(&s, &t, "eng-bot", "ann", json!({})).await;
    let (_, v) = suggest(&app, &t, "cy", a).await;
    let id = v["id"].as_str().unwrap().to_owned();
    // An admin already granted it by hand: confirming is a conflict, and the suggestion is declined.
    admin_exec(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'eng-bot', 'web.submit_form', false, now() + interval '1 hour', 'eve')",
        &[t.as_str()],
    )
    .await;
    assert_eq!(
        settle(&app, &t, "dee", &id, "confirm").await.0,
        StatusCode::CONFLICT
    );
    assert_eq!(grants(&t).await.len(), 1);
    assert!(inbox(&app, &t, "dee", "needs_you").await.is_empty());
    assert!(
        audit(&t)
            .await
            .iter()
            .any(|r| r.ends_with(":standing_declined"))
    );
    // Not stuck: the next "Always allow" makes a fresh suggestion.
    let (_, v) = suggest(&app, &t, "cy", a).await;
    let fresh = v["id"].as_str().unwrap().to_owned();
    assert_ne!(fresh, id);
    assert_eq!(v["state"], "open");
    // A removed bot can no longer be granted anything.
    admin_exec("delete from grants where tenant_id = $1", &[t.as_str()]).await;
    admin_exec(
        "update agents set disabled = true where tenant_id = $1 and id = 'eng-bot'",
        &[t.as_str()],
    )
    .await;
    assert_eq!(
        settle(&app, &t, "dee", &fresh, "confirm").await.0,
        StatusCode::CONFLICT
    );
    assert!(grants(&t).await.is_empty());
    assert!(inbox(&app, &t, "dee", "needs_you").await.is_empty());
}

#[tokio::test]
#[ignore]
async fn two_admins_confirming_at_once_make_one_grant() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let a = ask(&s, &t, "ann-bot", "ann", json!({})).await;
    let (_, v) = suggest(&app, &t, "ann", a).await;
    let id = v["id"].as_str().unwrap().to_owned();
    let (one, two) = tokio::join!(
        settle(&app, &t, "dee", &id, "confirm"),
        settle(&app, &t, "eve", &id, "confirm"),
    );
    let mut got = [one.0, two.0];
    got.sort();
    assert_eq!(got, [StatusCode::OK, StatusCode::CONFLICT]);
    assert_eq!(grants(&t).await.len(), 1);
    let confirmed = outbox(&s, &t)
        .await
        .iter()
        .filter(|(k, _)| k == "standing_suggestion.confirmed.v1")
        .count();
    assert_eq!(confirmed, 1);
}
