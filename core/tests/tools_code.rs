//! `code.run` (docs/tools.md 20). Live tests: need DATABASE_URL (a superuser), run with
//! `--ignored`. AgentCore and the guard are fakes; nothing leaves the machine.
mod common;
use async_trait::async_trait;
use common::{admin_pool, app_store};
use mandate::assertion::Assertion;
use mandate::gate::{Outcome, authorize_tool, list_tools};
use mandate::guard::{Guard, GuardError, Verdict};
use mandate::ids::{AgentId, MemberId, TenantId, ToolId};
use mandate::policy::{Effect, Policy};
use mandate::store::Store;
use mandate::tools::code::{
    CHART_BYTES_PER_DAY, CodeBackend, CodeRun, File, Got, MAX_GUARDED_CHARS, Ran, WITHHELD, sweep,
};
use mandate::tools::{Tool, ToolError};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Arc, Mutex};
use time::OffsetDateTime;
use uuid::Uuid;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nchart-bytes";

/// A sandbox that echoes the code as stdout and answers reads from what was written, plus a chart.
#[derive(Default)]
struct FakeCode {
    started: Mutex<Vec<String>>,
    stopped: Mutex<Vec<String>>,
    written: Mutex<Vec<(String, File)>>,
    ran: Mutex<Vec<String>>,
    fail_run: bool,
    fail_start: bool,
    /// How long a run takes, to hold a session while another call arrives.
    run_ms: u64,
}

#[async_trait]
impl CodeBackend for FakeCode {
    async fn start(&self, _: Uuid) -> Result<String, ToolError> {
        if self.fail_start {
            return Err(ToolError::Backend(
                "agentcore code interpreter: ServiceQuota".into(),
            ));
        }
        let mut s = self.started.lock().unwrap();
        let id = format!("sess-{}", s.len());
        s.push(id.clone());
        Ok(id)
    }
    async fn write(&self, session: &str, files: &[File]) -> Result<(), ToolError> {
        let mut w = self.written.lock().unwrap();
        w.extend(files.iter().map(|f| (session.to_owned(), f.clone())));
        Ok(())
    }
    async fn run(&self, session: &str, code: &str) -> Result<Ran, ToolError> {
        self.ran.lock().unwrap().push(session.to_owned());
        tokio::time::sleep(std::time::Duration::from_millis(self.run_ms)).await;
        if self.fail_run {
            return Err(ToolError::Backend(
                "agentcore code interpreter: Throttling".into(),
            ));
        }
        Ok(Ran {
            stdout: code.to_owned(),
            stderr: String::new(),
            exit_code: Some(0),
            error: false,
        })
    }
    async fn read(&self, session: &str, paths: &[String]) -> Result<Vec<Got>, ToolError> {
        let w = self.written.lock().unwrap();
        Ok(paths
            .iter()
            .map(|p| match p.as_str() {
                "chart.png" | "chart2.png" => Got::Bytes(PNG.to_vec()),
                "big.png" => Got::Bytes([PNG, &vec![0; 2_000_000]].concat()),
                "blob.bin" => Got::Bytes(vec![0, 1, 2]),
                _ => w
                    .iter()
                    .find(|(s, f)| s == session && &f.path == p)
                    .map(|(_, f)| Got::Text(f.text.clone()))
                    .unwrap_or(Got::Missing),
            })
            .collect())
    }
    async fn stop(&self, session: &str) -> Result<(), ToolError> {
        self.stopped.lock().unwrap().push(session.to_owned());
        Ok(())
    }
}

/// Blocks text containing any of these, masks `ann@example.com`, fails on `GUARD_DOWN`, passes
/// the rest.
struct FakeGuard(Vec<&'static str>);

#[async_trait]
impl Guard for FakeGuard {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        if text.contains("GUARD_DOWN") {
            return Err(GuardError("unavailable".into()));
        }
        Ok(if self.0.iter().any(|b| text.contains(b)) {
            Verdict::Block
        } else if text.contains("ann@example.com") {
            Verdict::Mask(text.replace("ann@example.com", "{EMAIL}"))
        } else {
            Verdict::Pass
        })
    }
}

