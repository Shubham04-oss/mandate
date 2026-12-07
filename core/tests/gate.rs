//! Live tests: need DATABASE_URL (a superuser), run with `--ignored`.
mod common;
use common::{admin_pool, app_store};
use mandate::assertion::Assertion;
use mandate::gate::{Outcome, args_hash, authorize, list};
use mandate::ids::{AgentId, MemberId, TenantId, ToolId};
use mandate::policy::{Decision, Effect, Policy};
use mandate::store::{self, Store};
use serde_json::json;
use std::path::Path;
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

fn policy() -> Policy {
    Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap()
}
fn tenant() -> TenantId {
    TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap()
}
fn tool(s: &str) -> ToolId {
    ToolId::parse(s).unwrap()
}
fn who(t: &TenantId) -> Assertion {
    Assertion {
        tenant: t.clone(),
        member: Some(MemberId::parse("ann").unwrap()),
        agent: AgentId::parse("bot").unwrap(),
        space: None,
        principal: None,
        run: None,
        conversation: None,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: 0,
    }
}

/// Seeds agent `bot` owned by `ann`, with a live grant on each given tool.
async fn seed(t: &TenantId, grants: &[&str], standing: bool) {
    let mut tx = admin_pool().await.begin().await.unwrap();
    sqlx::query("insert into agents (tenant_id, id, kind, owner_member) values ($1, 'bot', 'personal', 'ann')")
        .bind(t.as_str())
        .execute(&mut *tx)
        .await
        .unwrap();
    for g in grants {
        sqlx::query(
            "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
             values ($1, 'agent', 'bot', $2, $3, $4, 'admin')",
        )
        .bind(t.as_str())
        .bind(g)
        .bind(standing)
        .bind(OffsetDateTime::now_utc() + Duration::hours(1))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

async fn audit_rows(s: &Store, t: &TenantId) -> Vec<(String, Option<String>)> {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_as("select decision, reason from audit order by id")
        .fetch_all(&mut *tx)
        .await
        .unwrap()
}

/// (decision, approval_id, approved_by) of each audit row, oldest first.
async fn audit_approvals(s: &Store, t: &TenantId) -> Vec<(String, Option<Uuid>, Option<String>)> {
    let mut tx = s.begin(t).await.unwrap();
    sqlx::query_as("select decision, approval_id, approved_by from audit order by id")
        .fetch_all(&mut *tx)
        .await
        .unwrap()
}

#[test]
fn args_hash_ignores_key_order_and_whitespace() {
    let a: serde_json::Value =
        serde_json::from_str(r#"{"a": 1, "b": {"x": [1, 2], "y": "z"}}"#).unwrap();
    let b: serde_json::Value = serde_json::from_str(r#"{"b":{"y":"z","x":[1,2]},"a":1}"#).unwrap();
    assert_eq!(args_hash(&a), args_hash(&b));
    assert_ne!(args_hash(&a), args_hash(&json!({"a": 2})));
    assert_ne!(args_hash(&json!([1, 2])), args_hash(&json!([2, 1])));
}

#[tokio::test]
#[ignore]
async fn read_under_grant_runs_and_is_audited() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["docs.read"], false).await;
    let now = OffsetDateTime::now_utc();
    let out = authorize(
        &s,
        &policy(),
        &who(&t),
        &tool("docs.read"),
        Effect::Read,
        &json!({}),
        now,
    )
    .await;
    assert_eq!(out, Outcome::Run);
    assert_eq!(audit_rows(&s, &t).await, vec![("run".to_owned(), None)]);
    // Unattended: no approval spent, none recorded.
    assert_eq!(
        audit_approvals(&s, &t).await,
        vec![("run".to_owned(), None, None)]
    );

    // No grant: refused and audited.
    let out = authorize(
        &s,
        &policy(),
        &who(&t),
        &tool("docs.other"),
        Effect::Read,
        &json!({}),
        now,
    )
    .await;
    assert_eq!(out, Outcome::Refuse { reason: "no_grant" });
    let rows = audit_rows(&s, &t).await;
    assert_eq!(rows[1], ("refuse".to_owned(), Some("no_grant".to_owned())));

    // list: only what is not refused.
    let catalog = [
        (tool("docs.read"), Effect::Read),
        (tool("docs.other"), Effect::Read),
    ];
    let l = list(&s, &policy(), &who(&t), &catalog, now).await;
    assert_eq!(l, vec![(tool("docs.read"), Decision::Run)]);
}

#[tokio::test]
#[ignore]
async fn every_call_records_the_conversation_it_was_made_in() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["docs.read", "mail.send"], true).await;
    let now = OffsetDateTime::now_utc();
    let chat = Uuid::new_v4();
    let in_chat = Assertion {
        conversation: Some(chat),
        ..who(&t)
    };
    let calls = [
        ("docs.read", Effect::Read),
        ("mail.send", Effect::External),
        ("docs.other", Effect::Read),
    ];
    for w in [&in_chat, &who(&t)] {
        for (tl, effect) in calls {
            authorize(&s, &policy(), w, &tool(tl), effect, &json!({}), now).await;
        }
    }
    let mut tx = s.begin(&t).await.unwrap();
    let rows: Vec<(String, Option<Uuid>)> =
        sqlx::query_as("select decision, conversation from audit order by id")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    let row = |d: &str, c| (d.to_owned(), c);
    assert_eq!(
        rows,
        [
            row("run", Some(chat)),
            row("ask", Some(chat)),
            row("refuse", Some(chat)),
            row("run", None),
            row("ask", None),
            row("refuse", None),
        ]
    );
}

