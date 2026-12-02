//! The daily team digest (ORY-218). Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::{admin_pool, app_store};
use http::StatusCode;
use mandate::events::Actor;
use mandate::ids::{TeamId, TenantId};
use mandate::store::Store;
use mandate::{team_digest, teams};
use serde_json::{Value, json};
use std::sync::LazyLock;
use time::macros::time;
use time::{Date, Duration, OffsetDateTime};
use uuid::Uuid;

/// Today's run, at 03:00 UTC: its digests are for yesterday (`DAY`), which the inbox still shows,
/// since it picks digests by day. Fixed once, so a test that crosses midnight agrees with itself.
static NOW: LazyLock<OffsetDateTime> =
    LazyLock::new(|| OffsetDateTime::now_utc().replace_time(time!(03:00)));
static DAY: LazyLock<Date> = LazyLock::new(|| NOW.date().previous_day().unwrap());
static IN_DAY: LazyLock<OffsetDateTime> =
    LazyLock::new(|| DAY.with_time(time!(10:00)).assume_utc());
static DAY_BEFORE: LazyLock<OffsetDateTime> =
    LazyLock::new(|| DAY.midnight().assume_utc() - Duration::seconds(1));
static DAY_AFTER: LazyLock<OffsetDateTime> = LazyLock::new(|| NOW.date().midnight().assume_utc());

/// Ann and Cy are on `eng` (with `eng-bot`), Cy also on `ops` (with `ops-bot`); Bob owns
/// `bob-bot` and is on no team; Dee is an org admin on no team.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", false).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cy", "Cy Ng", false).await;
    add_member(s, &t, "dee", "Dee Ko", true).await;
    personal_agent(s, &t, "bob-bot", "bob").await;
    team_agent(s, &t, "eng-bot", "eng", &["ann", "cy"]).await;
    team_agent(s, &t, "ops-bot", "ops", &["cy"]).await;
    t
}

/// One gate decision of `agent`'s at `at`.
async fn audited(t: &TenantId, agent: &str, decision: &str, at: OffsetDateTime) {
    sqlx::query(
        "insert into audit (tenant_id, agent, member, tool, args_hash, decision, at) \
         values ($1, $2, 'ann', 'web.submit_form', '\\x00', $3, $4)",
    )
    .bind(t.as_str())
    .bind(agent)
    .bind(decision)
    .bind(at)
    .execute(&admin_pool().await)
    .await
    .unwrap();
}

/// An approval for `agent`, approved (`Some(true)`), denied (`Some(false)`) or left undecided
/// (`None`) at `at`, which is also when an undecided one expires.
async fn asked(t: &TenantId, agent: &str, decided: Option<bool>, at: OffsetDateTime) {
    let (approved, denied) = match decided {
        Some(true) => (Some("cy"), None),
        Some(false) => (None, Some("cy")),
        None => (None, None),
    };
    sqlx::query(
        "insert into approvals (tenant_id, id, agent, tool, args_hash, args, requested_by, \
         requested_at, expires_at, approved_by, approved_at, denied_by, denied_at) \
         values ($1, $2, $3, 'web.submit_form', '\\x00', '{}', 'ann', $4 - interval '1 hour', \
         $4, $5, case when $5::text is null then null else $4 end, \
         $6, case when $6::text is null then null else $4 end)",
    )
    .bind(t.as_str())
    .bind(Uuid::new_v4())
    .bind(agent)
    .bind(at)
    .bind(approved)
    .bind(denied)
    .execute(&admin_pool().await)
    .await
    .unwrap();
}

/// A member request `agent` asked, in `state`, settled at `at`.
async fn requested(t: &TenantId, agent: &str, state: &str, at: OffsetDateTime) {
    sqlx::query(
        "insert into pending_items (tenant_id, id, kind, agent, requested_by, state, expires_at, \
         created_at, settled_at) values ($1, $2, 'member_request', $3, 'ann', $4, \
         $5 + interval '1 day', $5 - interval '1 hour', \
         case when $4 in ('waiting', 'working') then null else $5 end)",
    )
    .bind(t.as_str())
    .bind(Uuid::new_v4())
    .bind(agent)
    .bind(state)
    .bind(at)
    .execute(&admin_pool().await)
    .await
    .unwrap();
}