struct World {
    store: Store,
    t: TenantId,
    backend: Arc<FakeCode>,
    tool: CodeRun,
}

impl World {
    async fn new() -> Self {
        Self::with(FakeCode::default()).await
    }

    async fn with(backend: FakeCode) -> Self {
        let store = app_store().await;
        let t = TenantId::parse(&format!("t-{}", Uuid::new_v4().simple())).unwrap();
        let admin = admin_pool().await;
        // The sweep finds tenants here.
        sqlx::query("insert into tenants (id, workos_org_id) values ($1, $1)")
            .bind(t.as_str())
            .execute(&admin)
            .await
            .unwrap();
        sqlx::query(
            "insert into agents (tenant_id, id, kind, owner_member) values ($1, 'ann-bot', 'personal', 'ann')",
        )
        .bind(t.as_str())
        .execute(&admin)
        .await
        .unwrap();
        let backend = Arc::new(backend);
        let tool = CodeRun::new(
            store.clone(),
            backend.clone(),
            Arc::new(FakeGuard(vec!["AKIA"])),
        );
        Self {
            store,
            t,
            backend,
            tool,
        }
    }

    fn who(&self, conversation: Option<Uuid>) -> Assertion {
        self.as_member("ann", conversation)
    }

    fn as_member(&self, member: &str, conversation: Option<Uuid>) -> Assertion {
        Assertion {
            tenant: self.t.clone(),
            member: Some(MemberId::parse(member).unwrap()),
            agent: AgentId::parse("ann-bot").unwrap(),
            space: None,
            principal: None,
            run: None,
            conversation,
            thread: None,
            body: None,
            purpose: None,
            source: None,
            turn: None,
            expires_at: 0,
        }
    }

    async fn conversation(&self, finished: bool) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::query(
            "insert into conversations (tenant_id, id, member, agent, eve_session, title, state, finished_at) \
             values ($1, $2, 'ann', 'ann-bot', 'eve-1', 'x', 'idle', case when $3 then now() end)",
        )
        .bind(self.t.as_str())
        .bind(id)
        .bind(finished)
        .execute(&admin_pool().await)
        .await
        .unwrap();
        id
    }

    async fn run(&self, conversation: Option<Uuid>, args: Value) -> Result<Value, ToolError> {
        self.tool.call(&self.who(conversation), args).await
    }

    /// (state, closed_reason, stopped) of every row, oldest first.
    async fn rows(&self) -> Vec<(String, Option<String>, bool)> {
        sqlx::query_as(
            "select state, closed_reason, stopped_at is not null from code_sessions \
             where tenant_id = $1 order by opened_at, id",
        )
        .bind(self.t.as_str())
        .fetch_all(&admin_pool().await)
        .await
        .unwrap()
    }
}

#[tokio::test]
#[ignore]
async fn one_session_per_conversation_keeps_its_files_between_calls() {
    let w = World::new().await;
    let c = w.conversation(false).await;
    let files = json!([{ "path": "data.csv", "text": "a,b\n1,2" }]);
    let out = w
        .run(Some(c), json!({ "code": "print(1)", "files": files }))
        .await
        .unwrap();
    assert_eq!(out["stdout"], "print(1)");
    assert_eq!(out["session"], "kept");
    // A second call reads what the first wrote: the same sandbox.
    let out = w
        .run(
            Some(c),
            json!({ "code": "x", "read": ["data.csv", "nope.txt"] }),
        )
        .await
        .unwrap();
    assert_eq!(
        out["files"],
        json!([
            { "path": "data.csv", "text": "a,b\n1,2" },
            { "path": "nope.txt", "error": "not_found" }
        ])
    );
    // Another conversation gets its own.
    let other = w.conversation(false).await;
    w.run(Some(other), json!({ "code": "y" })).await.unwrap();
    assert_eq!(w.backend.started.lock().unwrap().len(), 2);
    assert_eq!(
        *w.backend.ran.lock().unwrap(),
        vec!["sess-0", "sess-0", "sess-1"]
    );
    assert!(w.backend.stopped.lock().unwrap().is_empty());
    assert_eq!(w.rows().await.len(), 2);
}