#[tokio::test]
#[ignore]
async fn external_asks_then_runs_once_after_approval() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["mail.send"], true).await;
    let args = json!({"to": "a@b.c"});
    let now = OffsetDateTime::now_utc();
    let (p, w, tl) = (policy(), who(&t), tool("mail.send"));
    let call = || authorize(&s, &p, &w, &tl, Effect::External, &args, now);

    let Outcome::Ask { approval } = call().await else {
        panic!("expected ask")
    };
    let mut tx = s.begin(&t).await.unwrap();
    // The approver can be shown exactly what the call will do.
    let d = store::approval_details(&mut tx, approval)
        .await
        .unwrap()
        .unwrap();
    assert_eq!((d.tool, d.args), (tool("mail.send"), args.clone()));
    assert!(
        common::approve(&mut tx, approval, &MemberId::parse("ann").unwrap())
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();

    assert_eq!(call().await, Outcome::Run);
    // Single use: the same call asks again.
    assert!(matches!(call().await, Outcome::Ask { .. }));
    let decisions: Vec<String> = audit_rows(&s, &t).await.into_iter().map(|r| r.0).collect();
    // The approval itself is audited between the ask and the run it allowed.
    assert_eq!(decisions, ["ask", "approved", "run", "ask"]);
    // The ask records the approval it opened, so the feed can show how it ended.
    assert_eq!(
        audit_approvals(&s, &t).await[0],
        ("ask".to_owned(), Some(approval), None)
    );
    // The run that spent the approval records which one and who gave it.
    assert_eq!(
        audit_approvals(&s, &t).await[2],
        ("run".to_owned(), Some(approval), Some("ann".to_owned()))
    );

    // list reports Ask without consuming or creating approvals.
    let l = list(
        &s,
        &policy(),
        &who(&t),
        &[(tool("mail.send"), Effect::External)],
        now,
    )
    .await;
    assert_eq!(l, vec![(tool("mail.send"), Decision::Ask)]);
}