async fn build(s: &Store, t: &TenantId) -> Vec<Uuid> {
    let mut tx = s.begin(t).await.unwrap();
    let made = team_digest::build(&mut tx, t, *NOW).await.unwrap();
    tx.commit().await.unwrap();
    made
}

/// `who`'s team digests in the FYI tab.
async fn digests(app: &App, t: &TenantId, who: &str) -> Vec<Value> {
    let (s, body) = call(
        app,
        "GET",
        "/v1/inbox?tab=fyi&type=team_digest",
        Some((t, who)),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{body}");
    body["items"].as_array().unwrap().clone()
}

fn digest_events(outbox: &[(String, Value)]) -> Vec<Value> {
    outbox
        .iter()
        .filter(|(k, _)| k == "team.digest_ready.v1")
        .map(|(_, d)| d.clone())
        .collect()
}

#[tokio::test]
#[ignore]
async fn a_days_rows_give_each_team_its_counts() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    // eng-bot: three calls run in the day, one either side of it; one refused, one withheld, and
    // an ask (counted as its approval, not as a call).
    for at in [*IN_DAY, *IN_DAY, *IN_DAY, *DAY_BEFORE, *DAY_AFTER] {
        audited(&t, "eng-bot", "run", at).await;
    }
    audited(&t, "eng-bot", "refuse", *IN_DAY).await;
    audited(&t, "eng-bot", "withheld", *IN_DAY).await;
    audited(&t, "eng-bot", "ask", *IN_DAY).await;
    // Its asks: one approved, two denied, one expired in the day; one approved the day before,
    // one still open after it.
    asked(&t, "eng-bot", Some(true), *IN_DAY).await;
    asked(&t, "eng-bot", Some(false), *IN_DAY).await;
    asked(&t, "eng-bot", Some(false), *IN_DAY).await;
    asked(&t, "eng-bot", None, *IN_DAY).await;
    asked(&t, "eng-bot", Some(true), *DAY_BEFORE).await;
    asked(&t, "eng-bot", None, *DAY_AFTER).await;
    // Its requests: one answered in the day, one declined, one still waiting.
    requested(&t, "eng-bot", "answered", *IN_DAY).await;
    requested(&t, "eng-bot", "declined", *IN_DAY).await;
    requested(&t, "eng-bot", "waiting", *IN_DAY).await;
    // ops-bot ran once; Bob's own agent did plenty, which is no team's.
    audited(&t, "ops-bot", "run", *IN_DAY).await;
    audited(&t, "bob-bot", "run", *IN_DAY).await;
    asked(&t, "bob-bot", Some(true), *IN_DAY).await;
    requested(&t, "bob-bot", "answered", *IN_DAY).await;

    let made = build(&s, &t).await;
    assert_eq!(made.len(), 2, "{made:?}");

    // Ann (eng) gets eng's digest only, with exactly the day's counts.
    let ann = digests(&app, &t, "ann").await;
    assert_eq!(ann.len(), 1, "{ann:?}");
    let d = &ann[0];
    assert_eq!(d["type"], "team_digest");
    assert_eq!(d["tab"], "fyi");
    assert_eq!(d["team"], json!({ "id": "eng", "name": "eng" }));
    assert_eq!(d["link"], "/teams/eng");
    assert_eq!(d["agent"], Value::Null);
    assert_eq!(
        d["digest"],
        json!({
            "day": DAY.to_string(),
            "calls_run": 3,
            "refused": 1,
            "withheld": 1,
            "asks_approved": 1,
            "asks_denied": 2,
            "asks_expired": 1,
            "requests_answered": 1,
        })
    );
    assert_eq!(
        d["summary"],
        format!(
            "{}: 3 calls run, 1 ask approved, 2 asks denied, 1 ask expired, \
             1 request answered, 1 call refused, 1 message withheld",
            *DAY
        )
    );
    let eng_digest = d["id"].as_str().unwrap().to_owned();

    // Cy (eng and ops) gets both; ops counts only ops-bot.
    let cy = digests(&app, &t, "cy").await;
    assert_eq!(cy.len(), 2, "{cy:?}");
    let ops = cy.iter().find(|d| d["team"]["id"] == "ops").unwrap();
    assert_eq!(ops["digest"]["calls_run"], 1);
    assert_eq!(ops["digest"]["asks_approved"], 0);
    assert_eq!(ops["summary"], format!("{}: 1 call run", *DAY));
    assert!(cy.iter().any(|d| d["id"] == eng_digest.as_str()));

    // One event per digest, ids only.
    let events = digest_events(&outbox(&s, &t).await);
    assert_eq!(events.len(), 2, "{events:?}");
    for e in &events {
        let obj = e.as_object().unwrap();
        assert_eq!(obj.len(), 2, "{e}");
        let digest = Uuid::parse_str(e["digest"].as_str().unwrap()).unwrap();
        assert!(made.contains(&digest));
        assert!(e["team"] == "eng" || e["team"] == "ops", "{e}");
    }
    let eng = events.iter().find(|e| e["team"] == "eng").unwrap();
    assert_eq!(
        eng_digest,
        format!("team_digest:{}", eng["digest"].as_str().unwrap())
    );
}