#[tokio::test]
#[ignore]
async fn a_run_outside_a_conversation_ends_its_session() {
    let w = World::new().await;
    let out = w.run(None, json!({ "code": "print(2)" })).await.unwrap();
    assert_eq!(out["session"], "ended");
    assert_eq!(*w.backend.stopped.lock().unwrap(), vec!["sess-0"]);
    assert_eq!(
        w.rows().await,
        vec![("closed".into(), Some("call".into()), true)]
    );
    // The next one starts afresh.
    w.run(None, json!({ "code": "print(3)" })).await.unwrap();
    assert_eq!(w.backend.started.lock().unwrap().len(), 2);
}

#[tokio::test]
#[ignore]
async fn output_is_guarded_capped_and_a_failed_sandbox_ends_its_session() {
    let w = World::new().await;
    let c = w.conversation(false).await;
    let out = w
        .run(Some(c), json!({ "code": "key AKIAABCDEFGHIJKLMNOP" }))
        .await
        .unwrap();
    assert_eq!(out["stdout"], WITHHELD);
    let files = json!([{ "path": "who.txt", "text": "mail ann@example.com" }]);
    let out = w
        .run(
            Some(c),
            json!({ "code": "x".repeat(25_000), "files": files, "read": ["who.txt"] }),
        )
        .await
        .unwrap();
    assert_eq!(out["files"][0]["text"], "mail {EMAIL}");
    assert_eq!(out["stdout"].as_str().unwrap().chars().count(), 20_000);
    // One budget for everything a call sends the shared guard: what is past it is cut, not sent.
    let files = json!([
        { "path": "a.txt", "text": "a".repeat(30_000) },
        { "path": "b.txt", "text": "b".repeat(29_000) },
    ]);
    let out = w
        .run(
            Some(c),
            json!({ "code": "x".repeat(25_000), "files": files, "read": ["a.txt", "b.txt"] }),
        )
        .await
        .unwrap();
    let len = |v: &Value| v.as_str().unwrap().chars().count();
    let first = MAX_GUARDED_CHARS - 20_000;
    assert_eq!(len(&out["files"][0]["text"]), first.min(30_000));
    assert_eq!(out["files"][0].get("truncated").is_some(), first < 30_000);
    assert_eq!(
        20_000 + len(&out["files"][0]["text"]) + len(&out["files"][1]["text"]),
        MAX_GUARDED_CHARS
    );
    assert_eq!(out["files"][1]["truncated"], true);
    // A guard that fails withholds too: fail closed.
    let out = w
        .run(Some(c), json!({ "code": "GUARD_DOWN" }))
        .await
        .unwrap();
    assert_eq!(out["stdout"], WITHHELD);

    let w = World::with(FakeCode {
        fail_run: true,
        ..FakeCode::default()
    })
    .await;
    let c = w.conversation(false).await;
    let r = w.run(Some(c), json!({ "code": "print(1)" })).await;
    assert!(matches!(r, Err(ToolError::Backend(_))), "{r:?}");
    assert_eq!(
        w.rows().await,
        vec![("closed".into(), Some("error".into()), true)]
    );

    // A session that never started is closed, with nothing to stop.
    let w = World::with(FakeCode {
        fail_start: true,
        ..FakeCode::default()
    })
    .await;
    let c = w.conversation(false).await;
    let r = w.run(Some(c), json!({ "code": "print(1)" })).await;
    assert!(matches!(r, Err(ToolError::Backend(_))), "{r:?}");
    assert_eq!(
        w.rows().await,
        vec![("closed".into(), Some("error".into()), false)]
    );
    assert!(w.backend.stopped.lock().unwrap().is_empty());
}