#[tokio::test]
#[ignore]
async fn cross_tenant_agent_is_refused() {
    let s = app_store().await;
    let (a, b) = (tenant(), tenant());
    seed(&b, &["docs.read"], false).await;
    let now = OffsetDateTime::now_utc();
    let out = authorize(
        &s,
        &policy(),
        &who(&a),
        &tool("docs.read"),
        Effect::Read,
        &json!({}),
        now,
    )
    .await;
    assert_eq!(
        out,
        Outcome::Refuse {
            reason: "unknown_agent"
        }
    );
    assert_eq!(
        audit_rows(&s, &a).await,
        vec![("refuse".to_owned(), Some("unknown_agent".to_owned()))]
    );
    assert!(audit_rows(&s, &b).await.is_empty());
}

#[tokio::test]
#[ignore]
async fn database_down_refuses() {
    // Lazy pool on a closed port: the first query fails.
    let pool = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(std::time::Duration::from_secs(1))
        .connect_lazy("postgres://x:y@127.0.0.1:1/none")
        .unwrap();
    let s = Store::from_pool(pool);
    let t = tenant();
    let out = authorize(
        &s,
        &policy(),
        &who(&t),
        &tool("docs.read"),
        Effect::Read,
        &json!({}),
        OffsetDateTime::now_utc(),
    )
    .await;
    assert_eq!(out, Outcome::Refuse { reason: "internal" });
}

fn as_member(t: &TenantId, m: &str) -> Assertion {
    Assertion {
        member: Some(MemberId::parse(m).unwrap()),
        agent: AgentId::parse("tbot").unwrap(),
        ..who(t)
    }
}

/// Seeds team agent `tbot` owned by team `ops` (members ann and bob), with a standing grant on `tool`.
async fn seed_team(t: &TenantId, tool: &str) {
    let mut tx = admin_pool().await.begin().await.unwrap();
    for q in [
        "insert into agents (tenant_id, id, kind, owner_team) values ($1, 'tbot', 'team', 'ops')",
        // Team rows need their team and members (ORY-93 step 4's foreign keys).
        "insert into teams (tenant_id, id) values ($1, 'ops')",
        "insert into members (tenant_id, id) values ($1, 'ann'), ($1, 'bob') on conflict do nothing",
        "insert into team_members (tenant_id, team_id, member_id) values ($1, 'ops', 'ann'), ($1, 'ops', 'bob')",
    ] {
        sqlx::query(q)
            .bind(t.as_str())
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, granted_by) \
         values ($1, 'agent', 'tbot', $2, true, $3, 'admin')",
    )
    .bind(t.as_str())
    .bind(tool)
    .bind(OffsetDateTime::now_utc() + Duration::hours(1))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

