//! Activity, organization and agents routes. Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::app_store;
use http::StatusCode;
use mandate::events::Role;
use mandate::ids::{AgentId, TenantId, ToolId};
use mandate::store::{self, AuditEntry, Store};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use uuid::Uuid;

async fn audit(
    s: &Store,
    t: &TenantId,
    agent: &str,
    by: &str,
    decision: &str,
    approved: Option<(Uuid, &str)>,
) {
    let mut tx = s.begin(t).await.unwrap();
    store::audit(
        &mut tx,
        &AuditEntry {
            agent: AgentId::parse(agent).unwrap(),
            member: member(by),
            tool: ToolId::parse("web.submit_form").unwrap(),
            args_hash: [0; 32],
            decision: decision.into(),
            reason: (decision == "refuse").then(|| "no_grant".into()),
            approval_id: approved.map(|a| a.0),
            approved_by: approved.map(|a| member(a.1)),
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Ann (admin) and Bob with personal agents; Bob and Cy on team `eng` with `eng-bot`.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", true).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cy", "Cy Ng", false).await;
    personal_agent(s, &t, "ann-bot", "ann").await;
    personal_agent(s, &t, "bob-bot", "bob").await;
    team_agent(s, &t, "eng-bot", "eng", &["bob", "cy"]).await;
    t
}

fn agents_of(v: &Value) -> Vec<String> {
    v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["agent"]["id"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
#[ignore]
async fn activity_shows_my_agent_only() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let approval = Uuid::new_v4();
    audit(&s, &t, "ann-bot", "ann", "run", None).await;
    audit(&s, &t, "bob-bot", "bob", "ask", None).await;
    audit(&s, &t, "bob-bot", "bob", "run", Some((approval, "bob"))).await;
    audit(&s, &t, "eng-bot", "cy", "refuse", None).await;

    // Bob: his own agent and his team's bot, newest first; never Ann's.
    let (st, v) = call(&app, "GET", "/v1/activity", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(agents_of(&v), ["eng-bot", "bob-bot", "bob-bot"]);
    let refused = &v["items"][0];
    assert_eq!(refused["decision"], json!("refuse"));
    assert_eq!(refused["reason"], json!("no_grant"));
    assert_eq!(
        refused["member"],
        json!({ "id": "cy", "name": "Cy Ng", "email": "cy@example.com" })
    );
    assert_eq!(refused["tool"], json!("web.submit_form"));
    let run = &v["items"][1];
    assert_eq!(run["approval_id"], json!(approval.to_string()));
    assert_eq!(run["approved_by"]["name"], json!("Bob Ray"));
    assert!(run["at"].is_string() && run["id"].is_string());
    // Cy: only the team's bot. Another tenant: nothing.
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&t, "cy")), None).await;
    assert_eq!(agents_of(&v), ["eng-bot"]);
    let other = tenant();
    add_member(&s, &other, "bob", "Bob Other", false).await;
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&other, "bob")), None).await;
    assert_eq!(agents_of(&v), Vec::<String>::new());
    // Leaving the team takes the team's activity with it.
    exec(
        &s,
        &t,
        "delete from team_members where tenant_id = $1 and member_id = 'cy'",
        &[],
    )
    .await;
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&t, "cy")), None).await;
    assert_eq!(agents_of(&v), Vec::<String>::new());
    let (st, _) = call(&app, "GET", "/v1/activity", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

/// An ask by Ann's agent for approval `id`, audited as the gate does.
async fn audit_ask(s: &Store, t: &TenantId, id: Option<Uuid>) {
    let mut tx = s.begin(t).await.unwrap();
    store::audit(
        &mut tx,
        &AuditEntry {
            agent: AgentId::parse("ann-bot").unwrap(),
            member: member("ann"),
            tool: ToolId::parse("web.submit_form").unwrap(),
            args_hash: [0; 32],
            decision: "ask".into(),
            reason: None,
            approval_id: id,
            approved_by: None,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
#[ignore]
async fn activity_shows_how_each_ask_ended() {
    use mandate::api::approvals::{Decision, decide_approval};
    use time::{Duration, OffsetDateTime};
    let s = app_store().await;
    let t = org(&s).await;
    let now = OffsetDateTime::now_utc();
    let decide = |id: Uuid, d: Decision| {
        let s = s.clone();
        let t = t.clone();
        async move {
            let mut tx = s.begin(&t).await.unwrap();
            decide_approval(
                &mut tx,
                id,
                &member("ann"),
                d,
                now,
                mandate::channels::ChannelKind::Web,
            )
            .await
            .unwrap();
            tx.commit().await.unwrap();
        }
    };
    let pending = ask(&s, &t, "ann-bot", "ann", json!({ "n": 1 })).await;
    let approved = ask(&s, &t, "ann-bot", "ann", json!({ "n": 2 })).await;
    let denied = ask(&s, &t, "ann-bot", "ann", json!({ "n": 3 })).await;
    decide(approved, Decision::Approved).await;
    decide(denied, Decision::Denied).await;
    // Asked long enough ago that nobody decided in time.
    let mut tx = s.begin(&t).await.unwrap();
    let args = json!({ "n": 4 });
    let (agent, ann, tool) = (
        AgentId::parse("ann-bot").unwrap(),
        member("ann"),
        ToolId::parse("web.submit_form").unwrap(),
    );
    let ask_call = store::ApprovalCall {
        agent: &agent,
        member: &ann,
        tool: &tool,
        args: &args,
        conversation: None,
    };
    let expired = store::request_approval(&mut tx, &ask_call, now - Duration::days(1))
        .await
        .unwrap()
        .unwrap();
    tx.commit().await.unwrap();
    // Asks from before the gate recorded their approval have no outcome to show.
    audit_ask(&s, &t, None).await;
    for id in [pending, approved, denied, expired] {
        audit_ask(&s, &t, Some(id)).await;
    }
    audit(&s, &t, "ann-bot", "ann", "run", None).await;

    let (st, v) = call(
        &app(s.clone()),
        "GET",
        "/v1/activity",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let outcomes: Vec<Value> = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["outcome"].clone())
        .collect();
    assert_eq!(
        outcomes,
        [
            json!(null),
            json!("expired"),
            json!("denied"),
            json!("approved"),
            json!("pending"),
            json!(null)
        ],
        "{v}"
    );
}

/// A web conversation of `member` with `agent`, as the conversations route records one.
async fn conversation(t: &TenantId, member: &str, agent: &str) -> Uuid {
    let id = Uuid::new_v4();
    admin_exec(
        "insert into conversations (tenant_id, id, member, agent, eve_session, title, state) \
         values ($1, $2::uuid, $3, $4, 'wrun_FAKE01', 't', 'idle')",
        &[t.as_str(), &id.to_string(), member, agent],
    )
    .await;
    id
}

#[tokio::test]
#[ignore]
async fn activity_links_the_conversation_recorded_on_the_row_for_its_viewer() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let bobs = conversation(&t, "bob", "bob-bot").await;
    // An ask from Bob's conversation, then the run that spent it.
    let mut tx = s.begin(&t).await.unwrap();
    let (agent, bob, tool) = (
        AgentId::parse("bob-bot").unwrap(),
        member("bob"),
        ToolId::parse("web.submit_form").unwrap(),
    );
    let args = json!({ "n": 1 });
    let ask_call = store::ApprovalCall {
        agent: &agent,
        member: &bob,
        tool: &tool,
        args: &args,
        conversation: Some(bobs),
    };
    let approval = store::request_approval(&mut tx, &ask_call, time::OffsetDateTime::now_utc())
        .await
        .unwrap()
        .unwrap();
    tx.commit().await.unwrap();
    audit(&s, &t, "bob-bot", "bob", "ask", None).await;
    // The audit is append-only for the app role.
    admin_exec(
        "update audit set approval_id = $2::uuid where tenant_id = $1 and decision = 'ask'",
        &[t.as_str(), &approval.to_string()],
    )
    .await;
    audit(&s, &t, "bob-bot", "bob", "run", Some((approval, "bob"))).await;
    // A scheduled run's call: its run names the conversation the core opened for it.
    let ran = conversation(&t, "bob", "bob-bot").await;
    let (schedule, run) = (Uuid::new_v4(), Uuid::new_v4());
    admin_exec(
        "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
         target, run_mode, state) values ($1, $2::uuid, 'bob-bot', 'bob', 't', 'p', '0 9 * * *', \
         'UTC', 'web', 'read_only', 'active')",
        &[t.as_str(), &schedule.to_string()],
    )
    .await;
    admin_exec(
        "insert into schedule_runs (tenant_id, id, schedule, scheduled_for, outcome, conversation) \
         values ($1, $2::uuid, $3::uuid, now(), 'started', $4::uuid)",
        &[
            t.as_str(),
            &run.to_string(),
            &schedule.to_string(),
            &ran.to_string(),
        ],
    )
    .await;
    let mut tx = s.begin(&t).await.unwrap();
    store::audit_as(
        &mut tx,
        &AuditEntry {
            agent: agent.clone(),
            member: bob.clone(),
            tool: tool.clone(),
            args_hash: [0; 32],
            decision: "run".into(),
            reason: None,
            approval_id: None,
            approved_by: None,
        },
        None,
        Some(run),
        None,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    // A call from no conversation.
    audit(&s, &t, "bob-bot", "bob", "run", None).await;
    let convs = |v: &Value| -> Vec<Value> {
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["conversation"].clone())
            .collect()
    };

    // These rows predate `audit.conversation`: a row links only the chat recorded on it, never
    // its approval's or run's (ORY-223).
    let (st, v) = call(&app, "GET", "/v1/activity", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(convs(&v), vec![Value::Null; 4], "{v}");
    // Once filled as 0061 fills them, each links its approval's or run's chat. Only this tenant:
    // `backfill()` visits every tenant, which would race the backfill test.
    admin_exec(
        "update audit u set conversation = coalesce(a.conversation::uuid, sr.conversation) \
         from audit o \
         left join approvals a on a.tenant_id = o.tenant_id and a.id = o.approval_id \
         left join schedule_runs sr on sr.tenant_id = o.tenant_id and sr.id = o.run \
         where u.tenant_id = $1 and o.tenant_id = u.tenant_id and o.id = u.id",
        &[t.as_str()],
    )
    .await;
    let (st, v) = call(&app, "GET", "/v1/activity", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let (bobs, ran) = (json!(bobs.to_string()), json!(ran.to_string()));
    assert_eq!(
        convs(&v),
        [json!(null), ran, bobs.clone(), bobs.clone()],
        "{v}"
    );
    // Ann (an admin) sees the rows but not a link into a conversation she can't open.
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&t, "ann")), None).await;
    assert_eq!(convs(&v), vec![Value::Null; 4], "{v}");
    // Taking part in the conversation (a turn of hers in it) is enough.
    admin_exec(
        "insert into conversation_turns (tenant_id, conversation, turn_id, principal_kind, member) \
         select tenant_id, conversation::uuid, 'turn_1', 'member', 'ann' from approvals \
         where tenant_id = $1",
        &[t.as_str()],
    )
    .await;
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&t, "ann")), None).await;
    assert_eq!(
        convs(&v),
        [json!(null), json!(null), bobs.clone(), bobs],
        "{v}"
    );
}