#[tokio::test]
#[ignore]
async fn only_the_teams_current_members_see_it() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    audited(&t, "eng-bot", "run", *IN_DAY).await;
    assert_eq!(build(&s, &t).await.len(), 1);
    assert_eq!(digests(&app, &t, "ann").await.len(), 1);

    // Bob is on no team; Dee is an org admin, but not on eng.
    assert!(digests(&app, &t, "bob").await.is_empty());
    assert!(digests(&app, &t, "dee").await.is_empty());
    let (st, c) = call(&app, "GET", "/v1/inbox/count", Some((&t, "dee")), None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(c["fyi"], 0, "{c}");

    // A member of another tenant with the same id sees none of it.
    let other = tenant();
    add_member(&s, &other, "ann", "Ann Lee", true).await;
    assert!(digests(&app, &other, "ann").await.is_empty());

    // Leaving the team ends it at once.
    exec(
        &s,
        &t,
        "delete from team_members where tenant_id = $1 and team_id = 'eng' and member_id = 'ann'",
        &[],
    )
    .await;
    assert!(digests(&app, &t, "ann").await.is_empty());
    assert_eq!(digests(&app, &t, "cy").await.len(), 1);

    // A deleted team's digests go with it.
    let mut tx = s.begin(&t).await.unwrap();
    let eng = TeamId::parse("eng").unwrap();
    assert!(
        teams::delete(&mut tx, &eng, Actor::Member(member("dee")))
            .await
            .unwrap()
    );
    tx.commit().await.unwrap();
    assert!(digests(&app, &t, "cy").await.is_empty());
}

#[tokio::test]
#[ignore]
async fn a_rerun_or_an_empty_day_makes_nothing() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    audited(&t, "eng-bot", "run", *IN_DAY).await;
    assert_eq!(build(&s, &t).await.len(), 1);
    // A rerun of the same day makes nothing new.
    assert!(build(&s, &t).await.is_empty());
    // Nor does a retry that finds the day unclaimed: the digest is one per team and day.
    sqlx::query("delete from team_digest_runs where tenant_id = $1")
        .bind(t.as_str())
        .execute(&admin_pool().await)
        .await
        .unwrap();
    assert!(build(&s, &t).await.is_empty());
    assert_eq!(digests(&app, &t, "ann").await.len(), 1);
    assert_eq!(digest_events(&outbox(&s, &t).await).len(), 1);

    // A day with nothing (only activity outside it, or no team's) makes no digest.
    let quiet = org(&s).await;
    audited(&quiet, "eng-bot", "run", *DAY_BEFORE).await;
    audited(&quiet, "bob-bot", "run", *IN_DAY).await;
    asked(&quiet, "eng-bot", None, *DAY_AFTER).await;
    assert!(build(&s, &quiet).await.is_empty());
    assert!(digests(&app, &quiet, "ann").await.is_empty());
    assert!(digest_events(&outbox(&s, &quiet).await).is_empty());
}

