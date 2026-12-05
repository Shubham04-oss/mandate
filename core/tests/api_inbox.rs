//! `/v1/inbox` and `/v1/inbox/count`. Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::{admin_pool, app_store};
use http::StatusCode;
use mandate::api::approvals::{Decision, decide_approval};
use mandate::events::{AnswerPath, AnswerVia, Audience};
use mandate::ids::{AgentId, TenantId};
use mandate::pending::{self, requests};
use mandate::store::Store;
use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

const QUESTION: &str = "Is the secret launch deck ready?";

/// Ann owns `ann-bot`, Bob `bob-bot`; Ann, Cy and Dee are on team `eng` with `eng-bot`; Dee is
/// an org admin.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", false).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cy", "Cy Ng", false).await;
    add_member(s, &t, "dee", "Dee Ko", true).await;
    personal_agent(s, &t, "ann-bot", "ann").await;
    personal_agent(s, &t, "bob-bot", "bob").await;
    team_agent(s, &t, "eng-bot", "eng", &["ann", "cy", "dee"]).await;
    t
}

/// `from`'s agent asks `to` the question; returns the request.
async fn question(s: &Store, t: &TenantId, agent: &str, from: &str, to: &str) -> Uuid {
    let id = Uuid::new_v4();
    let (agent, from, to) = (AgentId::parse(agent).unwrap(), member(from), member(to));
    let mut tx = s.begin(t).await.unwrap();
    requests::create_request(
        &mut tx,
        &requests::Ask {
            id,
            agent: &agent,
            from: &from,
            to: &to,
            conversation: None,
            space: None,
            question: QUESTION,
            hop: 0,
            parent: None,
            expires_at: OffsetDateTime::now_utc() + requests::TTL,
        },
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

/// `member`'s agent hands them its browser; returns (task, session).
async fn handoff(s: &Store, t: &TenantId, member_id: &str, agent: &str) -> (Uuid, Uuid) {
    let session = Uuid::new_v4();
    sqlx::query(
        "insert into browser_sessions (tenant_id, id, agent, member, backend_session, \
         page_target, hosts, state, expires_at) values ($1, $2, $3, $4, 'be', 'target', \
         array['docs.test'], 'human', now() + interval '30 minutes')",
    )
    .bind(t.as_str())
    .bind(session)
    .bind(agent)
    .bind(member_id)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let task = Uuid::new_v4();
    let (agent, by) = (AgentId::parse(agent).unwrap(), member(member_id));
    let mut tx = s.begin(t).await.unwrap();
    let n = pending::New {
        id: task,
        kind: pending::Kind::ToolTask,
        agent: &agent,
        requested_by: &by,
        conversation: None,
        space: None,
        expires_at: OffsetDateTime::now_utc() + Duration::minutes(30),
    };
    pending::create_handoff(&mut tx, &n, session).await.unwrap();
    tx.commit().await.unwrap();
    (task, session)
}

/// A schedule of `by`'s on `agent` whose run just failed; returns (schedule, run).
async fn failed_run(t: &TenantId, agent: &str, by: &str) -> (Uuid, Uuid) {
    let (schedule, run) = (Uuid::new_v4(), Uuid::new_v4());
    let pool = admin_pool().await;
    sqlx::query(
        "insert into schedules (tenant_id, id, agent, created_by, title, prompt, cron, timezone, \
         target, run_mode, state) values ($1, $2, $3, $4, 't', 'p', '0 9 * * *', 'UTC', 'web', \
         'read_only', 'active')",
    )
    .bind(t.as_str())
    .bind(schedule)
    .bind(agent)
    .bind(by)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "insert into schedule_runs (tenant_id, id, schedule, scheduled_for, outcome, started_at) \
         values ($1, $2, $3, now(), 'failed', now() - interval '1 minute')",
    )
    .bind(t.as_str())
    .bind(run)
    .bind(schedule)
    .execute(&pool)
    .await
    .unwrap();
    (schedule, run)
}

/// A grant to `principal` of `kind` ending `ends_in` from now; returns its id.
async fn grant(t: &TenantId, kind: &str, principal: &str, tool: &str, ends_in: Duration) -> Uuid {
    sqlx::query_scalar(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, \
         granted_by) values ($1, $2, $3, $4, false, $5, 'dee') returning id",
    )
    .bind(t.as_str())
    .bind(kind)
    .bind(principal)
    .bind(tool)
    .bind(OffsetDateTime::now_utc() + ends_in)
    .fetch_one(&admin_pool().await)
    .await
    .unwrap()
}

