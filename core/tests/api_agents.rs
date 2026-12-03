//! Agent names (ORY-176): an agent without a name of its own is "Atlas", never its id; its owner,
//! or an org owner or admin, renames it. Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::app_store;
use http::StatusCode;
use mandate::ids::TenantId;
use mandate::store::Store;
use serde_json::{Value, json};

/// Owner Olu, admin Ann, members Bob and Cy. Bob's operator `bob-bot` has no name of its own;
/// Cy's `cy-bot` has the old default. Team `eng` (Bob and Cy) has `eng-bot`.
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
    personal_agent(s, &t, "bob-bot", "bob").await;
    personal_agent(s, &t, "cy-bot", "cy").await;
    admin_exec(
        "update agents set name = null where tenant_id = $1 and id = 'bob-bot'",
        &[t.as_str()],
    )
    .await;
    team_agent(s, &t, "eng-bot", "eng", &["bob", "cy"]).await;
    t
}

/// The agent's stored name, read as the superuser.
async fn stored(t: &TenantId, agent: &str) -> Option<String> {
    sqlx::query_scalar("select name from agents where tenant_id = $1 and id = $2")
        .bind(t.as_str())
        .bind(agent)
        .fetch_one(&common::admin_pool().await)
        .await
        .unwrap()
}

/// `(agent, member, tool, decision)` of the tenant's `agent.rename` audit rows, in order.
async fn renames_audited(t: &TenantId) -> Vec<(String, String, String, String)> {
    sqlx::query_as(
        "select agent, member, tool, decision from audit \
         where tenant_id = $1 and tool = 'agent.rename' order by id",
    )
    .bind(t.as_str())
    .fetch_all(&common::admin_pool().await)
    .await
    .unwrap()
}

/// The `agent.*` events in the outbox, in order.
async fn agent_events(s: &Store, t: &TenantId) -> Vec<(String, Value)> {
    outbox(s, t)
        .await
        .into_iter()
        .filter(|(k, _)| k.starts_with("agent."))
        .collect()
}

async fn rename(
    app: &App,
    t: &TenantId,
    who: &str,
    agent: &str,
    body: Value,
) -> (StatusCode, Value) {
    let uri = format!("/v1/agents/{agent}");
    call(app, "PATCH", &uri, Some((t, who)), Some(body)).await
}

#[tokio::test]
#[ignore]
async fn an_agent_without_its_own_name_is_atlas() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    for who in ["bob", "cy"] {
        let (st, v) = call(&app, "GET", "/v1/agents", Some((&t, who)), None).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        let personal = &v["items"][0];
        assert_eq!(personal["id"], json!(format!("{who}-bot")));
        // Never the id, and not the old default nobody chose.
        assert_eq!(personal["name"], json!("Atlas"), "{who}");
        // A team bot named by its team keeps its name.
        assert_eq!(v["items"][1]["name"], json!("Team bot"));
    }
    // The owner shows by their name, not their email.
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&t, "bob")), None).await;
    assert_eq!(v["items"][0]["owner"]["name"], json!("Bob Ray"));
}