#[tokio::test]
#[ignore]
async fn a_bad_team_id_skips_that_team_only() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    // A team id `TeamId` refuses, as an older directory sync could have stored.
    team_agent(&s, &t, "odd-bot", "Odd Team", &["ann"]).await;
    audited(&t, "odd-bot", "run", *IN_DAY).await;
    audited(&t, "eng-bot", "run", *IN_DAY).await;

    // eng still gets its digest; the odd team gets none, and nothing is published for it.
    let made = build(&s, &t).await;
    assert_eq!(made.len(), 1, "{made:?}");
    let ann = digests(&app, &t, "ann").await;
    assert_eq!(ann.len(), 1, "{ann:?}");
    assert_eq!(ann[0]["team"]["id"], "eng");
    let events = digest_events(&outbox(&s, &t).await);
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["team"], "eng");
}

/// `who`'s team digests in `tab`.
async fn digests_in(app: &App, t: &TenantId, who: &str, tab: &str) -> Vec<Value> {
    let (s, body) = call(
        app,
        "GET",
        &format!("/v1/inbox?tab={tab}&type=team_digest"),
        Some((t, who)),
        None,
    )
    .await;
    assert_eq!(s, StatusCode::OK, "{body}");
    body["items"].as_array().unwrap().clone()
}

#[tokio::test]
#[ignore]
async fn the_inbox_picks_digests_by_their_day_and_when_they_were_made() {
    let s = app_store().await;
    let app = app(s.clone());
    let t = org(&s).await;
    // The inbox shows a digest for 8 days after it is made (a day under FYI, then a week under
    // done). Every time here is UTC, from the clock the inbox reads, never Postgres' own date.
    let now = OffsetDateTime::now_utc();
    let early = now - Duration::days(8) - Duration::hours(1);
    // Rows the run never makes, to pin the window: one for a day long past made now (out by its
    // day); one made just before the window for the day before it (its day is in range, so only
    // when it was made keeps it out); and one made three days ago, which is done.
    let rows = [
        (now.date() - Duration::days(20), now, 2),
        (early.date().previous_day().unwrap(), early, 1),
        (now.date() - Duration::days(4), now - Duration::days(3), 3),
    ];
    for (day, made, calls_run) in rows {
        sqlx::query(
            "insert into team_digests (tenant_id, team, day, calls_run, refused, withheld, \
             asks_approved, asks_denied, asks_expired, requests_answered, created_at) values \
             ($1, 'eng', $2, $3, 0, 0, 0, 0, 0, 0, $4)",
        )
        .bind(t.as_str())
        .bind(day)
        .bind(calls_run)
        .bind(made)
        .execute(&admin_pool().await)
        .await
        .unwrap();
    }
    assert!(digests_in(&app, &t, "ann", "fyi").await.is_empty());
    let done = digests_in(&app, &t, "ann", "done").await;
    assert_eq!(done.len(), 1, "{done:?}");
    assert_eq!(done[0]["digest"]["calls_run"], 3);
}

#[tokio::test]
#[ignore]
async fn the_days_rows_are_indexed_by_time() {
    app_store().await;
    // Built concurrently (no-transaction migrations), so check each finished valid.
    let rows: Vec<(String, String, bool)> = sqlx::query_as(
        "select c.relname::text, pg_get_indexdef(i.indexrelid), i.indisvalid \
         from pg_index i join pg_class c on c.oid = i.indexrelid \
         where c.relname in ('audit_at', 'approvals_approved_at', 'approvals_denied_at', \
           'approvals_expires_at') order by c.relname",
    )
    .fetch_all(&admin_pool().await)
    .await
    .unwrap();
    let defs: Vec<(&str, &str)> = rows
        .iter()
        .map(|(n, d, valid)| {
            assert!(valid, "{n} is invalid");
            (n.as_str(), d.split_once(" USING ").unwrap().1)
        })
        .collect();
    assert_eq!(
        defs,
        [
            (
                "approvals_approved_at",
                "btree (tenant_id, approved_at) WHERE (approved_at IS NOT NULL)"
            ),
            (
                "approvals_denied_at",
                "btree (tenant_id, denied_at) WHERE (denied_at IS NOT NULL)"
            ),
            ("approvals_expires_at", "btree (tenant_id, expires_at)"),
            ("audit_at", "btree (tenant_id, at)"),
        ]
    );
}