async fn inbox(app: &App, t: &TenantId, who: &str, query: &str) -> Vec<Value> {
    let (s, body) = call(
        app,
        "GET",
        &format!("/v1/inbox{query}"),
        Some((t, who)),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{body}");
    body["items"].as_array().unwrap().clone()
}

fn ids(items: &[Value]) -> Vec<String> {
    items
        .iter()
        .map(|i| i["id"].as_str().unwrap().to_owned())
        .collect()
}

/// Every tab's list for `who`, checked against `/v1/inbox/count`.
async fn tabs(app: &App, t: &TenantId, who: &str) -> [Vec<String>; 3] {
    let lists = [
        ids(&inbox(app, t, who, "").await),
        ids(&inbox(app, t, who, "?tab=fyi").await),
        ids(&inbox(app, t, who, "?tab=done").await),
    ];
    let (s, c) = call(app, "GET", "/v1/inbox/count", Some((t, who)), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(c["needs_you"], lists[0].len(), "{who}: {c}");
    assert_eq!(c["fyi"], lists[1].len(), "{who}: {c}");
    assert_eq!(c["done"], lists[2].len(), "{who}: {c}");
    let by_type: u64 = c["needs_you_by_type"]
        .as_object()
        .unwrap()
        .values()
        .map(|n| n.as_u64().unwrap())
        .sum();
    assert_eq!(by_type as usize, lists[0].len());
    lists
}

#[tokio::test]
#[ignore]
async fn each_type_reaches_the_right_member_only() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let mine = ask(&s, &t, "ann-bot", "ann", json!({ "n": 1 })).await;
    let team = ask(&s, &t, "eng-bot", "ann", json!({ "n": 2 })).await;
    let q = question(&s, &t, "bob-bot", "bob", "ann").await;
    let (task, session) = handoff(&s, &t, "bob", "bob-bot").await;
    let (_, run) = failed_run(&t, "bob-bot", "bob").await;
    let cy_grant = grant(&t, "member", "cy", "web.read_page", Duration::days(1)).await;
    // Ending in ten days: not yet anyone's concern.
    grant(&t, "member", "cy", "web.submit_form", Duration::days(10)).await;

    let [needs, fyi, done] = tabs(&app, &t, "ann").await;
    assert_eq!(needs, [format!("question:{q}"), format!("approval:{mine}")]);
    // Her own ask of the team bot waits on its other members.
    assert_eq!(fyi, [format!("approval:{team}")]);
    assert!(done.is_empty());

    let [needs, fyi, _] = tabs(&app, &t, "bob").await;
    assert_eq!(
        needs,
        [format!("handoff:{task}"), format!("run_failed:{run}")]
    );
    assert_eq!(fyi, [format!("question:{q}")]);

    let [needs, fyi, _] = tabs(&app, &t, "cy").await;
    assert_eq!(needs, [format!("approval:{team}")]);
    // Grants are seen by org admins only, as in `/v1/grants`: not by the member they are for.
    assert!(fyi.is_empty(), "{fyi:?}");

    let [needs, ..] = tabs(&app, &t, "dee").await;
    assert_eq!(
        needs,
        [
            format!("approval:{team}"),
            format!("grant_ending:{cy_grant}")
        ]
    );

    // A member of another tenant with the same id sees none of it.
    let other = tenant();
    add_member(&s, &other, "ann", "Ann Lee", true).await;
    assert!(tabs(&app, &other, "ann").await.iter().all(Vec::is_empty));

    // Each item names its agent, owner, team and where to go, never the question's words.
    let items = inbox(&app, &t, "ann", "").await;
    let body = Value::Array(items.clone()).to_string();
    assert!(!body.contains("secret launch deck"), "{body}");
    assert_eq!(items[0]["type"], "question");
    assert_eq!(
        items[0]["agent"],
        json!({ "id": "bob-bot", "name": "Atlas" })
    );
    assert_eq!(items[0]["owner"], json!({ "id": "bob", "name": "Bob Ray" }));
    assert_eq!(items[0]["link"], format!("/requests/{q}"));
    assert_eq!(items[1]["summary"], "Approve web.submit_form");
    assert_eq!(items[1]["link"], format!("/approvals/{mine}"));
    let cy = inbox(&app, &t, "cy", "").await;
    assert_eq!(cy[0]["team"], json!({ "id": "eng", "name": "eng" }));
    assert_eq!(cy[0]["owner"], Value::Null);
    let bob = inbox(&app, &t, "bob", "?type=handoff").await;
    assert_eq!(bob.len(), 1);
    assert_eq!(bob[0]["link"], format!("/browser/{session}"));
    let dee = inbox(&app, &t, "dee", "?type=grant_ending").await;
    assert_eq!(dee[0]["grant"], cy_grant.to_string());
    assert_eq!(dee[0]["tool"], "web.read_page");
}

#[tokio::test]
#[ignore]
async fn settled_items_move_to_done_with_who_settled_them() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let team = ask(&s, &t, "eng-bot", "ann", json!({ "n": 1 })).await;
    let mine = ask(&s, &t, "ann-bot", "ann", json!({ "n": 2 })).await;
    let q = question(&s, &t, "bob-bot", "bob", "ann").await;
    let (schedule, run) = failed_run(&t, "bob-bot", "bob").await;
    let g = grant(&t, "member", "cy", "web.read_page", Duration::days(1)).await;

    // Dee decides the team bot's ask: Cy, who could have, sees it settled by Dee.
    let mut tx = s.begin(&t).await.unwrap();
    let now = OffsetDateTime::now_utc();
    let web = mandate::channels::ChannelKind::Web;
    decide_approval(&mut tx, team, &member("dee"), Decision::Denied, now, web)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let [needs, _, done] = tabs(&app, &t, "cy").await;
    assert!(needs.is_empty());
    assert_eq!(done, [format!("approval:{team}")]);
    let item = &inbox(&app, &t, "cy", "?tab=done").await[0];
    assert_eq!(item["resolution"]["how"], "denied");
    assert_eq!(
        item["resolution"]["by"],
        json!({ "id": "dee", "name": "Dee Ko" })
    );

    // Ann's own approval expires; she answers Bob's question.
    exec(
        &s,
        &t,
        "update approvals set expires_at = now() - interval '1 second' where tenant_id = $1 and id = $2::uuid",
        &[&mine.to_string()],
    )
    .await;
    let mut tx = s.begin(&t).await.unwrap();
    let ann = member("ann");
    let a = requests::Answer {
        by: &ann,
        text: Some("Yes"),
        audience: Some(Audience::Asker),
        via: AnswerVia::Direct,
        path: AnswerPath::Own,
    };
    requests::answer(&mut tx, q, &a).await.unwrap().unwrap();
    tx.commit().await.unwrap();
    let [needs, fyi, done] = tabs(&app, &t, "ann").await;
    assert!(needs.is_empty() && fyi.is_empty(), "{needs:?} {fyi:?}");
    assert_eq!(done.len(), 3);
    let done = inbox(&app, &t, "ann", "?tab=done").await;
    let by_id = |id: String| done.iter().find(|i| i["id"] == id).unwrap().clone();
    assert_eq!(
        by_id(format!("approval:{mine}"))["resolution"]["how"],
        "expired"
    );
    let answered = by_id(format!("question:{q}"));
    assert_eq!(answered["resolution"]["how"], "answered");
    assert_eq!(answered["resolution"]["by"]["id"], "ann");
    // The asker sees it settled too.
    let [_, fyi, done] = tabs(&app, &t, "bob").await;
    assert!(fyi.is_empty());
    assert!(done.contains(&format!("question:{q}")));

    // A later run of the schedule starting settles the failed one.
    sqlx::query(
        "insert into schedule_runs (tenant_id, id, schedule, scheduled_for, outcome) \
         values ($1, $2, $3, now() + interval '1 hour', 'started')",
    )
    .bind(t.as_str())
    .bind(Uuid::new_v4())
    .bind(schedule)
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let [needs, _, done] = tabs(&app, &t, "bob").await;
    assert!(!needs.contains(&format!("run_failed:{run}")));
    assert!(done.contains(&format!("run_failed:{run}")));

    // A grant that ended is done for the admin.
    sqlx::query("update grants set expires_at = now() - interval '1 minute' where tenant_id = $1 and id = $2")
        .bind(t.as_str())
        .bind(g)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    let [needs, _, done] = tabs(&app, &t, "dee").await;
    assert!(!needs.contains(&format!("grant_ending:{g}")));
    assert!(done.contains(&format!("grant_ending:{g}")));
}

