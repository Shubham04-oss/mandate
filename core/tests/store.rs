//! Live tests: need DATABASE_URL (a superuser), run with `--ignored`.
mod common;
use common::{admin_pool, app_store};
use mandate::ids::{AgentId, MemberId, TenantId, ToolId};
use mandate::policy::Parent;
use mandate::store::{self, AuditEntry, Store, Tx};
use serde_json::json;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}
fn member(s: &str) -> MemberId {
    MemberId::parse(s).unwrap()
}
fn agent(s: &str) -> AgentId {
    AgentId::parse(s).unwrap()
}
fn tool(s: &str) -> ToolId {
    ToolId::parse(s).unwrap()
}

async fn exec(tx: &mut Tx, t: &TenantId, sql: &'static str, binds: &[&str]) {
    let mut q = sqlx::query(sql).bind(t.as_str());
    for b in binds {
        q = q.bind(*b);
    }
    q.execute(&mut **tx).await.unwrap();
}

/// Runs as the superuser: the app role cannot create agents or grants.
async fn seed(t: &TenantId, sql: &'static str, binds: &[&str]) {
    let mut q = sqlx::query(sql).bind(t.as_str());
    for b in binds {
        q = q.bind(*b);
    }
    q.execute(&admin_pool().await).await.unwrap();
}

async fn personal_agent(t: &TenantId, a: &str, owner: &str) {
    seed(
        t,
        "insert into agents (tenant_id, id, kind, owner_member) values ($1, $2, 'personal', $3)",
        &[a, owner],
    )
    .await;
}

async fn grant(
    t: &TenantId,
    kind: &str,
    who: &str,
    tl: &str,
    standing: bool,
    expires: OffsetDateTime,
) {
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, $2, $3, $4, $5, $6, 'admin')",
    )
    .bind(t.as_str())
    .bind(kind)
    .bind(who)
    .bind(tl)
    .bind(standing)
    .bind(expires)
    .execute(&admin_pool().await)
    .await
    .unwrap();
}

#[tokio::test]
#[ignore]
async fn rows_of_another_tenant_are_invisible() {
    let s = app_store().await;
    let (a, b) = (tenant(), tenant());
    personal_agent(&a, "bot", "ann").await;

    let mut tx = s.begin(&b).await.unwrap();
    assert!(
        store::agent_parents(&mut tx, &agent("bot"))
            .await
            .unwrap()
            .is_none()
    );
    // Writing another tenant's row is refused by the policy's check.
    let r = sqlx::query("insert into members (tenant_id, id) values ($1, 'x')")
        .bind(a.as_str())
        .execute(&mut *tx)
        .await;
    assert!(r.is_err());
    drop(tx);

    let mut tx = s.begin(&a).await.unwrap();
    let p = store::agent_parents(&mut tx, &agent("bot"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(p, vec![Parent::Member(member("ann"))]);
}

#[tokio::test]
#[ignore]
async fn expired_grant_grants_nothing() {
    let s = app_store().await;
    let t = tenant();
    let now = OffsetDateTime::now_utc();
    let mut tx = s.begin(&t).await.unwrap();
    personal_agent(&t, "bot", "ann").await;
    grant(&t, "agent", "bot", "mail.send", false, now).await;
    let g = store::live_grant(&mut tx, &agent("bot"), &[], &tool("mail.send"), now)
        .await
        .unwrap();
    assert!(!g.granted);
    let g = store::live_grant(
        &mut tx,
        &agent("bot"),
        &[],
        &tool("mail.send"),
        now - Duration::seconds(1),
    )
    .await
    .unwrap();
    assert!(g.granted && !g.standing);
}

#[tokio::test]
#[ignore]
async fn team_grant_reaches_the_team_bot() {
    let s = app_store().await;
    let t = tenant();
    let now = OffsetDateTime::now_utc();
    let mut tx = s.begin(&t).await.unwrap();
    seed(&t, "insert into agents (tenant_id, id, kind, owner_team) values ($1, 'teambot', 'team', 'ops')", &[]).await;
    grant(
        &t,
        "team",
        "ops",
        "db.query",
        true,
        now + Duration::hours(1),
    )
    .await;
    let parents = store::agent_parents(&mut tx, &agent("teambot"))
        .await
        .unwrap()
        .unwrap();
    let g = store::live_grant(&mut tx, &agent("teambot"), &parents, &tool("db.query"), now)
        .await
        .unwrap();
    assert!(g.granted && g.standing);
    let g = store::live_grant(&mut tx, &agent("teambot"), &parents, &tool("db.drop"), now)
        .await
        .unwrap();
    assert!(!g.granted);
}

fn call<'a>(
    a: &'a AgentId,
    m: &'a MemberId,
    tl: &'a ToolId,
    args: &'a serde_json::Value,
    conversation: Option<Uuid>,
) -> store::ApprovalCall<'a> {
    store::ApprovalCall {
        agent: a,
        member: m,
        tool: tl,
        args,
        conversation,
    }
}