#[tokio::test]
#[ignore]
async fn a_second_call_while_one_runs_is_refused_and_the_session_survives() {
    let w = World::with(FakeCode {
        run_ms: 400,
        ..FakeCode::default()
    })
    .await;
    let c = w.conversation(false).await;
    // Two first calls at once: one makes the session, the other is refused, not queued.
    let (a, b) = tokio::join!(
        w.run(Some(c), json!({ "code": "a" })),
        w.run(Some(c), json!({ "code": "b" })),
    );
    let refused = [&a, &b]
        .iter()
        .filter(|r| matches!(r, Err(ToolError::Refused("busy"))))
        .count();
    assert_eq!(refused, 1, "{a:?} {b:?}");
    assert!(a.is_ok() || b.is_ok());
    // Again on the existing session.
    let (a, b) = tokio::join!(w.run(Some(c), json!({ "code": "a" })), async {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        w.run(Some(c), json!({ "code": "b" })).await
    },);
    assert!(a.is_ok(), "{a:?}");
    assert!(matches!(b, Err(ToolError::Refused("busy"))), "{b:?}");
    // The session was neither ended nor replaced, and the next call runs in it.
    w.run(Some(c), json!({ "code": "c" })).await.unwrap();
    assert_eq!(*w.backend.started.lock().unwrap(), vec!["sess-0"]);
    assert!(w.backend.stopped.lock().unwrap().is_empty());
    assert_eq!(w.rows().await, vec![("open".into(), None, false)]);
}

#[tokio::test]
#[ignore]
async fn a_lapsed_or_unstarted_session_is_replaced() {
    let w = World::new().await;
    let c = w.conversation(false).await;
    w.run(Some(c), json!({ "code": "x" })).await.unwrap();
    let admin = admin_pool().await;
    sqlx::query(
        "update code_sessions set last_used_at = now() - interval '16 minutes' where tenant_id = $1",
    )
    .bind(w.t.as_str())
    .execute(&admin)
    .await
    .unwrap();
    w.run(Some(c), json!({ "code": "y" })).await.unwrap();
    assert_eq!(*w.backend.ran.lock().unwrap(), vec!["sess-0", "sess-1"]);
    // The lapsed one is closed here; the sweep stops it.
    assert_eq!(
        w.rows().await,
        vec![
            ("closed".into(), Some("idle".into()), false),
            ("open".into(), None, false),
        ]
    );

    // A call dropped before its session was recorded leaves a row without one: once its lease
    // ends, the next call closes it and starts afresh.
    let d = w.conversation(false).await;
    sqlx::query(
        "insert into code_sessions (tenant_id, id, agent, member, conversation, state, expires_at,            busy_until)          values ($1, $2, 'ann-bot', 'ann', $3, 'open', now() + interval '55 minutes',            now() - interval '1 second')",
    )
    .bind(w.t.as_str())
    .bind(Uuid::new_v4())
    .bind(d)
    .execute(&admin)
    .await
    .unwrap();
    w.run(Some(d), json!({ "code": "z" })).await.unwrap();
    let reasons: Vec<(String, Option<String>)> = sqlx::query_as(
        "select state, closed_reason from code_sessions where tenant_id = $1 and conversation = $2          order by opened_at",
    )
    .bind(w.t.as_str())
    .bind(d)
    .fetch_all(&admin)
    .await
    .unwrap();
    assert_eq!(
        reasons,
        vec![
            ("closed".into(), Some("error".into())),
            ("open".into(), None)
        ]
    );
}

#[tokio::test]
#[ignore]
async fn each_speaker_and_tenant_has_its_own_session() {
    let w = World::new().await;
    let c = w.conversation(false).await;
    let files = json!([{ "path": "mine.txt", "text": "ann's" }]);
    w.run(Some(c), json!({ "code": "x", "files": files }))
        .await
        .unwrap();
    // Another speaker in the same conversation never reaches ann's files.
    let bob = w.as_member("bob", Some(c));
    let out = w
        .tool
        .call(&bob, json!({ "code": "x", "read": ["mine.txt"] }))
        .await
        .unwrap();
    assert_eq!(out["files"][0]["error"], "not_found");
    // Nor does another tenant with the same conversation id.
    let other = World::with(FakeCode::default()).await;
    let out = other
        .tool
        .call(&other.who(Some(c)), json!({ "code": "x" }))
        .await
        .unwrap();
    assert_eq!(out["session"], "kept");
    assert_eq!(w.rows().await.len(), 2);
    assert_eq!(other.rows().await.len(), 1);
}