async fn approve_as(s: &Store, t: &TenantId, approval: Uuid, m: &str) {
    let mut tx = s.begin(t).await.unwrap();
    assert!(
        common::approve(&mut tx, approval, &MemberId::parse(m).unwrap())
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
}

#[tokio::test]
#[ignore]
async fn removed_team_member_is_refused_on_the_next_call() {
    let s = app_store().await;
    let t = tenant();
    seed_team(&t, "docs.read").await;
    let (p, w, tl, now) = (
        policy(),
        as_member(&t, "ann"),
        tool("docs.read"),
        OffsetDateTime::now_utc(),
    );
    let args = json!({});
    let call = || authorize(&s, &p, &w, &tl, Effect::Read, &args, now);
    assert_eq!(call().await, Outcome::Run);

    let mut tx = s.begin(&t).await.unwrap();
    store::set_team_member(
        &mut tx,
        &mandate::ids::TeamId::parse("ops").unwrap(),
        &MemberId::parse("ann").unwrap(),
        false,
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();

    assert_eq!(
        call().await,
        Outcome::Refuse {
            reason: "not_member"
        }
    );
    assert_eq!(
        audit_rows(&s, &t).await[1],
        ("refuse".to_owned(), Some("not_member".to_owned()))
    );
    let l = list(&s, &p, &w, &[(tool("docs.read"), Effect::Read)], now).await;
    assert!(l.is_empty());
}

#[tokio::test]
#[ignore]
async fn approval_is_spent_only_by_its_requester() {
    let s = app_store().await;
    let t = tenant();
    seed_team(&t, "mail.send").await;
    let (p, tl, now) = (policy(), tool("mail.send"), OffsetDateTime::now_utc());
    let args = json!({"to": "a@b.c"});
    let (ann, bob) = (as_member(&t, "ann"), as_member(&t, "bob"));

    let Outcome::Ask { approval } =
        authorize(&s, &p, &ann, &tl, Effect::External, &args, now).await
    else {
        panic!("expected ask")
    };
    approve_as(&s, &t, approval, "bob").await;

    // Bob cannot spend Ann's approval, even with the same args on the same bot.
    let bob_out = authorize(&s, &p, &bob, &tl, Effect::External, &args, now).await;
    assert!(
        matches!(bob_out, Outcome::Ask { approval: a } if a != approval),
        "{bob_out:?}"
    );
    assert_eq!(
        authorize(&s, &p, &ann, &tl, Effect::External, &args, now).await,
        Outcome::Run
    );
}

#[tokio::test]
#[ignore]
async fn repeated_ask_reuses_the_pending_approval() {
    let s = app_store().await;
    let t = tenant();
    seed_team(&t, "mail.send").await;
    let (p, w, tl, now) = (
        policy(),
        as_member(&t, "ann"),
        tool("mail.send"),
        OffsetDateTime::now_utc(),
    );
    let args = json!({"to": "a@b.c"});
    let call = || authorize(&s, &p, &w, &tl, Effect::External, &args, now);

    let (Outcome::Ask { approval: a }, Outcome::Ask { approval: b }) = (call().await, call().await)
    else {
        panic!("expected two asks")
    };
    assert_eq!(a, b);
    let mut tx = s.begin(&t).await.unwrap();
    let n: i64 = sqlx::query_scalar("select count(*) from approvals")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(n, 1);
    // Both asks are still audited.
    let decisions: Vec<String> = audit_rows(&s, &t).await.into_iter().map(|r| r.0).collect();
    assert_eq!(decisions, ["ask", "ask"]);
}

#[tokio::test]
#[ignore]
async fn approval_covers_only_its_exact_args() {
    let s = app_store().await;
    let t = tenant();
    seed_team(&t, "mail.send").await;
    let (p, w, tl, now) = (
        policy(),
        as_member(&t, "ann"),
        tool("mail.send"),
        OffsetDateTime::now_utc(),
    );
    let (a, b) = (json!({"to": "a@b.c"}), json!({"to": "evil@x.y"}));

    let Outcome::Ask { approval } = authorize(&s, &p, &w, &tl, Effect::External, &a, now).await
    else {
        panic!("expected ask")
    };
    // A teammate approves: the requester may not approve their own team request.
    approve_as(&s, &t, approval, "bob").await;

    assert!(matches!(
        authorize(&s, &p, &w, &tl, Effect::External, &b, now).await,
        Outcome::Ask { .. }
    ));
    assert_eq!(
        authorize(&s, &p, &w, &tl, Effect::External, &a, now).await,
        Outcome::Run
    );
}

#[tokio::test]
#[ignore]
async fn approval_dies_with_approver_membership() {
    let s = app_store().await;
    let t = tenant();
    seed_team(&t, "mail.send").await;
    let (p, w, tl, now) = (
        policy(),
        as_member(&t, "ann"),
        tool("mail.send"),
        OffsetDateTime::now_utc(),
    );
    let args = json!({"to": "a@b.c"});
    let ask = || async {
        match authorize(&s, &p, &w, &tl, Effect::External, &args, now).await {
            Outcome::Ask { approval } => approval,
            o => panic!("expected ask, got {o:?}"),
        }
    };
    let ops = mandate::ids::TeamId::parse("ops").unwrap();
    let bob = MemberId::parse("bob").unwrap();
    let set_bob = |present| {
        let (s, t, ops, bob) = (&s, &t, &ops, &bob);
        async move {
            let mut tx = s.begin(t).await.unwrap();
            store::set_team_member(&mut tx, ops, bob, present)
                .await
                .unwrap();
            tx.commit().await.unwrap();
        }
    };

    // Bob approves, then leaves the team: his approval no longer lets Ann run.
    approve_as(&s, &t, ask().await, "bob").await;
    set_bob(false).await;
    ask().await;

    // Even if his membership goes some other way, spending checks he is still allowed.
    set_bob(true).await;
    approve_as(&s, &t, ask().await, "bob").await;
    sqlx::query("delete from team_members where tenant_id = $1 and member_id = 'bob'")
        .bind(t.as_str())
        .execute(&admin_pool().await)
        .await
        .unwrap();
    ask().await;
}

#[tokio::test]
#[ignore]
async fn a_team_requesters_own_approval_is_never_spent() {
    let s = app_store().await;
    let t = tenant();
    seed_team(&t, "mail.send").await;
    let (p, w, tl, now) = (
        policy(),
        as_member(&t, "ann"),
        tool("mail.send"),
        OffsetDateTime::now_utc(),
    );
    let args = json!({"to": "a@b.c"});
    let Outcome::Ask { approval } = authorize(&s, &p, &w, &tl, Effect::External, &args, now).await
    else {
        panic!("expected ask")
    };
    // Written past the decide rule, as a row from before it would be.
    sqlx::query("update approvals set approved_by = 'ann', approved_at = now() where id = $1")
        .bind(approval)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    assert!(matches!(
        authorize(&s, &p, &w, &tl, Effect::External, &args, now).await,
        Outcome::Ask { .. }
    ));
}

// ---- multiplayer (docs/channels.md, section 4) ----

/// `bob` speaking to ann's `bot` in channel space `sp-1`: a member of the org who may not use it.
fn guest(t: &TenantId, space: Option<&str>) -> Assertion {
    Assertion {
        member: Some(MemberId::parse("bob").unwrap()),
        space: space.map(|s| mandate::ids::SpaceId::parse(s).unwrap()),
        ..who(t)
    }
}

async fn add_members(t: &TenantId, ids: &[&str]) {
    for m in ids {
        sqlx::query("insert into members (tenant_id, id) values ($1, $2)")
            .bind(t.as_str())
            .bind(m)
            .execute(&admin_pool().await)
            .await
            .unwrap();
    }
}

#[tokio::test]
#[ignore]
async fn a_guest_speakers_call_always_asks_the_agents_deciders() {
    let s = app_store().await;
    let t = tenant();
    // A standing grant: the owner's own calls of any effect but external and delete run.
    seed(&t, &["docs.read", "docs.write"], true).await;
    add_members(&t, &["ann", "bob"]).await;
    let now = OffsetDateTime::now_utc();
    let g = guest(&t, Some("sp-1"));
    for (tl, effect) in [("docs.read", Effect::Read), ("docs.write", Effect::Write)] {
        let out = authorize(&s, &policy(), &g, &tool(tl), effect, &json!({}), now).await;
        let Outcome::Ask { approval } = out else {
            panic!("{tl}: a guest's call ran unattended: {out:?}")
        };
        // The guest can never approve their own request; the agent's owner can.
        let mut tx = s.begin(&t).await.unwrap();
        assert!(
            !common::approve(&mut tx, approval, &MemberId::parse("bob").unwrap())
                .await
                .unwrap()
        );
        assert!(
            common::approve(&mut tx, approval, &MemberId::parse("ann").unwrap())
                .await
                .unwrap()
        );
        tx.commit().await.unwrap();
        // Approved, the guest's exact call runs once.
        let again = authorize(&s, &policy(), &g, &tool(tl), effect, &json!({}), now).await;
        assert_eq!(again, Outcome::Run, "{tl}");
    }
    // The owner's own read runs unattended, as before.
    let own = authorize(
        &s,
        &policy(),
        &who(&t),
        &tool("docs.read"),
        Effect::Read,
        &json!({}),
        now,
    )
    .await;
    assert_eq!(own, Outcome::Run);
    // The listing tells eve the same: ask for the guest.
    let l = list(&s, &policy(), &g, &[(tool("docs.read"), Effect::Read)], now).await;
    assert_eq!(l, vec![(tool("docs.read"), Decision::Ask)]);
    // Every row of a call in a space records the space.
    let mut tx = s.begin(&t).await.unwrap();
    let spaces: Vec<Option<String>> = sqlx::query_scalar(
        "select space from audit where member = 'bob' and decision in ('ask', 'run') order by id",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    assert_eq!(spaces, vec![Some("sp-1".to_owned()); 4]);
}

#[tokio::test]
#[ignore]
async fn a_non_user_outside_a_space_or_outside_the_org_is_refused() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["docs.read"], true).await;
    add_members(&t, &["ann", "bob"]).await;
    let now = OffsetDateTime::now_utc();
    let read = |w: Assertion| {
        let (s, p) = (s.clone(), policy());
        async move {
            authorize(
                &s,
                &p,
                &w,
                &tool("docs.read"),
                Effect::Read,
                &json!({}),
                now,
            )
            .await
        }
    };
    // On the web or a direct client there are no guests.
    assert_eq!(
        read(guest(&t, None)).await,
        Outcome::Refuse {
            reason: "not_member"
        }
    );
    // Someone who is not a member of this org is never a guest.
    let stranger = Assertion {
        member: Some(MemberId::parse("mallory").unwrap()),
        ..guest(&t, Some("sp-1"))
    };
    assert_eq!(
        read(stranger).await,
        Outcome::Refuse {
            reason: "not_member"
        }
    );
}

#[tokio::test]
#[ignore]
async fn guest_calls_follow_the_space_then_org_setting() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["docs.read"], true).await;
    add_members(&t, &["ann", "bob"]).await;
    let now = OffsetDateTime::now_utc();
    let set = |scope: &'static str, id: &'static str, value: &'static str| {
        let t = t.clone();
        async move {
            sqlx::query(
                "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
                 values ($1, $2, $3, 'spaces.guest_tool_calls', $4::jsonb, 'ann') \
                 on conflict (tenant_id, scope, scope_id, name) do update set value = excluded.value",
            )
            .bind(t.as_str())
            .bind(scope)
            .bind(id)
            .bind(value)
            .execute(&admin_pool().await)
            .await
            .unwrap();
        }
    };
    let read = |space: &'static str| {
        let (s, p, g) = (s.clone(), policy(), guest(&t, Some(space)));
        async move {
            authorize(
                &s,
                &p,
                &g,
                &tool("docs.read"),
                Effect::Read,
                &json!({}),
                now,
            )
            .await
        }
    };
    set("org", "", "\"refuse\"").await;
    assert_eq!(
        read("sp-1").await,
        Outcome::Refuse {
            reason: "guest_refused"
        }
    );
    // A space can ask where the org refuses.
    set("space", "sp-2", "\"ask\"").await;
    assert!(matches!(read("sp-2").await, Outcome::Ask { .. }));
    // A value the core cannot read is the stricter choice.
    set("space", "sp-3", "\"maybe\"").await;
    assert_eq!(
        read("sp-3").await,
        Outcome::Refuse {
            reason: "guest_refused"
        }
    );
    // The owner is never affected by the guest rule.
    let own = Assertion {
        space: Some(mandate::ids::SpaceId::parse("sp-1").unwrap()),
        ..who(&t)
    };
    let out = authorize(
        &s,
        &policy(),
        &own,
        &tool("docs.read"),
        Effect::Read,
        &json!({}),
        now,
    )
    .await;
    assert_eq!(out, Outcome::Run);
}