#[tokio::test]
#[ignore]
async fn the_owner_renames_their_agent() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, v) = rename(
        &app,
        &t,
        "bob",
        "bob-bot",
        json!({ "name": "  Juno   Prime " }),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["id"], json!("bob-bot"));
    assert_eq!(v["name"], json!("Juno Prime"));
    assert_eq!(v["owner"]["id"], json!("bob"));
    assert_eq!(stored(&t, "bob-bot").await.as_deref(), Some("Juno Prime"));
    // The list shows it after a reload.
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&t, "bob")), None).await;
    assert_eq!(v["items"][0]["name"], json!("Juno Prime"));
    // One audit row and one event, ids only.
    assert_eq!(
        renames_audited(&t).await,
        [(
            "bob-bot".into(),
            "bob".into(),
            "agent.rename".into(),
            "agent_renamed".into()
        )]
    );
    assert_eq!(
        agent_events(&s, &t).await,
        [(
            "agent.renamed.v1".into(),
            json!({ "agent": "bob-bot", "actor": { "kind": "member", "id": "bob" } })
        )]
    );
    // The same name again changes nothing: no second row or event.
    let (st, v) = rename(&app, &t, "bob", "bob-bot", json!({ "name": "Juno Prime" })).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(renames_audited(&t).await.len(), 1);
    assert_eq!(agent_events(&s, &t).await.len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_member_cannot_rename_someone_elses_agent() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    // Another member's operator, and a bot of their own team.
    for agent in ["bob-bot", "eng-bot"] {
        let (st, _) = rename(&app, &t, "cy", agent, json!({ "name": "Mine now" })).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{agent}");
    }
    assert_eq!(stored(&t, "bob-bot").await, None);
    assert_eq!(stored(&t, "eng-bot").await.as_deref(), Some("Team bot"));
    assert!(renames_audited(&t).await.is_empty());
    assert!(agent_events(&s, &t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn org_owners_and_admins_rename_any_agent() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, v) = rename(&app, &t, "ann", "bob-bot", json!({ "name": "Juno" })).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["name"], json!("Juno"));
    let (st, v) = rename(&app, &t, "olu", "eng-bot", json!({ "name": "Eng helper" })).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["name"], json!("Eng helper"));
    assert_eq!(v["owner"], json!({ "id": "eng", "name": "eng" }));
    let events = agent_events(&s, &t).await;
    assert_eq!(
        events,
        [
            (
                "agent.renamed.v1".into(),
                json!({ "agent": "bob-bot", "actor": { "kind": "member", "id": "ann" } })
            ),
            (
                "agent.renamed.v1".into(),
                json!({ "agent": "eng-bot", "actor": { "kind": "member", "id": "olu" } })
            ),
        ]
    );
    assert_eq!(renames_audited(&t).await.len(), 2);
    // Admin rights are read now: an admin demoted in the database is a member again.
    exec(
        &s,
        &t,
        "update members set role = 'member' where tenant_id = $1 and id = 'ann'",
        &[],
    )
    .await;
    let (st, _) = rename(&app, &t, "ann", "bob-bot", json!({ "name": "Back" })).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
}