/// A call `agent` ran for `by` in `conversation`, audited as the gate records one.
async fn audit_in_chat(s: &Store, t: &TenantId, agent: &str, by: &str, conversation: Uuid) {
    let mut tx = s.begin(t).await.unwrap();
    store::audit_as(
        &mut tx,
        &AuditEntry {
            agent: AgentId::parse(agent).unwrap(),
            member: member(by),
            tool: ToolId::parse("docs.read").unwrap(),
            args_hash: [0; 32],
            decision: "run".into(),
            reason: None,
            approval_id: None,
            approved_by: None,
        },
        None,
        None,
        Some(conversation),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
#[ignore]
async fn team_activity_shows_its_bots_and_its_shared_chats() {
    let s = app_store().await;
    let t = org(&s).await;
    add_member(&s, &t, "dee", "Dee Ox", false).await;
    team_agent(&s, &t, "ops-bot", "ops", &["dee"]).await;
    let app = app(s.clone());
    let (shared, private) = (
        conversation(&t, "bob", "bob-bot").await,
        conversation(&t, "bob", "bob-bot").await,
    );
    admin_exec(
        "insert into conversation_shares (tenant_id, conversation, team, shared_by) \
         values ($1, $2::uuid, 'eng', 'bob')",
        &[t.as_str(), &shared.to_string()],
    )
    .await;
    audit(&s, &t, "eng-bot", "cy", "refuse", None).await;
    audit(&s, &t, "ops-bot", "dee", "run", None).await;
    // Bob's own agent: outside any chat, in a chat he kept, then in the chat he shared into eng.
    audit(&s, &t, "bob-bot", "bob", "run", None).await;
    audit_in_chat(&s, &t, "bob-bot", "bob", private).await;
    audit_in_chat(&s, &t, "bob-bot", "bob", shared).await;
    let get = |who: &'static str, team: &'static str, cursor: Option<String>| {
        let q = cursor.map_or(String::new(), |c| format!("&cursor={c}"));
        let path = format!("/v1/activity?team={team}{q}");
        let (app, t) = (&app, &t);
        async move { call(app, "GET", &path, Some((t, who)), None).await }
    };
    let link = |v: &Value| -> Vec<Value> {
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["conversation"].clone())
            .collect()
    };

    // Cy (on the team): the team's bot and the shared chat's call, never Bob's other calls or
    // another team's bot; the shared chat is hers to open.
    let (st, v) = get("cy", "eng", None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(agents_of(&v), ["bob-bot", "eng-bot"], "{v}");
    assert_eq!(link(&v), [json!(shared.to_string()), json!(null)]);
    assert_eq!(v["items"][1]["reason"], json!("no_grant"));
    assert_eq!(v["next"], json!(null));
    // Paged like `/v1/activity`.
    let first = v["items"][0]["id"].as_str().unwrap().to_owned();
    let (_, v) = get("cy", "eng", Some(first)).await;
    assert_eq!(agents_of(&v), ["eng-bot"]);
    // Ann (an org admin, not on the team) sees the same rows, but no link into Bob's chat.
    let (st, v) = get("ann", "eng", None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(agents_of(&v), ["bob-bot", "eng-bot"]);
    assert_eq!(link(&v), [json!(null), json!(null)]);
    // Dee isn't on eng; Cy isn't on ops; nobody's team is not found.
    for (who, team) in [
        ("dee", "eng"),
        ("cy", "ops"),
        ("cy", "nope"),
        ("cy", "a%20b"),
    ] {
        let (st, _) = get(who, team, None).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{who} {team}");
    }
    // Another tenant's eng is its own: none of this tenant's rows.
    let other = tenant();
    add_member(&s, &other, "bob", "Bob Other", false).await;
    team_agent(&s, &other, "eng-bot", "eng", &["bob"]).await;
    let (st, v) = call(
        &app,
        "GET",
        "/v1/activity?team=eng",
        Some((&other, "bob")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(agents_of(&v), Vec::<String>::new());
    // Unshared, the chat's calls drop out at once.
    exec(
        &s,
        &t,
        "delete from conversation_shares where tenant_id = $1 and team = 'eng'",
        &[],
    )
    .await;
    let (_, v) = get("cy", "eng", None).await;
    assert_eq!(agents_of(&v), ["eng-bot"]);
    // Leaving the team ends it at once.
    exec(
        &s,
        &t,
        "delete from team_members where tenant_id = $1 and member_id = 'cy'",
        &[],
    )
    .await;
    let (st, _) = get("cy", "eng", None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = call(&app, "GET", "/v1/activity?team=eng", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

/// Live test 5 Dec: Team Activity stayed "Nothing yet" after a bot was added. A team's feed shows
/// its bots' changes (who added, renamed, paused or removed one); no other feed does.
#[tokio::test]
#[ignore]
async fn team_activity_shows_its_bots_changes_only_there() {
    let s = app_store().await;
    let t = org(&s).await;
    add_member(&s, &t, "dee", "Dee Ox", false).await;
    team_agent(&s, &t, "ops-bot", "ops", &["dee"]).await;
    let app = app(s.clone());
    audit(&s, &t, "eng-bot", "ann", "agent_created", None).await;
    audit(&s, &t, "eng-bot", "ann", "agent_paused", None).await;
    audit(&s, &t, "ops-bot", "ann", "agent_created", None).await;
    // Other non-call rows (a grant change) stay out of every feed.
    audit(&s, &t, "eng-bot", "ann", "grant_created", None).await;
    let (st, v) = call(&app, "GET", "/v1/activity?team=eng", Some((&t, "cy")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let decisions: Vec<&str> = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["decision"].as_str().unwrap())
        .collect();
    assert_eq!(decisions, ["agent_paused", "agent_created"], "{v}");
    assert_eq!(agents_of(&v), ["eng-bot", "eng-bot"]);
    assert_eq!(v["items"][0]["member"]["id"], "ann");
    // The org-wide feed, even an admin's, stays what agents did.
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&t, "ann")), None).await;
    assert_eq!(agents_of(&v), Vec::<String>::new(), "{v}");
}

#[tokio::test]
#[ignore]
async fn team_activity_finds_its_rows_by_index() {
    app_store().await;
    let pool = common::admin_pool().await;
    // A team's chats, and its bots (ORY-222). Built concurrently (a no-transaction migration), so
    // check each finished valid.
    for (name, cols) in [
        ("audit_conversation", "(tenant_id, conversation)"),
        ("audit_agent", "(tenant_id, agent)"),
    ] {
        let (def, valid): (String, bool) = sqlx::query_as(
            "select pg_get_indexdef(i.indexrelid), i.indisvalid from pg_index i \
             join pg_class c on c.oid = i.indexrelid where c.relname = $1",
        )
        .bind(name)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(valid, "{name}");
        assert_eq!(
            def.split_once(" USING ").unwrap().1,
            format!("btree {cols}")
        );
    }
}

/// Runs migration 0061 again, as on RDS: as a role the tenant policy binds, not a superuser, and
/// one that may change only `audit.conversation`.
async fn backfill() {
    use sqlx::Connection;
    let url = std::env::var("DATABASE_URL").unwrap();
    let mut c = sqlx::PgConnection::connect(&url).await.unwrap();
    sqlx::raw_sql(
        "begin; select pg_advisory_xact_lock(4242); \
         do $$ begin if not exists (select from pg_roles where rolname = 'mandate_migrate_test') \
         then create role mandate_migrate_test; end if; end $$; \
         grant select, update (conversation) on audit to mandate_migrate_test; \
         grant select on approvals, schedule_runs, tenants to mandate_migrate_test; commit;",
    )
    .execute(&mut c)
    .await
    .unwrap();
    sqlx::raw_sql("set role mandate_migrate_test")
        .execute(&mut c)
        .await
        .unwrap();
    // Alone, as sqlx runs a no-transaction migration, so it may commit between batches.
    sqlx::raw_sql(include_str!(
        "../migrations/0061_audit_conversation_backfill.sql"
    ))
    .execute(&mut c)
    .await
    .unwrap();
}

/// An ask in `conversation` (or in none), approved by `by`: its approval names the conversation.
async fn approval_in(s: &Store, t: &TenantId, by: &str, conversation: Option<Uuid>) -> Uuid {
    let mut tx = s.begin(t).await.unwrap();
    let (agent, who, tool) = (
        AgentId::parse("bob-bot").unwrap(),
        member(by),
        ToolId::parse("web.submit_form").unwrap(),
    );
    let args = json!({ "n": Uuid::new_v4().to_string() });
    let ask = store::ApprovalCall {
        agent: &agent,
        member: &who,
        tool: &tool,
        args: &args,
        conversation,
    };
    let id = store::request_approval(&mut tx, &ask, time::OffsetDateTime::now_utc())
        .await
        .unwrap()
        .unwrap();
    tx.commit().await.unwrap();
    id
}

#[tokio::test]
#[ignore]
async fn team_activity_finds_older_rows_once_filled_from_their_approval_or_run() {
    let s = app_store().await;
    let t = org(&s).await;
    // The backfill visits the tenants listed here, as every real tenant is.
    admin_exec(
        "insert into tenants (id, workos_org_id) values ($1, $1)",
        &[t.as_str()],
    )
    .await;
    let app = app(s.clone());
    let shared = conversation(&t, "bob", "bob-bot").await;
    admin_exec(
        "insert into conversation_shares (tenant_id, conversation, team, shared_by) \
         values ($1, $2::uuid, 'eng', 'bob')",
        &[t.as_str(), &shared.to_string()],
    )
    .await;
    // Rows from before `audit.conversation`: the approval they spent names the shared chat.
    let approval = approval_in(&s, &t, "bob", Some(shared)).await;
    audit(&s, &t, "bob-bot", "bob", "run", Some((approval, "bob"))).await;
    // One whose approval names a chat shared into another team (ops) is that team's, not eng's.
    team_agent(&s, &t, "ops-bot", "ops", &["bob"]).await;
    let elsewhere = conversation(&t, "bob", "bob-bot").await;
    admin_exec(
        "insert into conversation_shares (tenant_id, conversation, team, shared_by) \
         values ($1, $2::uuid, 'ops', 'bob')",
        &[t.as_str(), &elsewhere.to_string()],
    )
    .await;
    let theirs = approval_in(&s, &t, "bob", Some(elsewhere)).await;
    audit(&s, &t, "bob-bot", "bob", "run", Some((theirs, "bob"))).await;
    // An approval from before conversations holds an opaque reference, not a chat id.
    let opaque = approval_in(&s, &t, "bob", None).await;
    admin_exec(
        "update approvals set conversation = 'thread-1' where tenant_id = $1 and id = $2::uuid",
        &[t.as_str(), &opaque.to_string()],
    )
    .await;
    audit(&s, &t, "bob-bot", "bob", "run", Some((opaque, "bob"))).await;
    // A scheduled run's call: its run names the shared chat.
    let (schedule, run) = (Uuid::new_v4(), Uuid::new_v4());
    admin_exec(
        "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
         target, run_mode, state) values ($1, $2::uuid, 'bob-bot', 'bob', 't', 'p', '0 9 * * *', \
         'UTC', 'web', 'read_only', 'active')",
        &[t.as_str(), &schedule.to_string()],
    )
    .await;
    admin_exec(
        "insert into schedule_runs (tenant_id, id, schedule, scheduled_for, outcome, conversation) \
         values ($1, $2::uuid, $3::uuid, now(), 'started', $4::uuid)",
        &[
            t.as_str(),
            &run.to_string(),
            &schedule.to_string(),
            &shared.to_string(),
        ],
    )
    .await;
    let mut tx = s.begin(&t).await.unwrap();
    store::audit_as(
        &mut tx,
        &AuditEntry {
            agent: AgentId::parse("bob-bot").unwrap(),
            member: member("bob"),
            tool: ToolId::parse("docs.read").unwrap(),
            args_hash: [0; 32],
            decision: "run".into(),
            reason: None,
            approval_id: None,
            approved_by: None,
        },
        None,
        Some(run),
        None,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    // Bob's call outside any chat stays his.
    audit(&s, &t, "bob-bot", "bob", "run", None).await;
    // An approval's decision row is no call: it keeps no chat.
    audit(&s, &t, "bob-bot", "bob", "approve", Some((approval, "bob"))).await;

    // Each row gets the chat its approval or run names, the opaque reference none; a rerun (a
    // migrate retried after a failure) changes nothing.
    let filled = || async {
        let mut tx = s.begin(&t).await.unwrap();
        let rows: Vec<(String, Option<Uuid>)> =
            sqlx::query_as("select decision, conversation from audit order by id")
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        rows
    };
    let row = |d: &str, c: Option<Uuid>| (d.to_owned(), c);
    let want = [
        row("run", Some(shared)),
        row("run", Some(elsewhere)),
        row("run", None),
        row("run", Some(shared)),
        row("run", None),
        row("approve", None),
    ];
    assert!(filled().await.iter().all(|(_, c)| c.is_none()));
    backfill().await;
    assert_eq!(filled().await, want);
    backfill().await;
    assert_eq!(filled().await, want);
    let (shared, elsewhere) = (json!(shared.to_string()), json!(elsewhere.to_string()));
    let rows = |v: &Value| -> Vec<(Value, Value)> {
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| (i["started_by"].clone(), i["conversation"].clone()))
            .collect()
    };

    // Cy (on eng) sees the run's call and the approved call, each linking the shared chat; the
    // opaque approval's call matches no chat, and the one for ops's chat stays hidden.
    let (st, v) = call(&app, "GET", "/v1/activity?team=eng", Some((&t, "cy")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        rows(&v),
        [
            (json!("schedule"), shared.clone()),
            (json!(null), shared.clone())
        ],
        "{v}"
    );
    // That call is ops's: its approval's chat finds it there.
    let (st, v) = call(
        &app,
        "GET",
        "/v1/activity?team=ops",
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(rows(&v), [(json!(null), elsewhere.clone())], "{v}");
    // Bob's own feed reads the opaque approval's call as made in no conversation.
    let (st, v) = call(&app, "GET", "/v1/activity", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        rows(&v),
        [
            (json!(null), json!(null)),
            (json!("schedule"), shared.clone()),
            (json!(null), json!(null)),
            (json!(null), elsewhere),
            (json!(null), shared)
        ],
        "{v}"
    );
}

#[tokio::test]
#[ignore]
async fn admin_sees_all_activity() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    for i in 0..55 {
        let agent = ["ann-bot", "bob-bot", "eng-bot"][i % 3];
        audit(&s, &t, agent, "bob", "run", None).await;
    }
    let (_, p1) = call(&app, "GET", "/v1/activity", Some((&t, "ann")), None).await;
    assert_eq!(agents_of(&p1).len(), 50);
    let next = p1["next"].as_str().unwrap();
    let (_, p2) = call(
        &app,
        "GET",
        &format!("/v1/activity?cursor={next}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(agents_of(&p2).len(), 5);
    assert_eq!(p2["next"], json!(null));
    let all: Vec<String> = [agents_of(&p1), agents_of(&p2)].concat();
    assert!(all.contains(&"bob-bot".into()) && all.contains(&"eng-bot".into()));
    // Admin is read now: revoked, Ann sees only her own agent.
    exec(
        &s,
        &t,
        "update members set role = 'member' where tenant_id = $1 and id = 'ann'",
        &[],
    )
    .await;
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&t, "ann")), None).await;
    assert!(agents_of(&v).iter().all(|a| a == "ann-bot"));
    for q in ["?cursor=abc", "?cursor=-1", "?x=1"] {
        let (st, _) = call(
            &app,
            "GET",
            &format!("/v1/activity{q}"),
            Some((&t, "ann")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{q}");
    }
}

#[tokio::test]
#[ignore]
async fn own_activity_shows_only_the_viewers_agents_and_teams_bots() {
    let s = app_store().await;
    let t = org(&s).await;
    add_member(&s, &t, "dee", "Dee Ox", false).await;
    personal_agent(&s, &t, "dee-bot", "dee").await;
    team_agent(&s, &t, "ops-bot", "ops", &["dee"]).await;
    let app = app(s.clone());
    // Bob is busy; Cy's team bot and Dee did little. Rows only: the plan is in ORY-224's PR.
    audit(&s, &t, "dee-bot", "dee", "run", None).await;
    audit(&s, &t, "ops-bot", "dee", "ask", None).await;
    for i in 0..60 {
        audit(&s, &t, "bob-bot", "bob", "run", None).await;
        if i % 20 == 0 {
            audit(&s, &t, "eng-bot", "cy", "refuse", None).await;
        }
    }
    audit(&s, &t, "ann-bot", "ann", "run", None).await;
    // An agent deleted since: its rows are no member's any more.
    team_agent(&s, &t, "old-bot", "old", &["cy"]).await;
    audit(&s, &t, "old-bot", "cy", "run", None).await;
    admin_exec(
        "delete from agents where tenant_id = $1 and id = 'old-bot'",
        &[t.as_str()],
    )
    .await;
    let all = |who: &'static str| {
        let (app, t) = (&app, &t);
        async move {
            let (mut path, mut seen) = ("/v1/activity".to_owned(), Vec::new());
            loop {
                let (st, v) = call(app, "GET", &path, Some((t, who)), None).await;
                assert_eq!(st, StatusCode::OK, "{v}");
                seen.extend(agents_of(&v));
                match v["next"].as_str() {
                    Some(next) => path = format!("/v1/activity?cursor={next}"),
                    None => return seen,
                }
            }
        }
    };
    let count = |seen: &[String], agent: &str| seen.iter().filter(|a| *a == agent).count();

    // Cy: her team's bot only, never her teammate Bob's own agent, Ann's or Dee's.
    assert_eq!(all("cy").await, ["eng-bot", "eng-bot", "eng-bot"]);
    // Dee: her own agent and her team's bot, nothing of Bob's, Cy's or Ann's.
    assert_eq!(all("dee").await, ["ops-bot", "dee-bot"]);
    // Bob, over two pages: his agent and his team's bot, never Ann's or Dee's.
    let bob = all("bob").await;
    assert_eq!(bob.len(), 63);
    assert_eq!((count(&bob, "bob-bot"), count(&bob, "eng-bot")), (60, 3));
    // Ann (an org admin): every row, the deleted agent's too.
    let ann = all("ann").await;
    assert_eq!(ann.len(), 67);
    assert_eq!(&ann[..2], ["old-bot", "ann-bot"]);
}

fn ids(v: &Value) -> Vec<String> {
    v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
#[ignore]
async fn members_search_and_paging() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, v) = call(&app, "GET", "/v1/org/members", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(ids(&v), ["ann", "bob", "cy"]);
    let ann = &v["items"][0];
    assert!(ann["joined_at"].is_string(), "{ann}");
    assert_eq!(
        ann,
        &json!({
            "id": "ann", "name": "Ann Lee", "email": "ann@example.com", "role": "admin",
            "joined_at": ann["joined_at"], "directory": false, "can_remove": false
        })
    );
    assert_eq!(v["items"][1]["role"], json!("member"));
    // Search by name or email, case-insensitive; LIKE wildcards are literal.
    for (q, want) in [
        ("lee", vec!["ann"]),
        ("BOB%40", vec!["bob"]),
        ("cy@", vec!["cy"]),
        ("%25", vec![]),
        ("_", vec![]),
    ] {
        let (_, v) = call(
            &app,
            "GET",
            &format!("/v1/org/members?q={q}"),
            Some((&t, "bob")),
            None,
        )
        .await;
        assert_eq!(ids(&v), want, "{q}");
    }
    let (_, v) = call(
        &app,
        "GET",
        "/v1/org/members?q=bob%40example",
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(ids(&v), ["bob"]);
    // Paging: 60 members come back as 50 then 10, in id order.
    for i in 0..57 {
        add_member(&s, &t, &format!("m{i:02}"), "Someone", false).await;
    }
    let (_, p1) = call(&app, "GET", "/v1/org/members", Some((&t, "bob")), None).await;
    assert_eq!(ids(&p1).len(), 50);
    let next = p1["next"].as_str().unwrap();
    let (_, p2) = call(
        &app,
        "GET",
        &format!("/v1/org/members?cursor={next}"),
        Some((&t, "bob")),
        None,
    )
    .await;
    assert_eq!(ids(&p2).len(), 10);
    assert_eq!(p2["next"], json!(null));
    // Another tenant's members are not listed; a bad cursor or an overlong query is 400.
    let other = tenant();
    add_member(&s, &other, "bob", "Bob Other", false).await;
    let (_, v) = call(&app, "GET", "/v1/org/members", Some((&other, "bob")), None).await;
    assert_eq!(ids(&v), ["bob"]);
    for q in ["?cursor=NOT%20AN%20ID", &format!("?q={}", "a".repeat(101))] {
        let (st, _) = call(
            &app,
            "GET",
            &format!("/v1/org/members{q}"),
            Some((&t, "bob")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{q}");
    }
}

#[tokio::test]
#[ignore]
async fn agents_list_shows_my_operator() {
    let s = app_store().await;
    let t = org(&s).await;
    let app = app(s.clone());
    let (st, v) = call(&app, "GET", "/v1/agents", Some((&t, "bob")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(
        v["items"],
        json!([
            {
                "id": "bob-bot", "name": "Atlas", "kind": "personal", "enabled": true,
                "owner": { "id": "bob", "name": "Bob Ray", "email": "bob@example.com" },
                "description": null, "paused": false, "avatar": null, "state": "idle", "task": null
            },
            {
                "id": "eng-bot", "name": "Team bot", "kind": "team", "enabled": true,
                "owner": { "id": "eng", "name": "eng" },
                "description": null, "paused": false, "avatar": null, "state": "idle", "task": null
            },
        ])
    );
    // Ann is admin but sees only agents she may use: her own.
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&t, "ann")), None).await;
    assert_eq!(ids(&v), ["ann-bot"]);
    // A disabled operator is listed as disabled.
    exec(
        &s,
        &t,
        "update agents set disabled = true where tenant_id = $1 and id = 'ann-bot'",
        &[],
    )
    .await;
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&t, "ann")), None).await;
    assert_eq!(v["items"][0]["enabled"], json!(false));
    let other = tenant();
    add_member(&s, &other, "bob", "Bob Other", false).await;
    let (_, v) = call(&app, "GET", "/v1/agents", Some((&other, "bob")), None).await;
    assert_eq!(v["items"], json!([]));
}

/// Owner Oli, admin Ada and member Max, each linked to WorkOS user `user_<id>` with a membership
/// in the tenant's WorkOS org; member Neo is in the directory but never signed in (no link).
async fn roles_org(s: &Store) -> (TenantId, String, Arc<Roles>, App) {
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
        ("neo", "Neo New", "member"),
    ] {
        add_member(s, &t, id, name, false).await;
        exec(
            s,
            &t,
            "update members set role = $3 where tenant_id = $1 and id = $2",
            &[id, role],
        )
        .await;
    }
    for id in ["oli", "ada", "max"] {
        exec(
            s,
            &t,
            "update members set workos_user_id = 'user_' || $2 where tenant_id = $1 and id = $2",
            &[id],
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

async fn set_role(
    app: &App,
    t: &TenantId,
    by: &str,
    target: &str,
    role: &str,
) -> (StatusCode, Value) {
    call(
        app,
        "PATCH",
        &format!("/v1/org/members/{target}/role"),
        Some((t, by)),
        Some(json!({ "role": role })),
    )
    .await
}

async fn role_of(s: &Store, t: &TenantId, id: &str) -> String {
    let mut tx = s.begin(t).await.unwrap();
    let r: String = sqlx::query_scalar(
        "select role from members where tenant_id = current_setting('mandate.tenant', true) and id = $1",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    r
}

/// The `member.role_changed.v1` events in the tenant's outbox, in order.
async fn role_events(s: &Store, t: &TenantId) -> Vec<Value> {
    outbox(s, t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "member.role_changed.v1")
        .map(|(_, d)| d)
        .collect()
}

#[tokio::test]
#[ignore]
async fn owner_sets_any_role() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    let (st, v) = set_role(&app, &t, "oli", "max", "admin").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    // The same shape as one member of `GET /v1/org/members`.
    assert_eq!(
        v,
        json!({ "id": "max", "name": "Max Member", "email": "max@example.com", "role": "admin" })
    );
    let (st, v) = set_role(&app, &t, "oli", "max", "owner").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["role"], json!("owner"));
    assert_eq!(role_of(&s, &t, "max").await, "owner");
    // WorkOS first, for exactly this user in exactly this org.
    assert_eq!(
        roles.calls(),
        [
            ("user_max".to_owned(), org.clone(), Role::Admin),
            ("user_max".to_owned(), org.clone(), Role::Owner),
        ]
    );
    // Each change names who made it.
    assert_eq!(
        role_events(&s, &t).await,
        [
            json!({ "member": "max", "role": "admin", "actor": { "kind": "member", "id": "oli" } }),
            json!({ "member": "max", "role": "owner", "actor": { "kind": "member", "id": "oli" } }),
        ]
    );
    // An owner may demote an admin, and the list shows the role.
    let (st, _) = set_role(&app, &t, "oli", "ada", "member").await;
    assert_eq!(st, StatusCode::OK);
    let (_, v) = call(&app, "GET", "/v1/org/members", Some((&t, "max")), None).await;
    let listed: Vec<(String, String)> = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["id"].as_str().unwrap().to_owned(),
                i["role"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    assert_eq!(
        listed,
        [
            ("ada".to_owned(), "member".to_owned()),
            ("max".to_owned(), "owner".to_owned()),
            ("neo".to_owned(), "member".to_owned()),
            ("oli".to_owned(), "owner".to_owned()),
        ]
    );
}

#[tokio::test]
#[ignore]
async fn admin_moves_people_between_member_and_admin_only() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    let (st, v) = set_role(&app, &t, "ada", "max", "admin").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(role_of(&s, &t, "max").await, "admin");
    let (st, v) = set_role(&app, &t, "ada", "max", "member").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(role_of(&s, &t, "max").await, "member");
    assert_eq!(roles.calls().len(), 2);
    // Not an owner's role, not granting owner (to anyone, herself included).
    for (target, role) in [
        ("oli", "admin"),
        ("oli", "member"),
        ("oli", "owner"),
        ("max", "owner"),
        ("ada", "owner"),
    ] {
        let (st, v) = set_role(&app, &t, "ada", target, role).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{target} {role}: {v}");
        assert_eq!(v["error"]["code"], json!("forbidden"));
    }
    assert_eq!(role_of(&s, &t, "oli").await, "owner");
    assert_eq!(role_of(&s, &t, "max").await, "member");
    assert_eq!(roles.calls().len(), 2);
    assert_eq!(role_events(&s, &t).await.len(), 2);
}

#[tokio::test]
#[ignore]
async fn member_may_not_set_roles() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    for (target, role) in [
        ("neo", "admin"),
        ("max", "admin"),
        ("max", "member"),
        ("nobody", "admin"),
    ] {
        let (st, _) = set_role(&app, &t, "max", target, role).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{target} {role}");
    }
    // The role is read now, not from the session: demoted, Ada can no longer do it.
    exec(
        &s,
        &t,
        "update members set role = 'member' where tenant_id = $1 and id = 'ada'",
        &[],
    )
    .await;
    let (st, _) = set_role(&app, &t, "ada", "max", "admin").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert!(roles.calls().is_empty());
    assert!(role_events(&s, &t).await.is_empty());
    let (st, _) = call(
        &app,
        "PATCH",
        "/v1/org/members/max/role",
        None,
        Some(json!({ "role": "admin" })),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
#[ignore]
async fn the_last_owner_stays_owner() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    for role in ["admin", "member"] {
        let (st, v) = set_role(&app, &t, "oli", "oli", role).await;
        assert_eq!(st, StatusCode::CONFLICT, "{v}");
        assert_eq!(v["error"]["code"], json!("conflict"));
    }
    assert_eq!(role_of(&s, &t, "oli").await, "owner");
    assert!(roles.calls().is_empty());
    // With two owners, either may be demoted; then the one left stays.
    let (st, _) = set_role(&app, &t, "oli", "max", "owner").await;
    assert_eq!(st, StatusCode::OK);
    let (st, v) = set_role(&app, &t, "max", "oli", "admin").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(role_of(&s, &t, "oli").await, "admin");
    let (st, _) = set_role(&app, &t, "max", "max", "member").await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(role_of(&s, &t, "max").await, "owner");
    // A member of another tenant who happens to be an owner does not count.
    let other = tenant();
    add_member(&s, &other, "zed", "Zed Other", false).await;
    exec(
        &s,
        &other,
        "update members set role = 'owner' where tenant_id = $1 and id = 'zed'",
        &[],
    )
    .await;
    let (st, _) = set_role(&app, &t, "max", "max", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(role_events(&s, &t).await.len(), 2);
}

#[tokio::test]
#[ignore]
async fn concurrent_demotions_keep_an_owner() {
    use mandate::api::auth::AuthProvider;
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    let (st, _) = set_role(&app, &t, "oli", "max", "owner").await;
    assert_eq!(st, StatusCode::OK);
    // Each demotes the other while WorkOS is slow: both would pass if their checks overlapped.
    // Serialized, the loser finds the lock busy (409), itself demoted (403) or the target the
    // last owner (409).
    roles.delay_ms.store(300, Ordering::SeqCst);
    let (a, b) = tokio::join!(
        set_role(&app, &t, "oli", "max", "admin"),
        set_role(&app, &t, "max", "oli", "admin"),
    );
    let ok = [a.0, b.0].iter().filter(|s| **s == StatusCode::OK).count();
    assert_eq!(ok, 1, "{a:?} {b:?}");
    assert!(
        [a.0, b.0]
            .iter()
            .all(|s| [StatusCode::OK, StatusCode::FORBIDDEN, StatusCode::CONFLICT].contains(s)),
        "{a:?} {b:?}"
    );
    let owners = [role_of(&s, &t, "oli").await, role_of(&s, &t, "max").await];
    assert_eq!(
        owners.iter().filter(|r| *r == "owner").count(),
        1,
        "{owners:?}"
    );
    assert_eq!(roles.active_owners(&org).await.unwrap().len(), 1);
}

#[tokio::test]
#[ignore]
async fn unknown_or_other_tenant_member_is_not_found() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    let other = tenant();
    add_member(&s, &other, "zed", "Zed Other", false).await;
    for target in ["nobody", "zed", "NOT%20AN%20ID"] {
        for by in ["oli", "ada"] {
            let (st, v) = set_role(&app, &t, by, target, "admin").await;
            assert_eq!(st, StatusCode::NOT_FOUND, "{by} {target}: {v}");
            assert_eq!(v["error"]["code"], json!("not_found"));
        }
    }
    assert_eq!(role_of(&s, &other, "zed").await, "member");
    // A body that names no valid role is refused before anything is read.
    for body in [
        json!({ "role": "king" }),
        json!({ "role": "Owner" }),
        json!({}),
        json!({ "role": "admin", "extra": 1 }),
    ] {
        let (st, _) = call(
            &app,
            "PATCH",
            "/v1/org/members/max/role",
            Some((&t, "oli")),
            Some(body.clone()),
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{body}");
    }
    assert!(roles.calls().is_empty());
}

#[tokio::test]
#[ignore]
async fn the_same_role_changes_nothing() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    for (by, target, role) in [
        ("oli", "max", "member"),
        ("oli", "oli", "owner"),
        ("ada", "ada", "admin"),
    ] {
        let (st, v) = set_role(&app, &t, by, target, role).await;
        assert_eq!(st, StatusCode::OK, "{by} {target}: {v}");
        assert_eq!(v["role"], json!(role));
    }
    assert!(roles.calls().is_empty());
    assert!(role_events(&s, &t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_member_who_never_signed_in_cannot_be_changed_yet() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    let (st, v) = set_role(&app, &t, "oli", "neo", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert_eq!(v["error"]["code"], json!("conflict"));
    assert_eq!(role_of(&s, &t, "neo").await, "member");
    assert!(roles.calls().is_empty());
    assert!(role_events(&s, &t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_workos_failure_changes_nothing() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    // The update fails.
    roles.down.store(true, Ordering::SeqCst);
    let (st, v) = set_role(&app, &t, "oli", "max", "admin").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert_eq!(role_of(&s, &t, "max").await, "member");
    assert!(role_events(&s, &t).await.is_empty());
    assert_eq!(roles.calls().len(), 1);
    // The reads fail: no update is tried.
    roles.down.store(false, Ordering::SeqCst);
    roles.reads_down.store(true, Ordering::SeqCst);
    let (st, v) = set_role(&app, &t, "oli", "max", "admin").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert_eq!(roles.calls().len(), 1);
    roles.reads_down.store(false, Ordering::SeqCst);
    // WorkOS has no membership for them in this org (they left), or an inactive one: refused.
    roles.set("user_max", &org, "member", false);
    let (st, v) = set_role(&app, &t, "oli", "max", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    roles
        .memberships
        .lock()
        .unwrap()
        .remove(&("user_max".to_owned(), org));
    let (st, v) = set_role(&app, &t, "oli", "max", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert_eq!(role_of(&s, &t, "max").await, "member");
    assert!(role_events(&s, &t).await.is_empty());
    assert_eq!(roles.calls().len(), 1);
}

#[tokio::test]
#[ignore]
async fn an_owner_made_in_workos_is_treated_as_owner() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    // Max was made owner in the WorkOS dashboard and has not signed in since: locally an admin.
    exec(
        &s,
        &t,
        "update members set role = 'admin' where tenant_id = $1 and id = 'max'",
        &[],
    )
    .await;
    roles.set("user_max", &org, "owner", true);
    let (st, v) = set_role(&app, &t, "ada", "max", "member").await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    assert_eq!(roles.role("user_max", &org).as_deref(), Some("owner"));
    assert!(roles.calls().is_empty());
    // An owner can, since Oli is another WorkOS owner.
    let (st, v) = set_role(&app, &t, "oli", "max", "member").await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(roles.role("user_max", &org).as_deref(), Some("member"));
    assert_eq!(role_of(&s, &t, "max").await, "member");
}

#[tokio::test]
#[ignore]
async fn the_last_workos_owner_stays_owner_whatever_is_stored() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    // Locally Oli and Max are owners; in WorkOS Max was demoted and only Oli is.
    exec(
        &s,
        &t,
        "update members set role = 'owner' where tenant_id = $1 and id = 'max'",
        &[],
    )
    .await;
    roles.set("user_max", &org, "admin", true);
    let (st, v) = set_role(&app, &t, "oli", "oli", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert_eq!(roles.role("user_oli", &org).as_deref(), Some("owner"));
    assert!(roles.calls().is_empty());
    // An inactive owner membership does not count either.
    roles.set("user_max", &org, "owner", false);
    let (st, _) = set_role(&app, &t, "oli", "oli", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert!(roles.calls().is_empty());
}

#[tokio::test]
#[ignore]
async fn a_caller_demoted_in_workos_is_refused() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    // Oli is still an owner locally, within the re-check window.
    roles.set("user_oli", &org, "member", true);
    let (st, v) = set_role(&app, &t, "oli", "max", "owner").await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    // Demoted to admin, the owner-only rules apply.
    roles.set("user_oli", &org, "admin", true);
    let (st, _) = set_role(&app, &t, "oli", "max", "owner").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    // No active membership at all.
    roles.set("user_oli", &org, "owner", false);
    let (st, _) = set_role(&app, &t, "oli", "max", "admin").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert!(roles.calls().is_empty());
    assert_eq!(role_of(&s, &t, "max").await, "member");
}

#[tokio::test]
#[ignore]
async fn a_busy_lock_answers_conflict() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    // Another role change in this tenant holds the lock.
    let pool = common::admin_pool().await;
    let mut held = pool.begin().await.unwrap();
    sqlx::query("select pg_advisory_xact_lock(hashtextextended('org-role:' || $1, 0))")
        .bind(t.as_str())
        .execute(&mut *held)
        .await
        .unwrap();
    let (st, v) = set_role(&app, &t, "oli", "max", "admin").await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert_eq!(
        v["error"]["message"],
        json!("Another role change is in progress; try again.")
    );
    assert!(roles.calls().is_empty());
    // Refusals that need no lock still answer as before.
    let (st, _) = set_role(&app, &t, "max", "neo", "admin").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let (st, _) = set_role(&app, &t, "oli", "nobody", "admin").await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    held.rollback().await.unwrap();
    let (st, _) = set_role(&app, &t, "oli", "max", "admin").await;
    assert_eq!(st, StatusCode::OK);
}

/// `(id, can_remove)` of every member, in id order, as `by` sees them.
async fn removable(app: &App, t: &TenantId, by: &str) -> Vec<(String, bool)> {
    let (st, v) = call(app, "GET", "/v1/org/members", Some((t, by)), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| {
            (
                i["id"].as_str().unwrap().to_owned(),
                i["can_remove"].as_bool().unwrap(),
            )
        })
        .collect()
}

#[tokio::test]
#[ignore]
async fn members_show_when_they_joined_and_who_may_remove_them() {
    use time::format_description::well_known::Rfc3339;
    use time::{Duration, OffsetDateTime};
    let s = app_store().await;
    let (t, _, _, app) = roles_org(&s).await;
    // Abe is a second owner and Amy a second admin; Dee came from the directory; Neo's row is
    // from before join dates were recorded.
    add_member(&s, &t, "abe", "Abe Owner", false).await;
    add_member(&s, &t, "amy", "Amy Admin", true).await;
    add_member(&s, &t, "dee", "Dee Directory", false).await;
    for sql in [
        "update members set role = 'owner' where tenant_id = $1 and id = 'abe'",
        "update members set workos_directory_user_id = 'directory_user_dee' where tenant_id = $1 and id = 'dee'",
        "update members set created_at = null where tenant_id = $1 and id = 'neo'",
    ] {
        exec(&s, &t, sql, &[]).await;
    }
    let (st, v) = call(&app, "GET", "/v1/org/members", Some((&t, "max")), None).await;
    assert_eq!(st, StatusCode::OK, "{v}");
    let items = v["items"].as_array().unwrap();
    let item = |id: &str| items.iter().find(|i| i["id"] == json!(id)).unwrap();
    // RFC 3339, from when the row was made; null from before it was recorded.
    let joined = item("max")["joined_at"].as_str().unwrap();
    let at = OffsetDateTime::parse(joined, &Rfc3339).unwrap();
    assert!(
        (OffsetDateTime::now_utc() - at).abs() < Duration::minutes(5),
        "{joined}"
    );
    assert_eq!(item("neo")["joined_at"], json!(null));
    let directory: Vec<&str> = items
        .iter()
        .filter(|i| i["directory"] == json!(true))
        .map(|i| i["id"].as_str().unwrap())
        .collect();
    assert_eq!(directory, ["dee"]);
    assert!(items.iter().all(|i| i["directory"].is_boolean()));
    let ids = ["abe", "ada", "amy", "dee", "max", "neo", "oli"];
    let rows = |can: [bool; 7]| -> Vec<(String, bool)> {
        ids.iter().map(|i| i.to_string()).zip(can).collect()
    };
    // An owner: anyone but themselves and directory rows, other owners included.
    assert_eq!(
        removable(&app, &t, "oli").await,
        rows([true, true, true, false, true, true, false])
    );
    // An admin: members and other admins; never an owner, themselves or a directory row.
    assert_eq!(
        removable(&app, &t, "ada").await,
        rows([false, false, true, false, true, true, false])
    );
    // A member: no one.
    assert_eq!(removable(&app, &t, "max").await, rows([false; 7]));
    // The caller's role is read now, not from the session: demoted, Ada may remove no one.
    exec(
        &s,
        &t,
        "update members set role = 'member' where tenant_id = $1 and id = 'ada'",
        &[],
    )
    .await;
    assert_eq!(removable(&app, &t, "ada").await, rows([false; 7]));
}

async fn remove(app: &App, t: &TenantId, by: &str, target: &str) -> (StatusCode, Value) {
    call(
        app,
        "DELETE",
        &format!("/v1/org/members/{target}"),
        Some((t, by)),
        None,
    )
    .await
}

async fn is_member(s: &Store, t: &TenantId, id: &str) -> bool {
    let mut tx = s.begin(t).await.unwrap();
    let r: bool = sqlx::query_scalar(
        "select exists (select 1 from members where tenant_id = current_setting('mandate.tenant', true) and id = $1)",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    r
}

/// The `member.removed.v1` events in the tenant's outbox, in order.
async fn removed_events(s: &Store, t: &TenantId) -> Vec<Value> {
    outbox(s, t)
        .await
        .into_iter()
        .filter(|(k, _)| k == "member.removed.v1")
        .map(|(_, d)| d)
        .collect()
}

#[tokio::test]
#[ignore]
async fn owner_removes_anyone_but_themselves() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    let ada = sign_in(&s, &t, "ada").await;
    personal_agent(&s, &t, "ada-bot", "ada").await;
    let (st, v) = remove(&app, &t, "oli", "ada").await;
    assert_eq!(st, StatusCode::NO_CONTENT, "{v}");
    // WorkOS first, for exactly this user in exactly this org; then gone here, named by who.
    assert_eq!(roles.removals(), [("user_ada".to_owned(), org.clone())]);
    assert_eq!(roles.role("user_ada", &org), None);
    assert!(!is_member(&s, &t, "ada").await);
    assert_eq!(
        removed_events(&s, &t).await,
        [json!({ "member": "ada", "actor": { "kind": "member", "id": "oli" } })]
    );
    // The one removal path ran: her sessions ended and her agent is off.
    let (st, _) = call_with(&app, "GET", "/v1/org/members", Some(&ada), None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let mut tx = s.begin(&t).await.unwrap();
    let disabled: bool = sqlx::query_scalar("select disabled from agents where id = 'ada-bot'")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(disabled);
    // A member, and another owner.
    let (st, _) = set_role(&app, &t, "oli", "max", "owner").await;
    assert_eq!(st, StatusCode::OK);
    let (st, v) = remove(&app, &t, "oli", "max").await;
    assert_eq!(st, StatusCode::NO_CONTENT, "{v}");
    // Never themselves.
    let (st, v) = remove(&app, &t, "oli", "oli").await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    assert!(is_member(&s, &t, "oli").await);
    assert_eq!(roles.removals().len(), 2);
    // Once gone, they read as not found.
    let (st, _) = remove(&app, &t, "oli", "ada").await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

#[tokio::test]
#[ignore]
async fn admin_removes_members_and_admins_only() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    // Abe is a second admin, signed in.
    add_member(&s, &t, "abe", "Abe Admin", true).await;
    exec(
        &s,
        &t,
        "update members set workos_user_id = 'user_abe' where tenant_id = $1 and id = 'abe'",
        &[],
    )
    .await;
    roles.set("user_abe", &org, "admin", true);
    // Max was made owner in WorkOS and is still a member here: WorkOS's role decides.
    roles.set("user_max", &org, "owner", true);
    let (st, v) = remove(&app, &t, "ada", "max").await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{v}");
    assert!(roles.removals().is_empty());
    roles.set("user_max", &org, "member", true);
    for target in ["max", "abe"] {
        let (st, v) = remove(&app, &t, "ada", target).await;
        assert_eq!(st, StatusCode::NO_CONTENT, "{target}: {v}");
        assert!(!is_member(&s, &t, target).await, "{target}");
    }
    // Never an owner, never themselves.
    for target in ["oli", "ada"] {
        let (st, v) = remove(&app, &t, "ada", target).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{target}: {v}");
        assert!(is_member(&s, &t, target).await, "{target}");
    }
    assert_eq!(
        roles.removals(),
        [
            ("user_max".to_owned(), org.clone()),
            ("user_abe".to_owned(), org.clone())
        ]
    );
    assert_eq!(removed_events(&s, &t).await.len(), 2);
}

#[tokio::test]
#[ignore]
async fn member_may_not_remove_anyone() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    for target in ["neo", "ada", "oli", "max", "nobody"] {
        let (st, v) = remove(&app, &t, "max", target).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{target}: {v}");
        assert_eq!(v["error"]["code"], json!("forbidden"));
    }
    // Demoted in WorkOS and not yet here: refused on WorkOS's role.
    roles.set("user_ada", &org, "member", true);
    let (st, _) = remove(&app, &t, "ada", "neo").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    // Demoted here: refused before WorkOS is asked.
    roles.set("user_ada", &org, "admin", true);
    exec(
        &s,
        &t,
        "update members set role = 'member' where tenant_id = $1 and id = 'ada'",
        &[],
    )
    .await;
    let (st, _) = remove(&app, &t, "ada", "neo").await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert!(roles.removals().is_empty());
    assert!(removed_events(&s, &t).await.is_empty());
    for id in ["neo", "ada", "oli", "max"] {
        assert!(is_member(&s, &t, id).await, "{id}");
    }
    let (st, _) = call(&app, "DELETE", "/v1/org/members/neo", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
#[ignore]
async fn the_last_owner_cannot_be_removed() {
    use mandate::api::auth::AuthProvider;
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    // Only an owner removes an owner, and never themselves: Oli, the only owner, stays.
    for by in ["ada", "max", "oli"] {
        let (st, v) = remove(&app, &t, by, "oli").await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{by}: {v}");
    }
    // With two owners, one removes the other; the one left stays.
    let (st, _) = set_role(&app, &t, "oli", "max", "owner").await;
    assert_eq!(st, StatusCode::OK);
    let (st, v) = remove(&app, &t, "max", "oli").await;
    assert_eq!(st, StatusCode::NO_CONTENT, "{v}");
    for by in ["ada", "max"] {
        let (st, _) = remove(&app, &t, by, "max").await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{by}");
    }
    assert!(is_member(&s, &t, "max").await);
    assert_eq!(roles.active_owners(&org).await.unwrap(), ["user_max"]);
}

#[tokio::test]
#[ignore]
async fn concurrent_removals_keep_an_owner() {
    use mandate::api::auth::AuthProvider;
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    let (st, _) = set_role(&app, &t, "oli", "max", "owner").await;
    assert_eq!(st, StatusCode::OK);
    // Each owner removes the other while WorkOS is slow. Serialized, the loser finds the lock
    // busy (409) or itself gone (403).
    roles.delay_ms.store(300, Ordering::SeqCst);
    let (a, b) = tokio::join!(
        remove(&app, &t, "oli", "max"),
        remove(&app, &t, "max", "oli"),
    );
    let done = [a.0, b.0]
        .iter()
        .filter(|s| **s == StatusCode::NO_CONTENT)
        .count();
    assert_eq!(done, 1, "{a:?} {b:?}");
    assert!(
        [a.0, b.0].iter().all(|s| [
            StatusCode::NO_CONTENT,
            StatusCode::FORBIDDEN,
            StatusCode::CONFLICT
        ]
        .contains(s)),
        "{a:?} {b:?}"
    );
    let left = [
        is_member(&s, &t, "oli").await,
        is_member(&s, &t, "max").await,
    ];
    assert_eq!(left.iter().filter(|m| **m).count(), 1, "{left:?}");
    assert_eq!(roles.active_owners(&org).await.unwrap().len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_directory_member_leaves_through_the_directory() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    exec(
        &s,
        &t,
        "update members set workos_directory_user_id = 'directory_user_max' where tenant_id = $1 and id = 'max'",
        &[],
    )
    .await;
    for by in ["oli", "ada"] {
        let (st, v) = remove(&app, &t, by, "max").await;
        assert_eq!(st, StatusCode::CONFLICT, "{by}: {v}");
        assert_eq!(v["error"]["code"], json!("conflict"));
    }
    assert!(is_member(&s, &t, "max").await);
    assert!(roles.removals().is_empty());
    assert!(removed_events(&s, &t).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn removing_an_unknown_or_other_tenant_member_is_not_found() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    let other = tenant();
    add_member(&s, &other, "zed", "Zed Other", false).await;
    for target in ["nobody", "zed", "NOT%20AN%20ID"] {
        for by in ["oli", "ada"] {
            let (st, v) = remove(&app, &t, by, target).await;
            assert_eq!(st, StatusCode::NOT_FOUND, "{by} {target}: {v}");
            assert_eq!(v["error"]["code"], json!("not_found"));
        }
    }
    assert!(is_member(&s, &other, "zed").await);
    assert!(roles.removals().is_empty());
    assert!(removed_events(&s, &other).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_workos_failure_on_removal_changes_nothing() {
    let s = app_store().await;
    let (t, org, roles, app) = roles_org(&s).await;
    // The delete fails.
    roles.down.store(true, Ordering::SeqCst);
    let (st, v) = remove(&app, &t, "oli", "max").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert!(is_member(&s, &t, "max").await);
    assert_eq!(roles.role("user_max", &org).as_deref(), Some("member"));
    assert_eq!(roles.removals().len(), 1);
    // The reads fail: no delete is tried.
    roles.down.store(false, Ordering::SeqCst);
    roles.reads_down.store(true, Ordering::SeqCst);
    let (st, v) = remove(&app, &t, "oli", "max").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{v}");
    assert_eq!(roles.removals().len(), 1);
    assert!(is_member(&s, &t, "max").await);
    assert!(removed_events(&s, &t).await.is_empty());
    roles.reads_down.store(false, Ordering::SeqCst);
    // Already gone from WorkOS: removed here too, with nothing there to delete.
    roles
        .memberships
        .lock()
        .unwrap()
        .remove(&("user_max".to_owned(), org.clone()));
    let (st, v) = remove(&app, &t, "oli", "max").await;
    assert_eq!(st, StatusCode::NO_CONTENT, "{v}");
    assert!(!is_member(&s, &t, "max").await);
    // Never signed in, so no WorkOS user: removed here only.
    let (st, v) = remove(&app, &t, "oli", "neo").await;
    assert_eq!(st, StatusCode::NO_CONTENT, "{v}");
    assert!(!is_member(&s, &t, "neo").await);
    assert_eq!(roles.removals().len(), 1);
    assert_eq!(removed_events(&s, &t).await.len(), 2);
}

#[tokio::test]
#[ignore]
async fn a_busy_lock_refuses_a_removal() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    // A role change or removal in this tenant holds the lock.
    let pool = common::admin_pool().await;
    let mut held = pool.begin().await.unwrap();
    sqlx::query("select pg_advisory_xact_lock(hashtextextended('org-role:' || $1, 0))")
        .bind(t.as_str())
        .execute(&mut *held)
        .await
        .unwrap();
    let (st, v) = remove(&app, &t, "oli", "max").await;
    assert_eq!(st, StatusCode::CONFLICT, "{v}");
    assert!(roles.removals().is_empty());
    assert!(is_member(&s, &t, "max").await);
    held.rollback().await.unwrap();
    let (st, v) = remove(&app, &t, "oli", "max").await;
    assert_eq!(st, StatusCode::NO_CONTENT, "{v}");
}

#[tokio::test]
#[ignore]
async fn removals_share_the_role_change_rate_limit() {
    let s = app_store().await;
    let (t, _, roles, app) = roles_org(&s).await;
    // 20 a minute; a minute that turns mid-loop starts the count again.
    let mut tries = 0;
    let mut st = StatusCode::NOT_FOUND;
    while st == StatusCode::NOT_FOUND && tries <= 40 {
        (st, _) = remove(&app, &t, "ada", "nobody").await;
        tries += 1;
    }
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
    assert!(tries > 20, "{tries}");
    let (st, v) = remove(&app, &t, "ada", "max").await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS, "{v}");
    let (st, _) = set_role(&app, &t, "ada", "max", "admin").await;
    assert_eq!(st, StatusCode::TOO_MANY_REQUESTS);
    assert!(roles.removals().is_empty());
    assert!(is_member(&s, &t, "max").await);
}

#[tokio::test]
#[ignore]
async fn the_web_origin_may_preflight_a_removal() {
    use tower::ServiceExt;
    let s = app_store().await;
    let router = mandate::api::router(state(s));
    let req = http::Request::builder()
        .method("OPTIONS")
        .uri("/v1/org/members/max")
        .header(http::header::ORIGIN, WEB)
        .header("access-control-request-method", "DELETE")
        .header("access-control-request-headers", "x-mandate")
        .body(axum::body::Body::empty())
        .unwrap();
    let res = router.oneshot(req).await.unwrap();
    assert!(res.status().is_success(), "{}", res.status());
    let h = res.headers();
    assert_eq!(h["access-control-allow-origin"], WEB);
    let allowed = h["access-control-allow-methods"].to_str().unwrap();
    assert!(allowed.contains("DELETE"), "{allowed}");
}

/// With channels off nothing mounts `/v1/channels`, and Settings says Slack isn't set up only if
/// the browser can read the 404: without CORS headers it sees a failed request (ORY-135).
#[tokio::test]
#[ignore]
async fn an_unmounted_route_answers_a_404_the_web_can_read() {
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let s = app_store().await;
    // As `serve` builds it: a router merged after the API's (eve's registry) brings axum's default
    // fallback, which has no CORS layer.
    let router = mandate::api::router(state(s))
        .merge(axum::Router::new().route("/registry", axum::routing::post(|| async {})));
    let req = http::Request::builder()
        .uri("/v1/channels")
        .header(http::header::ORIGIN, WEB)
        .body(axum::body::Body::empty())
        .unwrap();
    let res = router.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);
    assert_eq!(res.headers()["access-control-allow-origin"], WEB);
    let body = res.into_body().collect().await.unwrap().to_bytes();
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"]["code"], "not_found", "{v}");
}