#[tokio::test]
#[ignore]
async fn the_team_filter_and_the_cursor_narrow_and_page_the_list() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let mut want = vec![];
    for n in 0..55 {
        want.push(format!(
            "approval:{}",
            seed_ask(&t, "ann-bot", "ann", json!({ "n": n })).await
        ));
    }
    let team = ask(&s, &t, "eng-bot", "cy", json!({ "n": "team" })).await;
    want.push(format!("approval:{team}"));
    want.reverse();

    let mut seen = vec![];
    let mut query = String::new();
    loop {
        let (st, body) = call(
            &app,
            "GET",
            &format!("/v1/inbox{query}"),
            Some((&t, "ann")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        seen.extend(ids(body["items"].as_array().unwrap()));
        match body["next"].as_str() {
            Some(c) => query = format!("?cursor={c}"),
            None => break,
        }
    }
    assert_eq!(seen, want);

    let eng = inbox(&app, &t, "ann", "?team=eng").await;
    assert_eq!(ids(&eng), [format!("approval:{team}")]);
    let (st, c) = call(
        &app,
        "GET",
        "/v1/inbox/count?team=eng",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(c["needs_you"], 1);
    assert!(inbox(&app, &t, "ann", "?team=ops").await.is_empty());
    assert!(
        inbox(&app, &t, "ann", "?type=standing_suggestion")
            .await
            .is_empty()
    );

    for bad in [
        "?tab=you",
        "?type=approvals",
        "?cursor=nope",
        "?team=a%20b",
        "?other=1",
    ] {
        let (st, _) = call(
            &app,
            "GET",
            &format!("/v1/inbox{bad}"),
            Some((&t, "ann")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (st, _) = call(&app, "GET", "/v1/inbox", None, None).await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    let (st, _) = call(
        &app,
        "GET",
        "/v1/inbox/count?team=a%20b",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    // A cursor past the last item is an empty last page.
    let past = format!("?cursor=0.approval:{}", Uuid::nil());
    let (st, body) = call(
        &app,
        "GET",
        &format!("/v1/inbox{past}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["items"], json!([]));
    assert_eq!(body["next"], Value::Null);
}

#[tokio::test]
#[ignore]
async fn a_disabled_agents_approval_stays_with_its_requester_only() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let team = ask(&s, &t, "eng-bot", "ann", json!({})).await;
    admin_exec(
        "update agents set disabled = true where tenant_id = $1 and id = 'eng-bot'",
        &[t.as_str()],
    )
    .await;
    // Nobody may decide it now, as in `/v1/approvals`: Cy no longer sees it, Ann still waits.
    assert!(tabs(&app, &t, "cy").await.iter().all(Vec::is_empty));
    let [needs, fyi, _] = tabs(&app, &t, "ann").await;
    assert!(needs.is_empty());
    assert_eq!(fyi, [format!("approval:{team}")]);
}

#[tokio::test]
#[ignore]
async fn many_settled_approvals_never_hide_a_pending_one() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    let old = ask(&s, &t, "ann-bot", "ann", json!({ "n": "old" })).await;
    for n in 0..205 {
        seed_ask(&t, "ann-bot", "ann", json!({ "n": n })).await;
    }
    exec(
        &s,
        &t,
        "update approvals set denied_by = 'ann', denied_at = now() where tenant_id = $1 and id <> $2::uuid",
        &[&old.to_string()],
    )
    .await;
    let needs = ids(&inbox(&app, &t, "ann", "").await);
    assert_eq!(needs, [format!("approval:{old}")]);
    let (_, c) = call(&app, "GET", "/v1/inbox/count", Some((&t, "ann")), None).await;
    assert_eq!(c["needs_you"], 1);
    assert_eq!(c["done"], 200);
}