#[tokio::test]
#[ignore]
async fn a_png_goes_to_the_members_documents_and_never_to_the_agent() {
    let w = World::new().await;
    let c = w.conversation(false).await;
    let out = w
        .run(
            Some(c),
            json!({ "code": "plot", "read": ["chart.png", "blob.bin"] }),
        )
        .await
        .unwrap();
    assert_eq!(
        out["charts"],
        json!([{ "path": "chart.png", "shown": true }])
    );
    assert_eq!(
        out["files"],
        json!([{ "path": "blob.bin", "error": "not_text" }])
    );
    assert!(!out.to_string().contains("chart-bytes"));
    let (source, title, media, data, member): (String, String, String, Vec<u8>, String) =
        sqlx::query_as(
            "select source, title, media_type, data, member from documents \
             where tenant_id = $1 and conversation = $2",
        )
        .bind(w.t.as_str())
        .bind(c)
        .fetch_one(&admin_pool().await)
        .await
        .unwrap();
    assert_eq!(
        (
            source.as_str(),
            title.as_str(),
            media.as_str(),
            data.as_slice(),
            member.as_str()
        ),
        ("code", "chart.png", "image/png", PNG, "ann")
    );
    // One chart per call; one too large is not kept.
    let out = w
        .run(
            Some(c),
            json!({ "code": "plot", "read": ["big.png", "chart2.png"] }),
        )
        .await
        .unwrap();
    assert_eq!(
        out["charts"],
        json!([
            { "path": "big.png", "shown": false, "reason": "too_large" },
            { "path": "chart2.png", "shown": false, "reason": "one_chart_per_call" }
        ])
    );
    // Outside a conversation there is no panel to show it in.
    let out = w
        .run(None, json!({ "code": "plot", "read": ["chart.png"] }))
        .await
        .unwrap();
    assert_eq!(
        out["charts"],
        json!([{ "path": "chart.png", "shown": false, "reason": "no_conversation" }])
    );
}

#[tokio::test]
#[ignore]
async fn charts_stop_being_kept_past_the_tenants_daily_budget() {
    let w = World::new().await;
    let c = w.conversation(false).await;
    let filler = |age_hours: i32, bytes: usize| {
        let t = w.t.clone();
        async move {
            sqlx::query(
                "insert into documents (tenant_id, id, conversation, agent, member, tool, \
                 args_hash, source, title, body, media_type, data, created_at) \
                 values ($1, gen_random_uuid(), $2, 'ann-bot', 'bob', 'code.run', '\\x00', \
                 'code', 'old.png', '', 'image/png', convert_to(repeat('x', $3), 'UTF8'), \
                 now() - make_interval(hours => $4))",
            )
            .bind(t.as_str())
            .bind(c)
            .bind(i32::try_from(bytes).unwrap())
            .bind(age_hours)
            .execute(&admin_pool().await)
            .await
            .unwrap();
        }
    };
    let chart = json!({ "code": "plot", "read": ["chart.png"] });
    // A full budget a day ago no longer counts.
    filler(25, CHART_BYTES_PER_DAY).await;
    filler(1, CHART_BYTES_PER_DAY - 2 * PNG.len()).await;
    let out = w.run(Some(c), chart.clone()).await.unwrap();
    assert_eq!(
        out["charts"],
        json!([{ "path": "chart.png", "shown": true }])
    );
    let out = w.run(Some(c), chart.clone()).await.unwrap();
    assert_eq!(
        out["charts"],
        json!([{ "path": "chart.png", "shown": true }])
    );
    // Any member's charts count: the budget is the tenant's.
    let out = w.run(Some(c), chart).await.unwrap();
    assert_eq!(
        out["charts"],
        json!([{ "path": "chart.png", "shown": false, "reason": "over_budget" }])
    );
}

