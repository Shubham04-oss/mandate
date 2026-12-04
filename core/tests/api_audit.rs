//! The admin audit log (ORY-209): org owners and admins read every row, filtered in the core, as
//! JSON or CSV; every read is itself audited. Live: need DATABASE_URL (a superuser), `--ignored`.
mod api_support;
mod common;
use api_support::*;
use common::{admin_pool, app_store};
use http::StatusCode;
use mandate::api::audit::{CSV_CAP, csv_cell};
use mandate::ids::TenantId;
use mandate::store::Store;
use serde_json::{Value, json};
use uuid::Uuid;

/// Before every read the tests make, so reads' own rows stay out of the seeded view.
const TO: &str = "to=2021-01-01T00:00:00Z";

/// Admin Ann; members Bob and Cy (Cy in team `eng`, with `eng-bot`); Dan was an admin and was
/// demoted; Eve was an admin and was removed.
async fn org(s: &Store) -> TenantId {
    let t = tenant();
    add_member(s, &t, "ann", "Ann Lee", true).await;
    add_member(s, &t, "bob", "Bob Ray", false).await;
    add_member(s, &t, "cy", "Cy Ng", false).await;
    add_member(s, &t, "dan", "Dan Po", true).await;
    add_member(s, &t, "eve", "Eve Su", true).await;
    personal_agent(s, &t, "bob-bot", "bob").await;
    team_agent(s, &t, "eng-bot", "eng", &["cy"]).await;
    t
}

/// One audit row on day `day` of January 2020; its id.
async fn row(
    t: &TenantId,
    (agent, member, tool, decision): (&str, &str, &str, &str),
    reason: Option<&str>,
    approval: Option<Uuid>,
    day: u8,
) -> i64 {
    sqlx::query_scalar(
        "insert into audit (tenant_id, at, agent, member, tool, args_hash, decision, reason, approval_id) \
         values ($1, make_timestamptz(2020, 1, $2, 0, 0, 0, 'UTC'), $3, $4, $5, '\\x00', $6, $7, $8) returning id",
    )
    .bind(t.as_str())
    .bind(i32::from(day))
    .bind(agent)
    .bind(member)
    .bind(tool)
    .bind(decision)
    .bind(reason)
    .bind(approval)
    .fetch_one(&admin_pool().await)
    .await
    .unwrap()
}

struct Seeded {
    ids: [i64; 5],
    approval: Uuid,
}

async fn seed(s: &Store, t: &TenantId) -> Seeded {
    let approval = ask(s, t, "eng-bot", "cy", json!({ "a": 1 })).await;
    let ids = [
        row(t, ("bob-bot", "bob", "web.read_page", "run"), None, None, 1).await,
        row(
            t,
            ("eng-bot", "cy", "web.submit_form", "ask"),
            None,
            Some(approval),
            2,
        )
        .await,
        row(
            t,
            ("eng-bot", "ann", "web.submit_form", "approved"),
            None,
            Some(approval),
            3,
        )
        .await,
        // A hostile agent id and reason, for the CSV's formula escaping.
        row(
            t,
            ("-evil", "bob", "web.read_page", "refuse"),
            Some("=HYPERLINK(\"x\")"),
            None,
            4,
        )
        .await,
        row(t, ("bob-bot", "cy", "web.read_page", "run"), None, None, 5).await,
    ];
    Seeded { ids, approval }
}

