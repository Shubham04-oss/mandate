//! `code.run` (docs/tools.md 19). Live tests: need DATABASE_URL (a superuser), run with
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
use mandate::tools::code::{CodeBackend, CodeRun, File, Got, Ran, WITHHELD, sweep};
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
}

#[async_trait]
impl CodeBackend for FakeCode {
    async fn start(&self, _: Uuid) -> Result<String, ToolError> {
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
                "chart.png" => Got::Bytes(PNG.to_vec()),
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

/// Blocks text containing any of these, masks `ann@example.com`, passes the rest.
struct FakeGuard(Vec<&'static str>);

#[async_trait]
impl Guard for FakeGuard {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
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
        Assertion {
            tenant: self.t.clone(),
            member: Some(MemberId::parse("ann").unwrap()),
            agent: AgentId::parse("ann-bot").unwrap(),
            space: None,
            principal: None,
            run: None,
            conversation,
            thread: None,
            body: None,
            purpose: None,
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
async fn code_run_is_off_until_the_org_turns_it_on() {
    let w = World::new().await;
    let id = ToolId::parse("code.run").unwrap();
    assert_eq!(w.tool.id(), &id);
    let rule = w.tool.grant();
    let catalog = [(id.clone(), Effect::Read, rule.clone())];
    let who = w.who(None);
    let now = OffsetDateTime::now_utc();
    let args = json!({ "code": "print(1)" });
    let listed = list_tools(&w.store, &policy(), &who, &catalog, now).await;
    assert!(listed.is_empty());
    let out = authorize_tool(
        &w.store,
        &policy(),
        &who,
        &id,
        &rule,
        Effect::Read,
        &args,
        now,
    )
    .await;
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
    let out = authorize_tool(
        &w.store,
        &policy(),
        &who,
        &id,
        &rule,
        Effect::Read,
        &args,
        now,
    )
    .await;
    assert_eq!(out, Outcome::Run);
}