#[tokio::test]
#[ignore]
async fn an_agent_principal_without_a_live_run_is_refused_unaudited() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["docs.read"], true).await;
    // The contract's shape (tools.md 4.3): a run and no member.
    let agent = Assertion {
        principal: Some(mandate::assertion::PrincipalKind::Agent),
        member: None,
        run: Some(Uuid::new_v4()),
        ..who(&t)
    };
    let now = OffsetDateTime::now_utc();
    let out = authorize(
        &s,
        &policy(),
        &agent,
        &tool("docs.read"),
        Effect::Read,
        &json!({}),
        now,
    )
    .await;
    assert_eq!(
        out,
        Outcome::Refuse {
            reason: "agent_principal"
        }
    );
    let l = list(
        &s,
        &policy(),
        &agent,
        &[(tool("docs.read"), Effect::Read)],
        now,
    )
    .await;
    assert!(l.is_empty(), "{l:?}");
    // Nobody to account an unknown run to: refused without an audit row (gate.rs ponytail).
    assert_eq!(audit_rows(&s, &t).await, vec![]);
}

#[tokio::test]
#[ignore]
async fn asks_past_the_hourly_cap_are_refused_and_notify_nobody() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["mail.send"], true).await;
    let now = OffsetDateTime::now_utc();
    let (p, w, tl) = (policy(), who(&t), tool("mail.send"));
    let call = |n: i64, at: OffsetDateTime| {
        let (s, p, w, tl) = (&s, &p, &w, &tl);
        async move { authorize(s, p, w, tl, Effect::External, &json!({ "n": n }), at).await }
    };
    let mut first = None;
    for n in 0..store::ASKS_PER_HOUR {
        let Outcome::Ask { approval } = call(n, now).await else {
            panic!("ask {n} under the cap")
        };
        first.get_or_insert(approval);
    }
    assert_eq!(
        call(store::ASKS_PER_HOUR, now).await,
        Outcome::Refuse {
            reason: "too_many_asks"
        }
    );
    // The same call's open ask is still shown, not refused.
    assert_eq!(
        call(0, now).await,
        Outcome::Ask {
            approval: first.unwrap()
        }
    );
    let mut tx = s.begin(&t).await.unwrap();
    let (asked, notified): (i64, i64) = sqlx::query_as(
        "select (select count(*) from approvals), \
           (select count(*) from outbox where type = 'approval.requested.v1')",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(
        (asked, notified),
        (store::ASKS_PER_HOUR, store::ASKS_PER_HOUR)
    );
    drop(tx);
    let rows = audit_rows(&s, &t).await;
    assert!(rows.contains(&("refuse".to_owned(), Some("too_many_asks".to_owned()))));
    // Once the earlier asks have expired (an hour on), it may ask again.
    sqlx::query("update approvals set expires_at = $2 where tenant_id = $1")
        .bind(t.as_str())
        .bind(now)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    assert!(matches!(
        call(store::ASKS_PER_HOUR, now).await,
        Outcome::Ask { .. }
    ));
}

/// Answered asks free their slots: a member who approves each code.run is never cut off at the cap.
#[tokio::test]
#[ignore]
async fn answered_asks_do_not_count_toward_the_cap() {
    let s = app_store().await;
    let t = tenant();
    seed(&t, &["mail.send"], true).await;
    let now = OffsetDateTime::now_utc();
    let (p, w, tl) = (policy(), who(&t), tool("mail.send"));
    let call = |n: i64| {
        let (s, p, w, tl) = (&s, &p, &w, &tl);
        async move { authorize(s, p, w, tl, Effect::External, &json!({ "n": n }), now).await }
    };
    for n in 0..store::ASKS_PER_HOUR {
        assert!(matches!(call(n).await, Outcome::Ask { .. }), "ask {n}");
        // Answered and spent, as an approved call is.
        sqlx::query("update approvals set used_at = $2 where tenant_id = $1 and used_at is null")
            .bind(t.as_str())
            .bind(now)
            .execute(&admin_pool().await)
            .await
            .unwrap();
    }
    assert!(matches!(
        call(store::ASKS_PER_HOUR).await,
        Outcome::Ask { .. }
    ));
}