fn ids(v: &Value) -> Vec<i64> {
    v["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap().parse().unwrap())
        .collect()
}

#[tokio::test]
#[ignore]
async fn admin_reads_every_row_newest_first_and_each_filter_narrows() {
    let s = app_store().await;
    let t = org(&s).await;
    let Seeded { ids: r, .. } = seed(&s, &t).await;
    let app = app(s.clone());
    let get = |q: String| {
        let (app, t) = (&app, &t);
        async move {
            let (st, v) = call(
                app,
                "GET",
                &format!("/v1/audit?{q}"),
                Some((t, "ann")),
                None,
            )
            .await;
            assert_eq!(st, StatusCode::OK, "{q}: {v}");
            v
        }
    };

    let v = get(TO.into()).await;
    assert_eq!(ids(&v), [r[4], r[3], r[2], r[1], r[0]]);
    assert_eq!(v["next"], Value::Null);
    let item = &v["items"][2];
    assert_eq!(item["agent"], json!("eng-bot"));
    assert_eq!(item["member"], json!("ann"));
    assert_eq!(item["at"], json!("2020-01-03T00:00:00Z"));
    assert_eq!(item["principal_kind"], json!("member"));
    assert!(item.get("args_hash").is_none(), "no hashes of text leave");

    for (q, want) in [
        ("person=bob", vec![r[3], r[0]]),
        ("agent=eng-bot", vec![r[2], r[1]]),
        // The team's bot, or a current member of the team.
        ("team=eng", vec![r[4], r[2], r[1]]),
        ("tool=web.submit_form", vec![r[2], r[1]]),
        ("decision=refuse", vec![r[3]]),
        (
            "from=2020-01-02T00:00:00Z&to=2020-01-04T00:00:00Z",
            vec![r[2], r[1]],
        ),
        ("person=cy&team=eng&tool=web.read_page", vec![r[4]]),
        ("person=nobody", vec![]),
    ] {
        let q = if q.contains("to=") {
            q.to_owned()
        } else {
            format!("{q}&{TO}")
        };
        assert_eq!(ids(&get(q.clone()).await), want, "{q}");
    }
    // The cursor pages on below the last id shown.
    assert_eq!(
        ids(&get(format!("cursor={}&{TO}", r[2])).await),
        [r[1], r[0]]
    );

    // Bad input is refused, never passed to SQL.
    for q in [
        "person=Bob",
        "tool=a%20b",
        "decision=run%3B",
        "from=yesterday",
        "cursor=-1",
        "unknown=1",
        "from=2020-02-01T00:00:00Z&to=2020-01-01T00:00:00Z",
    ] {
        let (st, _) = call(
            &app,
            "GET",
            &format!("/v1/audit?{q}"),
            Some((&t, "ann")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{q}");
    }
}

#[tokio::test]
#[ignore]
async fn only_current_org_admins_read_and_another_tenant_sees_nothing() {
    let s = app_store().await;
    let t = org(&s).await;
    let Seeded { ids: r, .. } = seed(&s, &t).await;
    let app = app(s.clone());
    exec(
        &s,
        &t,
        "update members set role = 'member' where tenant_id = $1 and id = 'dan'",
        &[],
    )
    .await;
    // Signed in before the removal, so the session outlives the membership.
    let eve = sign_in(&s, &t, "eve").await;
    admin_exec(
        "delete from members where tenant_id = $1 and id = 'eve'",
        &[t.as_str()],
    )
    .await;
    let one = format!("/v1/audit/{}", r[0]);
    for path in ["/v1/audit", "/v1/audit.csv", one.as_str()] {
        for who in ["bob", "cy", "dan"] {
            let (st, _) = call(&app, "GET", path, Some((&t, who)), None).await;
            assert_eq!(st, StatusCode::FORBIDDEN, "{who} {path}");
        }
        let (st, _) = call_with(&app, "GET", path, Some(&eve), None).await;
        assert!(
            matches!(st, StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED),
            "removed admin {path}: {st}"
        );
        let (st, _) = call(&app, "GET", path, None, None).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "signed out {path}");
    }

    // An owner reads it too.
    exec(
        &s,
        &t,
        "update members set role = 'owner' where tenant_id = $1 and id = 'ann'",
        &[],
    )
    .await;
    let (st, v) = call(
        &app,
        "GET",
        &format!("/v1/audit?{TO}"),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ids(&v).len(), 5);

    // Another org's admin sees none of these rows.
    let other = tenant();
    add_member(&s, &other, "ann", "Ann Lee", true).await;
    let (st, v) = call(
        &app,
        "GET",
        &format!("/v1/audit?{TO}"),
        Some((&other, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(ids(&v), Vec::<i64>::new());
    let (st, _) = call(&app, "GET", &one, Some((&other, "ann")), None).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
}

#[tokio::test]
#[ignore]
async fn csv_matches_json_escapes_formulas_and_states_its_cap() {
    let s = app_store().await;
    let t = org(&s).await;
    let Seeded { ids: r, .. } = seed(&s, &t).await;
    let app = app(s.clone());
    for q in [
        TO.to_owned(),
        format!("person=bob&{TO}"),
        format!("team=eng&{TO}"),
    ] {
        let (_, v) = call(
            &app,
            "GET",
            &format!("/v1/audit?{q}"),
            Some((&t, "ann")),
            None,
        )
        .await;
        let (st, h, body) = get_raw(&app, &format!("/v1/audit.csv?{q}"), (&t, "ann")).await;
        assert_eq!(st, StatusCode::OK, "{q}");
        assert_eq!(h["content-type"], "text/csv; charset=utf-8");
        assert_eq!(h["cache-control"], "no-store");
        assert_eq!(h["x-mandate-row-cap"], CSV_CAP.to_string().as_str());
        assert_eq!(h["x-mandate-truncated"], "false");
        let cell = |i: &Value, k: &str| match &i[k] {
            Value::Null => String::new(),
            Value::String(s) => csv_cell(s),
            other => panic!("{k}: {other}"),
        };
        let cols = [
            "id",
            "at",
            "agent",
            "member",
            "principal_kind",
            "tool",
            "decision",
            "reason",
            "approval_id",
            "approved_by",
            "space",
            "run",
        ];
        let mut want = vec![cols.join(",")];
        for i in v["items"].as_array().unwrap() {
            want.push(cols.map(|k| cell(i, k)).join(","));
        }
        let got = String::from_utf8(body).unwrap();
        assert_eq!(got, format!("{}\r\n", want.join("\r\n")), "{q}");
    }
    // The hostile row's cells reach a spreadsheet as text.
    let (_, _, body) = get_raw(
        &app,
        &format!("/v1/audit.csv?decision=refuse&{TO}"),
        (&t, "ann"),
    )
    .await;
    let body = String::from_utf8(body).unwrap();
    let line = body.lines().nth(1).unwrap();
    assert!(line.starts_with(&format!("{},", r[3])), "{line}");
    assert!(line.contains(",'-evil,bob,"), "{line}");
    assert!(line.contains(",\"'=HYPERLINK(\"\"x\"\")\","), "{line}");
}

#[tokio::test]
#[ignore]
async fn one_row_carries_its_approval_chain() {
    let s = app_store().await;
    let t = org(&s).await;
    let Seeded { ids: r, approval } = seed(&s, &t).await;
    let app = app(s.clone());
    let (st, v) = call(
        &app,
        "GET",
        &format!("/v1/audit/{}", r[2]),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK, "{v}");
    assert_eq!(v["id"], json!(r[2].to_string()));
    assert_eq!(v["decision"], json!("approved"));
    assert_eq!(v["approval"]["id"], json!(approval.to_string()));
    assert_eq!(v["approval"]["requested_by"], json!("cy"));
    assert_eq!(v["approval"]["agent"], json!("eng-bot"));
    assert!(
        v["approval"].get("args").is_none(),
        "never the call's arguments"
    );
    let chain: Vec<i64> = v["chain"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap().parse().unwrap())
        .collect();
    assert_eq!(chain, [r[1], r[2]]);

    let (st, v) = call(
        &app,
        "GET",
        &format!("/v1/audit/{}", r[0]),
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        (v["approval"].clone(), v["chain"].clone()),
        (Value::Null, json!([]))
    );
    for bad in ["999999999999", "abc", "-1"] {
        let (st, _) = call(
            &app,
            "GET",
            &format!("/v1/audit/{bad}"),
            Some((&t, "ann")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "{bad}");
    }
}

#[tokio::test]
#[ignore]
async fn every_read_and_export_is_audited_by_ids_only() {
    let s = app_store().await;
    let t = org(&s).await;
    let Seeded { ids: r, .. } = seed(&s, &t).await;
    let app = app(s.clone());
    call(
        &app,
        "GET",
        "/v1/audit?person=bob&decision=run",
        Some((&t, "ann")),
        None,
    )
    .await;
    get_raw(
        &app,
        "/v1/audit.csv?team=eng&from=2020-01-02T00:00:00Z",
        (&t, "ann"),
    )
    .await;
    call(
        &app,
        "GET",
        &format!("/v1/audit/{}", r[1]),
        Some((&t, "ann")),
        None,
    )
    .await;
    // A refused read writes nothing.
    call(&app, "GET", "/v1/audit", Some((&t, "bob")), None).await;
    let rows: Vec<(String, String, String, String, Option<String>)> = sqlx::query_as(
        "select agent, member, tool, decision, reason from audit \
         where tenant_id = $1 and tool like 'audit.%' order by id",
    )
    .bind(t.as_str())
    .fetch_all(&admin_pool().await)
    .await
    .unwrap();
    let row = |tool: &str, d: &str, what: String| {
        (
            "admin-console".to_owned(),
            "ann".to_owned(),
            tool.to_owned(),
            d.to_owned(),
            Some(what),
        )
    };
    assert_eq!(
        rows,
        [
            row("audit.read", "audit_read", "person=bob&decision=run".into()),
            row(
                "audit.export",
                "audit_exported",
                "team=eng&from=2020-01-02T00:00:00Z".into()
            ),
            row("audit.read", "audit_read", format!("id={}", r[1])),
        ]
    );
    // The reads show in the log itself, and not in Activity's feed of what agents did.
    let (_, v) = call(
        &app,
        "GET",
        "/v1/audit?decision=audit_read",
        Some((&t, "ann")),
        None,
    )
    .await;
    assert_eq!(ids(&v).len(), 2);
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&t, "ann")), None).await;
    assert!(
        v["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| !i["tool"].as_str().unwrap().starts_with("audit.")),
        "{v}"
    );
}

#[tokio::test]
#[ignore]
async fn activity_reads_a_failed_run_as_failed() {
    let s = app_store().await;
    let t = org(&s).await;
    let seeded = seed(&s, &t).await;
    // The first run's tool failed after the gate let it run (ORY-282).
    sqlx::query("insert into tool_failures (tenant_id, audit_id) values ($1, $2)")
        .bind(t.as_str())
        .bind(seeded.ids[0])
        .execute(&admin_pool().await)
        .await
        .unwrap();
    let app = app(s.clone());
    let (_, v) = call(&app, "GET", "/v1/activity", Some((&t, "ann")), None).await;
    let failed: Vec<(i64, bool)> = v["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["decision"] == "run")
        .map(|i| {
            (
                i["id"].as_str().unwrap().parse().unwrap(),
                i["failed"] == true,
            )
        })
        .collect();
    assert_eq!(
        failed,
        vec![(seeded.ids[4], false), (seeded.ids[0], true)],
        "{v}"
    );
}