#[tokio::test]
#[ignore]
async fn rename_checks_the_name_and_the_agent() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let forty = "a".repeat(40);
    let (st, v) = rename(&app, &t, "bob", "bob-bot", json!({ "name": forty })).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    for bad in [
        json!({ "name": "" }),
        json!({ "name": "   " }),
        json!({ "name": "a".repeat(41) }),
        json!({ "name": "bell\u{7}" }),
        json!({ "name": "evil\u{202e}gnp" }),
        json!({ "name": "zero\u{200b}width" }),
        json!({ "name": 7 }),
        json!({}),
        json!({ "name": "Juno", "owner": "cy" }),
    ] {
        let (st, v) = rename(&app, &t, "bob", "bob-bot", bad.clone()).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(v["error"]["code"], json!("invalid_input"), "{bad}");
    }
    assert_eq!(stored(&t, "bob-bot").await, Some(forty));
    // A malformed id, an unknown agent and another org's agent are not found.
    let other = tenant();
    add_member(&s, &other, "dee", "Dee Ko", true).await;
    personal_agent(&s, &other, "dee-bot", "dee").await;
    for agent in ["Bad%20Id", "nobody-bot", "dee-bot"] {
        let (st, _) = rename(&app, &t, "ann", agent, json!({ "name": "Juno" })).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{agent}");
    }
    assert_eq!(
        stored(&other, "dee-bot").await.as_deref(),
        Some("Personal agent")
    );
    // Signed out is 401.
    let (st, _) = call(
        &app,
        "PATCH",
        "/v1/agents/bob-bot",
        None,
        Some(json!({ "name": "Juno" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

/// Sets `member`'s rename count for this minute and the next, so a test never straddles one.
async fn renames_this_minute(t: &TenantId, member: &str, count: &str) {
    let key = format!("agent-rename:{t}:{member}");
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
async fn renames_are_rate_limited_per_person() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    // The 20th rename this minute runs.
    renames_this_minute(&t, "bob", "19").await;
    let (st, v) = rename(&app, &t, "bob", "bob-bot", json!({ "name": "Juno" })).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    // The 21st waits.
    renames_this_minute(&t, "bob", "20").await;
    let (st, v) = rename(&app, &t, "bob", "bob-bot", json!({ "name": "Vega" })).await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{v}");
    assert_eq!(v["error"]["code"], json!("rate_limited"));
    assert_eq!(stored(&t, "bob-bot").await.as_deref(), Some("Juno"));
    // Someone else's limit is their own.
    let (st, _) = rename(&app, &t, "ann", "bob-bot", json!({ "name": "Vega" })).await;
    assert_eq!(st, StatusCode::OK);
}

/// A chat with `agent`, started by `member`, in `state`; `finished` ends it. Returns its id.
async fn chat(t: &TenantId, agent: &str, member: &str, title: &str, state: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    admin_exec(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state) \
         values ($1, $2::uuid, $3, $4, 'wrun_1', $5, $6)",
        &[t.as_str(), &id, member, agent, title, state],
    )
    .await;
    id
}

/// `(state, task)` of `agent` in the caller's `GET /v1/agents`.
async fn live(app: &App, t: &TenantId, who: &str, agent: &str) -> (Value, Value) {
    let (st, v) = call(app, "GET", "/v1/agents", Some((t, who)), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let a = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == json!(agent))
        .unwrap();
    (a["state"].clone(), a["task"].clone())
}

#[tokio::test]
#[ignore]
async fn each_agent_shows_its_live_state_and_task() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    // Nothing open: idle, no task.
    assert_eq!(
        live(&app, &t, "bob", "bob-bot").await,
        (json!("idle"), Value::Null)
    );
    // A waiting chat: waiting, with its title for its owner.
    let waits = chat(&t, "bob-bot", "bob", "Send the invoice", "waiting").await;
    assert_eq!(
        live(&app, &t, "bob", "bob-bot").await,
        (
            json!("waiting"),
            json!({ "conversation": waits, "title": "Send the invoice" })
        )
    );
    // A working chat comes first, even if older than the waiting one; idle chats never count.
    admin_exec(
        "update conversations set updated_at = now() + interval '1 minute' where id = $1::uuid",
        &[&waits],
    )
    .await;
    let works = chat(&t, "bob-bot", "bob", "Pull Q3 actuals", "working").await;
    chat(&t, "bob-bot", "bob", "Old chat", "idle").await;
    assert_eq!(
        live(&app, &t, "bob", "bob-bot").await,
        (
            json!("working"),
            json!({ "conversation": works, "title": "Pull Q3 actuals" })
        )
    );
    // A finished chat never counts.
    admin_exec(
        "update conversations set finished_at = now() where id = $1::uuid",
        &[&works],
    )
    .await;
    assert_eq!(live(&app, &t, "bob", "bob-bot").await.0, json!("waiting"));
}

#[tokio::test]
#[ignore]
async fn a_task_title_shows_only_to_those_who_may_read_the_chat() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    // Cy's private chat with the team bot: Bob sees the bot working, never what on.
    let private = chat(&t, "eng-bot", "cy", "Cy's payroll question", "working").await;
    assert_eq!(
        live(&app, &t, "bob", "eng-bot").await,
        (json!("working"), Value::Null)
    );
    assert_eq!(
        live(&app, &t, "cy", "eng-bot").await.1,
        json!({ "conversation": private, "title": "Cy's payroll question" })
    );
    // Bob's own waiting chat with the bot is his task, though Cy's working one sets the state.
    let mine = chat(&t, "eng-bot", "bob", "Bob's expenses", "waiting").await;
    assert_eq!(
        live(&app, &t, "bob", "eng-bot").await,
        (
            json!("working"),
            json!({ "conversation": mine, "title": "Bob's expenses" })
        )
    );
    admin_exec(
        "update conversations set finished_at = now() where id = $1::uuid",
        &[&mine],
    )
    .await;
    // Shared into the team, Bob reads it, so he sees the task.
    exec(
        &s,
        &t,
        "insert into conversation_shares (tenant_id, conversation, team, shared_by) \
         values ($1, $2::uuid, 'eng', 'cy')",
        &[&private],
    )
    .await;
    assert_eq!(
        live(&app, &t, "bob", "eng-bot").await.1["title"],
        json!("Cy's payroll question")
    );
    // A paused bot reads paused whatever its chats do.
    admin_exec(
        "update agents set disabled = true, disabled_reason = 'paused' \
         where tenant_id = $1 and id = 'eng-bot'",
        &[t.as_str()],
    )
    .await;
    assert_eq!(live(&app, &t, "bob", "eng-bot").await.0, json!("paused"));
}

#[tokio::test]
#[ignore]
async fn team_members_carry_their_personal_agent() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    chat(&t, "cy-bot", "cy", "Market scan", "working").await;
    admin_exec(
        "update agents set avatar = 'lunar-owl' where tenant_id = $1 and id = 'cy-bot'",
        &[t.as_str()],
    )
    .await;
    let (st, v) = call(&app, "GET", "/v1/org/teams/eng", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let member = |id: &str| {
        v["members"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["id"] == json!(id))
            .unwrap()["agent"]
            .clone()
    };
    assert_eq!(
        member("bob"),
        json!({ "id": "bob-bot", "name": "Atlas", "avatar": null, "state": "idle", "task": null })
    );
    // Bob may not read Cy's chat: Cy's agent shows working, with no task.
    assert_eq!(
        member("cy"),
        json!({ "id": "cy-bot", "name": "Atlas", "avatar": "lunar-owl", "state": "working", "task": null })
    );
    // Cy sees her own agent's task.
    let (_, v) = call(&app, "GET", "/v1/org/teams/eng", Some((&t, "cy")), None).await;
    let cy = v["members"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == json!("cy"))
        .unwrap();
    assert_eq!(cy["agent"]["task"]["title"], json!("Market scan"));
}

#[tokio::test]
#[ignore]
async fn a_state_change_is_published_once() {
    use mandate::agent_state::settle;
    use mandate::ids::AgentId;
    let s = app_store().await;
    let t = org(&s).await;
    let bot = AgentId::parse("bob-bot").unwrap();
    let settle_now = || async {
        let mut tx = s.begin(&t).await.unwrap();
        settle(&mut tx, &bot).await.unwrap();
        tx.commit().await.unwrap();
    };
    // Idle to start with: nothing to publish.
    settle_now().await;
    assert!(agent_events(&s, &t).await.is_empty());
    let id = chat(&t, "bob-bot", "bob", "Draft", "working").await;
    settle_now().await;
    settle_now().await;
    admin_exec(
        "update conversations set state = 'idle' where id = $1::uuid",
        &[&id],
    )
    .await;
    settle_now().await;
    assert_eq!(
        agent_events(&s, &t).await,
        [
            (
                "agent.state_changed.v1".into(),
                json!({ "agent": "bob-bot", "state": "working" })
            ),
            (
                "agent.state_changed.v1".into(),
                json!({ "agent": "bob-bot", "state": "idle" })
            ),
        ]
    );
}

/// `(agent, member, decision)` of the tenant's `agent.avatar` audit rows, in order.
async fn avatars_audited(t: &TenantId) -> Vec<(String, String, String)> {
    sqlx::query_as(
        "select agent, member, decision from audit \
         where tenant_id = $1 and tool = 'agent.avatar' order by id",
    )
    .bind(t.as_str())
    .fetch_all(&common::admin_pool().await)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn the_owner_picks_their_agents_character() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    // None picked yet.
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&t, "bob")), None).await;
    assert_eq!(v["items"][0]["avatar"], Value::Null);
    let (st, v) = rename(&app, &t, "bob", "bob-bot", json!({ "avatar": "lunar-owl" })).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["avatar"], json!("lunar-owl"));
    // The name is untouched, and the list shows the pick.
    assert_eq!(v["name"], json!("Atlas"));
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&t, "bob")), None).await;
    assert_eq!(v["items"][0]["avatar"], json!("lunar-owl"));
    // One audit row and one event, never which character.
    assert_eq!(
        avatars_audited(&t).await,
        [("bob-bot".into(), "bob".into(), "agent_avatar_set".into())]
    );
    assert_eq!(
        agent_events(&s, &t).await,
        [(
            "agent.updated.v1".into(),
            json!({ "agent": "bob-bot", "change": "avatar", "actor": { "kind": "member", "id": "bob" } })
        )]
    );
    // The same pick again changes nothing; a name and a pick together are one call.
    let (st, _) = rename(&app, &t, "bob", "bob-bot", json!({ "avatar": "lunar-owl" })).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(agent_events(&s, &t).await.len(), 1);
    let both = json!({ "name": "Juno", "avatar": "moon-fox" });
    let (st, v) = rename(&app, &t, "bob", "bob-bot", both).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        (&v["name"], &v["avatar"]),
        (&json!("Juno"), &json!("moon-fox"))
    );
    assert_eq!(agent_events(&s, &t).await.len(), 3);
}

#[tokio::test]
#[ignore]
async fn only_known_characters_and_only_by_who_may_rename() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    for bad in [
        json!({ "avatar": "" }),
        json!({ "avatar": "Lunar-Owl" }),
        json!({ "avatar": "../idle" }),
        json!({ "avatar": 3 }),
        json!({ "avatar": "lunar-owl", "name": "" }),
    ] {
        let (st, v) = rename(&app, &t, "bob", "bob-bot", bad.clone()).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(v["error"]["code"], json!("invalid_input"), "{bad}");
    }
    // Another member's agent and their own team's bot are not theirs to change.
    for agent in ["bob-bot", "eng-bot"] {
        let (st, _) = rename(&app, &t, "cy", agent, json!({ "avatar": "rocket" })).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{agent}");
    }
    // An admin picks for a team bot.
    let (st, v) = rename(&app, &t, "ann", "eng-bot", json!({ "avatar": "rocket" })).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["avatar"], json!("rocket"));
    assert_eq!(avatars_audited(&t).await.len(), 1);
}