const CONV: Uuid = Uuid::from_u128(0xc0);

async fn approved(s: &Store, t: &TenantId, now: OffsetDateTime, args: &serde_json::Value) -> Uuid {
    let mut tx = s.begin(t).await.unwrap();
    personal_agent(t, "bot", "ann").await;
    let (a, m, tl) = (agent("bot"), member("ann"), tool("mail.send"));
    let id = store::request_approval(&mut tx, &call(&a, &m, &tl, args, Some(CONV)), now)
        .await
        .unwrap()
        .unwrap();
    assert!(common::approve(&mut tx, id, &member("ann")).await.unwrap());
    tx.commit().await.unwrap();
    id
}

#[tokio::test]
#[ignore]
async fn approval_is_spent_once_and_only_by_the_exact_call() {
    let s = app_store().await;
    let t = tenant();
    let now = OffsetDateTime::now_utc();
    let args = json!({"to": "a@b.c"});
    let id = approved(&s, &t, now, &args).await;
    // ann may also use `bot2`, so only the binding tells the calls apart.
    personal_agent(&t, "bot2", "ann").await;
    let mut tx = s.begin(&t).await.unwrap();
    let (a, m, tl) = (agent("bot"), member("ann"), tool("mail.send"));
    let (other_agent, other_member, other_tool) = (agent("bot2"), member("bob"), tool("mail.read"));
    let other_args = json!({"to": "x@y.z"});
    for (name, c) in [
        ("args", call(&a, &m, &tl, &other_args, Some(CONV))),
        ("tool", call(&a, &m, &other_tool, &args, Some(CONV))),
        ("speaker", call(&a, &other_member, &tl, &args, Some(CONV))),
        ("agent", call(&other_agent, &m, &tl, &args, Some(CONV))),
        (
            "conversation",
            call(&a, &m, &tl, &args, Some(Uuid::from_u128(1))),
        ),
        ("no conversation", call(&a, &m, &tl, &args, None)),
    ] {
        assert!(
            store::consume_approval(&mut tx, &c, now)
                .await
                .unwrap()
                .is_none(),
            "another {name} spent it"
        );
    }
    let exact = call(&a, &m, &tl, &args, Some(CONV));
    assert!(
        store::consume_approval(&mut tx, &exact, now + Duration::seconds(3600))
            .await
            .unwrap()
            .is_none()
    );
    // Spent: names the approval and who gave it, for the audit row.
    assert_eq!(
        store::consume_approval(&mut tx, &exact, now).await.unwrap(),
        Some((id, member("ann")))
    );
    assert!(
        store::consume_approval(&mut tx, &exact, now)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
#[ignore]
async fn an_approval_from_before_bindings_is_never_spent_and_is_asked_again() {
    let s = app_store().await;
    let t = tenant();
    let now = OffsetDateTime::now_utc();
    let args = json!({"to": "a@b.c"});
    let id = approved(&s, &t, now, &args).await;
    let mut tx = s.begin(&t).await.unwrap();
    // As a row approved before 0028 reads: no binding.
    sqlx::query("update approvals set binding = null where id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let (a, m, tl) = (agent("bot"), member("ann"), tool("mail.send"));
    let c = call(&a, &m, &tl, &args, Some(CONV));
    assert!(
        store::consume_approval(&mut tx, &c, now)
            .await
            .unwrap()
            .is_none()
    );
    // A pending one from before is not reused either: the call is asked again.
    sqlx::query("update approvals set approved_by = null, approved_at = null where id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let again = store::request_approval(&mut tx, &c, now)
        .await
        .unwrap()
        .unwrap();
    assert_ne!(again, id);
    assert_eq!(
        store::request_approval(&mut tx, &c, now)
            .await
            .unwrap()
            .unwrap(),
        again
    );
}

#[tokio::test]
#[ignore]
async fn concurrent_consumes_spend_one_approval() {
    let s = app_store().await;
    let t = tenant();
    let now = OffsetDateTime::now_utc();
    let args = json!({"n": 7});
    approved(&s, &t, now, &args).await;
    let mut tasks = Vec::new();
    for _ in 0..8 {
        let (s, t, args) = (s.clone(), t.clone(), args.clone());
        tasks.push(tokio::spawn(async move {
            let mut tx = s.begin(&t).await.unwrap();
            let (a, m, tl) = (agent("bot"), member("ann"), tool("mail.send"));
            let ok = store::consume_approval(&mut tx, &call(&a, &m, &tl, &args, Some(CONV)), now)
                .await
                .unwrap();
            tx.commit().await.unwrap();
            ok
        }));
    }
    let mut wins = 0;
    for h in tasks {
        wins += usize::from(h.await.unwrap().is_some());
    }
    assert_eq!(wins, 1);
}

#[tokio::test]
#[ignore]
async fn only_the_owner_can_approve() {
    let s = app_store().await;
    let t = tenant();
    let now = OffsetDateTime::now_utc();
    let mut tx = s.begin(&t).await.unwrap();
    personal_agent(&t, "bot", "ann").await;
    seed(&t, "insert into agents (tenant_id, id, kind, owner_team) values ($1, 'teambot', 'team', 'ops')", &[]).await;
    // Team rows need their team and member (ORY-93 step 4's foreign keys).
    seed(
        &t,
        "insert into teams (tenant_id, id) values ($1, 'ops')",
        &[],
    )
    .await;
    seed(
        &t,
        "insert into members (tenant_id, id) values ($1, 'bob')",
        &[],
    )
    .await;
    exec(
        &mut tx,
        &t,
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'ops', 'bob')",
        &[],
    )
    .await;
    let args = json!({"to": "a@b.c"});
    let ann = member("ann");
    let (bot, send) = (agent("bot"), tool("mail.send"));
    let id = store::request_approval(&mut tx, &call(&bot, &ann, &send, &args, None), now)
        .await
        .unwrap()
        .unwrap();
    assert!(
        !common::approve(&mut tx, id, &member("mallory"))
            .await
            .unwrap()
    );
    assert!(!common::approve(&mut tx, id, &member("bob")).await.unwrap());
    assert!(common::approve(&mut tx, id, &member("ann")).await.unwrap());

    let (teambot, drop) = (agent("teambot"), tool("db.drop"));
    let tid = store::request_approval(&mut tx, &call(&teambot, &ann, &drop, &args, None), now)
        .await
        .unwrap()
        .unwrap();
    assert!(
        !common::approve(&mut tx, tid, &member("mallory"))
            .await
            .unwrap()
    );
    assert!(common::approve(&mut tx, tid, &member("bob")).await.unwrap());

    // An unapproved or unknown approval is never consumable; expired ones cannot be approved.
    let x = tool("x");
    let old = store::request_approval(
        &mut tx,
        &call(&bot, &ann, &x, &args, None),
        now - Duration::hours(2),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!common::approve(&mut tx, old, &member("ann")).await.unwrap());
    assert!(
        !common::approve(&mut tx, Uuid::new_v4(), &member("ann"))
            .await
            .unwrap()
    );

    store::audit(
        &mut tx,
        &AuditEntry {
            agent: agent("bot"),
            member: member("ann"),
            tool: tool("mail.send"),
            args_hash: [3; 32],
            decision: "allow".into(),
            reason: None,
            approval_id: None,
            approved_by: None,
        },
    )
    .await
    .unwrap();
}

#[tokio::test]
#[ignore]
async fn superuser_role_is_refused() {
    let url = std::env::var("DATABASE_URL").expect("DATABASE_URL");
    assert!(matches!(
        Store::connect(&url).await,
        Err(store::StoreError::UnsafeRole)
    ));
}

#[tokio::test]
#[ignore]
async fn members_is_admin_and_its_trigger_are_gone() {
    // ORY-97: the contract step of ORY-93's roles; `role` alone says who is an admin.
    let _ = app_store().await;
    let pool = admin_pool().await;
    let left: i64 = sqlx::query_scalar(
        "select (select count(*) from information_schema.columns \
           where table_schema = current_schema() and table_name = 'members' and column_name = 'is_admin') \
         + (select count(*) from pg_trigger where tgname = 'members_role_sets_is_admin') \
         + (select count(*) from pg_proc where proname = 'members_role_sets_is_admin')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
#[ignore]
async fn audit_is_append_only_for_the_app_role() {
    let s = app_store().await;
    let t = tenant();
    for q in ["update audit set reason = 'x'", "delete from audit"] {
        let mut tx = s.begin(&t).await.unwrap();
        let err = sqlx::query(q).execute(&mut *tx).await.unwrap_err();
        assert!(err.to_string().contains("permission denied"), "{q}: {err}");
    }
}

#[tokio::test]
#[ignore]
async fn approval_details_show_the_exact_args_to_the_tenant_only() {
    let s = app_store().await;
    let (t, other) = (tenant(), tenant());
    let now = OffsetDateTime::now_utc();
    let id = approved(&s, &t, now, &json!({"to": "a@b.c"})).await;
    let mut tx = s.begin(&t).await.unwrap();
    let d = store::approval_details(&mut tx, id).await.unwrap().unwrap();
    assert_eq!(d.agent, agent("bot"));
    assert_eq!(d.tool, tool("mail.send"));
    assert_eq!(d.args, json!({"to": "a@b.c"}));
    assert_eq!(d.requested_by, member("ann"));
    assert!(d.expires_at > now);
    let mut tx = s.begin(&other).await.unwrap();
    assert!(
        store::approval_details(&mut tx, id)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
#[ignore]
async fn app_role_inserts_only_team_bots_and_never_rewrites_grants() {
    let s = app_store().await;
    let t = tenant();
    // Grants are created (by admins, through the API) and revoked, never rewritten; personal
    // operators are made only through `ensure_personal_agent`, and a team bot starts enabled.
    for q in [
        "update grants set expires_at = now() + interval '1 year' where tenant_id = $1",
        "insert into agents (tenant_id, id, kind, owner_member) values ($1, 'bot', 'personal', 'ann')",
        "insert into agents (tenant_id, id, kind, owner_team, owner_member) values ($1, 'bot', 'team', 'eng', 'ann')",
        "insert into agents (tenant_id, id, kind, owner_team, disabled) values ($1, 'bot', 'team', 'eng', true)",
    ] {
        let mut tx = s.begin(&t).await.unwrap();
        let err = sqlx::query(q)
            .bind(t.as_str())
            .execute(&mut *tx)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("permission denied"), "{q}: {err}");
    }
    // Team admins create team bots through the API (ORY-193).
    let mut tx = s.begin(&t).await.unwrap();
    sqlx::query(
        "insert into agents (tenant_id, id, kind, owner_team, name, description) \
         values ($1, 'bot', 'team', 'eng', 'Helper', 'Answers questions')",
    )
    .bind(t.as_str())
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[tokio::test]
#[ignore]
async fn leaving_a_team_drops_your_unspent_approvals() {
    let s = app_store().await;
    let t = tenant();
    let now = OffsetDateTime::now_utc();
    for (id, team) in [("opsbot", "ops"), ("devbot", "dev")] {
        seed(
            &t,
            "insert into agents (tenant_id, id, kind, owner_team) values ($1, $2, 'team', $3)",
            &[id, team],
        )
        .await;
    }
    // Team rows need their teams and members (ORY-93 step 4's foreign keys).
    seed(
        &t,
        "insert into teams (tenant_id, id) values ($1, 'ops'), ($1, 'dev')",
        &[],
    )
    .await;
    seed(
        &t,
        "insert into members (tenant_id, id) values ($1, 'ann'), ($1, 'bob')",
        &[],
    )
    .await;
    let mut tx = s.begin(&t).await.unwrap();
    exec(
        &mut tx,
        &t,
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'ops', 'ann'), ($1, 'ops', 'bob'), ($1, 'dev', 'ann')",
        &[],
    )
    .await;
    // (agent, requested_by, approved_by, spent)
    let rows = [
        ("opsbot", "ann", None, false),        // she asked: dropped
        ("opsbot", "bob", Some("ann"), false), // she approved: dropped
        ("opsbot", "bob", None, false),        // not hers: stays
        ("opsbot", "ann", Some("bob"), true),  // spent, history: stays
        ("devbot", "ann", None, false),        // another team's agent: stays
    ];
    let mut ids = Vec::new();
    for (i, (a, req, appr, spent)) in rows.iter().enumerate() {
        let id = Uuid::new_v4();
        sqlx::query(
            "insert into approvals (tenant_id, id, agent, tool, args, args_hash, requested_by, approved_by, expires_at, used_at) \
             values ($1, $2, $3, 'mail.send', '{}', $4, $5, $6, $7, $8)",
        )
        .bind(t.as_str())
        .bind(id)
        .bind(*a)
        .bind(vec![i as u8; 32])
        .bind(*req)
        .bind(*appr)
        .bind(now + Duration::hours(1))
        .bind(spent.then_some(now))
        .execute(&mut *tx)
        .await
        .unwrap();
        ids.push(id);
    }
    store::set_team_member(&mut tx, &store_team("ops"), &member("ann"), false)
        .await
        .unwrap();
    let mut left: Vec<Uuid> = sqlx::query_scalar("select id from approvals")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    left.sort();
    let mut want = vec![ids[2], ids[3], ids[4]];
    want.sort();
    assert_eq!(left, want);
}

fn store_team(s: &str) -> mandate::ids::TeamId {
    mandate::ids::TeamId::parse(s).unwrap()
}

/// ORY-94: a deleted team's bots stop, and nothing granted or pending for them survives.
#[tokio::test]
#[ignore]
async fn deleting_a_team_disables_its_bots_and_voids_their_approvals() {
    let s = app_store().await;
    let t = tenant();
    let now = OffsetDateTime::now_utc();
    for (id, team) in [("opsbot", "ops"), ("devbot", "dev")] {
        seed(
            &t,
            "insert into agents (tenant_id, id, kind, owner_team) values ($1, $2, 'team', $3)",
            &[id, team],
        )
        .await;
        grant(
            &t,
            "agent",
            id,
            "mail.send",
            false,
            now + Duration::hours(1),
        )
        .await;
    }
    seed(
        &t,
        "insert into teams (tenant_id, id) values ($1, 'ops'), ($1, 'dev')",
        &[],
    )
    .await;
    let mut tx = s.begin(&t).await.unwrap();
    // (agent, spent): Ops' unspent approval is voided; spent ones and Dev's stay.
    let mut ids = Vec::new();
    for (i, (a, spent)) in [("opsbot", false), ("opsbot", true), ("devbot", false)]
        .into_iter()
        .enumerate()
    {
        let id = Uuid::new_v4();
        sqlx::query(
            "insert into approvals (tenant_id, id, agent, tool, args, args_hash, requested_by, expires_at, used_at) \
             values ($1, $2, $3, 'mail.send', '{}', $4, 'ann', $5, $6)",
        )
        .bind(t.as_str())
        .bind(id)
        .bind(a)
        .bind(vec![i as u8; 32])
        .bind(now + Duration::hours(1))
        .bind(spent.then_some(now))
        .execute(&mut *tx)
        .await
        .unwrap();
        ids.push(id);
    }
    store::delete_team(&mut tx, &store_team("ops"))
        .await
        .unwrap();
    let mut left: Vec<Uuid> = sqlx::query_scalar("select id from approvals")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    left.sort();
    let mut want = vec![ids[1], ids[2]];
    want.sort();
    assert_eq!(left, want);
    let grants: Vec<String> = sqlx::query_scalar("select principal_id from grants")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(grants, ["devbot"]);
    assert!(
        store::agent_parents(&mut tx, &agent("opsbot"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        store::agent_parents(&mut tx, &agent("devbot"))
            .await
            .unwrap()
            .is_some()
    );
    let reason: Option<String> =
        sqlx::query_scalar("select disabled_reason from agents where id = 'opsbot'")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(reason.as_deref(), Some("owner_removed"));
}