#[tokio::test]
#[ignore]
async fn the_sweep_stops_idle_and_finished_sessions_and_a_removed_members() {
    let w = World::new().await;
    let idle = w.conversation(false).await;
    let finished = w.conversation(false).await;
    let live = w.conversation(false).await;
    let removed = w.conversation(false).await;
    for c in [idle, finished, live] {
        w.run(Some(c), json!({ "code": "x" })).await.unwrap();
    }
    let admin = admin_pool().await;
    sqlx::query(
        "update code_sessions set last_used_at = now() - interval '16 minutes' \
         where tenant_id = $1 and conversation = $2",
    )
    .bind(w.t.as_str())
    .bind(idle)
    .execute(&admin)
    .await
    .unwrap();
    sqlx::query("update conversations set finished_at = now() where tenant_id = $1 and id = $2")
        .bind(w.t.as_str())
        .bind(finished)
        .execute(&admin)
        .await
        .unwrap();
    let stopped = sweep(&w.store, w.backend.as_ref(), OffsetDateTime::now_utc())
        .await
        .unwrap();
    assert!(stopped >= 2);
    assert_eq!(
        w.rows().await,
        vec![
            ("closed".into(), Some("idle".into()), true),
            ("closed".into(), Some("conversation_finished".into()), true),
            ("open".into(), None, false),
        ]
    );
    // A removed member's sessions close at commit, and the next sweep stops them.
    w.run(Some(removed), json!({ "code": "x" })).await.unwrap();
    let mut tx = w.store.begin(&w.t).await.unwrap();
    mandate::tools::code::close_for_member(&mut tx, &MemberId::parse("ann").unwrap())
        .await
        .unwrap();
    tx.commit().await.unwrap();
    sweep(&w.store, w.backend.as_ref(), OffsetDateTime::now_utc())
        .await
        .unwrap();
    assert!(
        w.rows()
            .await
            .iter()
            .all(|(s, _, stopped)| s == "closed" && *stopped)
    );
}

#[tokio::test]
#[ignore]
async fn ten_open_sessions_per_tenant_at_most() {
    let w = World::new().await;
    for _ in 0..10 {
        let c = w.conversation(false).await;
        w.run(Some(c), json!({ "code": "x" })).await.unwrap();
    }
    let c = w.conversation(false).await;
    let r = w.run(Some(c), json!({ "code": "x" })).await;
    assert!(matches!(r, Err(ToolError::Refused("limit"))), "{r:?}");
    assert_eq!(w.backend.started.lock().unwrap().len(), 10);
}

fn policy() -> Policy {
    Policy::load(Path::new(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../policies"
    )))
    .unwrap()
}

#[tokio::test]
#[ignore]
async fn code_run_is_off_until_the_org_turns_it_on_and_then_asks_each_time() {
    let w = World::new().await;
    let id = ToolId::parse("code.run").unwrap();
    assert_eq!(w.tool.id(), &id);
    let rule = w.tool.grant();
    let args = json!({ "code": "print(1)" });
    // The sandbox can still reach DNS, so every run leaves the company and a decider approves it.
    let effect = w.tool.effect(&args);
    assert_eq!(effect, Effect::External);
    let catalog = [(id.clone(), effect, rule.clone())];
    let who = w.who(None);
    let now = OffsetDateTime::now_utc();
    let listed = list_tools(&w.store, &policy(), &who, &catalog, now).await;
    assert!(listed.is_empty());
    let out = authorize_tool(&w.store, &policy(), &who, &id, &rule, effect, &args, now).await;
    assert!(matches!(out, Outcome::Refuse { .. }), "{out:?}");
    sqlx::query(
        "insert into settings (tenant_id, scope, scope_id, name, value, updated_by) \
         values ($1, 'org', '', 'tools.code', '\"on\"', 'admin')",
    )
    .bind(w.t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let listed = list_tools(&w.store, &policy(), &who, &catalog, now).await;
    assert_eq!(listed.len(), 1);
    let out = authorize_tool(&w.store, &policy(), &who, &id, &rule, effect, &args, now).await;
    assert!(matches!(out, Outcome::Ask { .. }), "{out:?}");
    // A standing grants row does not make it run unattended either.
    sqlx::query(
        "insert into grants (tenant_id, principal_kind, principal_id, tool, standing, expires_at, \
         granted_by) values ($1, 'agent', 'ann-bot', 'code.run', true, now() + interval '1 day', \
         'admin')",
    )
    .bind(w.t.as_str())
    .execute(&admin_pool().await)
    .await
    .unwrap();
    let out = authorize_tool(&w.store, &policy(), &who, &id, &rule, effect, &args, now).await;
    assert!(matches!(out, Outcome::Ask { .. }), "{out:?}");
}
