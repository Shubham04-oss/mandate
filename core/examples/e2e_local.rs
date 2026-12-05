//! Test-only: the core for local end-to-end runs against a real eve and model (docs/e2e.md).
//! An example, so it is never in the release binary. It wires the real web API, conversations,
//! MCP gate, registry, tools and in-process events as `serve` does, but with in-process fakes for
//! what lives in AWS: the Bedrock guard and screen pass everything, memory is a map, schedules
//! never reach EventBridge, and there is no browser, email, Slack or WorkOS sign-in. It refuses
//! to start unless `MANDATE_ENV=dev` and `MANDATE_E2E_LOCAL=1`.
// ponytail: duplicates `serve`'s wiring by hand, so a wiring change there is not exercised here.
//!
//! cargo run --example e2e_local -- serve
//! cargo run --example e2e_local -- session --tenant t1 --member ann   (prints a session cookie)
//! cargo run --example e2e_local -- fire --tenant t1 --schedule <uuid> (a simulated fire message)
use async_trait::async_trait;
use ed25519_dalek::SigningKey;
use ed25519_dalek::pkcs8::DecodePrivateKey;
use mandate::api::conversations::{self, Conversations, Resume};
use mandate::api::requests::Requests;
use mandate::api::{self, ApiState, auth::WorkosAuth};
use mandate::eve::EveClient;
use mandate::guard::{Guard, GuardError, Screen, Verdict};
use mandate::ids::{MemberId, TenantId};
use mandate::mcp::{AppState, router};
use mandate::pending::notify::RequestNotify;
use mandate::policy::Policy;
use mandate::schedules::fire::{Firing, apply};
use mandate::schedules::run::Run;
use mandate::schedules::sync::{ScheduleSpec, ScheduleSync, Scheduler, SchedulerError};
use mandate::schedules::{When, load};
use mandate::store::Store;
use mandate::tools::ask_member::Asks;
use mandate::tools::memory::{
    BackendRecord, Memory, MemoryBackend, Namespace, Purge, Recalled, Tag,
};
use mandate::tools::{Catalog, Tool, ToolError};
use std::collections::HashMap;
use std::error::Error;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use time::OffsetDateTime;
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn env(name: &str) -> Result<String> {
    std::env::var(name).map_err(|_| format!("{name} is not set").into())
}

/// Stands in for both Bedrock guardrails: every text passes (no guardrail is reachable locally).
struct Pass;

#[async_trait]
impl Guard for Pass {
    async fn check(&self, _: &str) -> std::result::Result<Verdict, GuardError> {
        Ok(Verdict::Pass)
    }
}

#[async_trait]
impl Screen for Pass {
    async fn check(&self, _: &str) -> std::result::Result<Verdict, GuardError> {
        Ok(Verdict::Pass)
    }
}

/// AgentCore Memory as a map; recall returns the namespace's records whatever the query.
#[derive(Default)]
struct MapMemory(Mutex<HashMap<String, Vec<(String, String)>>>);

#[async_trait]
impl MemoryBackend for MapMemory {
    async fn put(
        &self,
        ns: &Namespace,
        id: Uuid,
        text: &str,
        _: &[Tag],
    ) -> std::result::Result<BackendRecord, ToolError> {
        let mut m = self
            .0
            .lock()
            .map_err(|_| ToolError::Backend("lock".into()))?;
        let rows = m.entry(ns.as_str().to_owned()).or_default();
        let rec = id.to_string();
        if !rows.iter().any(|(r, _)| *r == rec) {
            rows.push((rec.clone(), text.to_owned()));
        }
        Ok(BackendRecord(rec))
    }

    async fn retrieve(
        &self,
        ns: &Namespace,
        _: &str,
        k: u8,
    ) -> std::result::Result<Vec<Recalled>, ToolError> {
        let m = self
            .0
            .lock()
            .map_err(|_| ToolError::Backend("lock".into()))?;
        let rows = m.get(ns.as_str()).cloned().unwrap_or_default();
        Ok(rows
            .into_iter()
            .take(k.into())
            .map(|(rec, text)| Recalled {
                record: BackendRecord(rec),
                namespaces: vec![ns.as_str().to_owned()],
                text,
            })
            .collect())
    }

    async fn fetch(
        &self,
        records: &[BackendRecord],
    ) -> std::result::Result<Vec<Recalled>, ToolError> {
        let m = self
            .0
            .lock()
            .map_err(|_| ToolError::Backend("lock".into()))?;
        Ok(m.iter()
            .flat_map(|(ns, rows)| rows.iter().map(move |(rec, text)| (ns, rec, text)))
            .filter(|(_, rec, _)| records.iter().any(|r| r.0 == **rec))
            .map(|(ns, rec, text)| Recalled {
                record: BackendRecord(rec.clone()),
                namespaces: vec![ns.clone()],
                text: text.clone(),
            })
            .collect())
    }

    async fn delete(
        &self,
        ns: &Namespace,
        rec: &BackendRecord,
    ) -> std::result::Result<(), ToolError> {
        let mut m = self
            .0
            .lock()
            .map_err(|_| ToolError::Backend("lock".into()))?;
        if let Some(rows) = m.get_mut(ns.as_str()) {
            rows.retain(|(r, _)| *r != rec.0);
        }
        Ok(())
    }
}

/// EventBridge Scheduler that only logs; firings come from the `fire` command instead.
struct LogScheduler;

#[async_trait]
impl Scheduler for LogScheduler {
    async fn upsert(&self, s: &ScheduleSpec, _: &str) -> std::result::Result<(), SchedulerError> {
        tracing::info!(schedule = %s.id, "e2e: schedule upserted (not sent to EventBridge)");
        Ok(())
    }
    async fn delete(&self, id: Uuid, _: &str) -> std::result::Result<(), SchedulerError> {
        tracing::info!(schedule = %id, "e2e: schedule deleted (not sent to EventBridge)");
        Ok(())
    }
}

fn signing_key() -> Result<SigningKey> {
    let path = env("MANDATE_ASSERTION_PRIVATE_KEY")?;
    let pem = std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))?;
    Ok(SigningKey::from_pkcs8_pem(&pem).map_err(|e| format!("{path}: {e}"))?)
}

fn arg(args: &[String], name: &str) -> Result<String> {
    args.windows(2)
        .find(|w| w[0] == name)
        .map(|w| w[1].clone())
        .ok_or_else(|| format!("{name} is required").into())
}

#[tokio::main]
async fn main() -> Result<()> {
    if std::env::var("MANDATE_ENV").as_deref() != Ok("dev")
        || std::env::var("MANDATE_E2E_LOCAL").as_deref() != Ok("1")
    {
        return Err("e2e_local runs only with MANDATE_ENV=dev and MANDATE_E2E_LOCAL=1".into());
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let store = Store::connect(&env("DATABASE_URL")?).await?;
    match args.first().map(String::as_str) {
        Some("serve") => serve(store).await,
        Some("session") => {
            let tenant = TenantId::parse(&arg(&args, "--tenant")?)?;
            let member = MemberId::parse(&arg(&args, "--member")?)?;
            let mut tx = store.begin(&tenant).await?;
            let now = OffsetDateTime::now_utc();
            // No WorkOS here: the re-check ends this session after five minutes either way.
            let user = "e2e_local";
            let token = api::session::create(&mut tx, &tenant, &member, user, &serde_json::Value::Null, now)
                .await
                .map_err(|e| format!("session: {}", e.code()))?;
            tx.commit().await?;
            println!("{token}");
            Ok(())
        }
        Some("fire") => {
            let tenant = TenantId::parse(&arg(&args, "--tenant")?)?;
            let id = Uuid::parse_str(&arg(&args, "--schedule")?)?;
            let mut tx = store.begin(&tenant).await?;
            let s = load(&mut tx, id, false).await?.ok_or("no such schedule")?;
            drop(tx);
            let now = OffsetDateTime::now_utc();
            // The firing EventBridge would send for the schedule's next run, delivered now.
            let scheduled_for = match &s.when {
                When::At(at) => *at,
                When::Cron { .. } => s.when.next_after(now).ok_or("no next run")?,
            };
            let firing = Firing {
                tenant,
                schedule: s.id,
                generation: s.generation,
                scheduled_for,
            };
            println!("{:?}", apply(&store, &firing, now).await?);
            Ok(())
        }
        _ => Err("usage: e2e_local serve | session --tenant T --member M | fire --tenant T --schedule ID".into()),
    }
}

async fn serve(store: Store) -> Result<()> {
    let dir = std::env::var("MANDATE_POLICY_DIR").unwrap_or_else(|_| "policies".into());
    let policy = Policy::load(Path::new(&dir))?;
    let signing = signing_key()?;
    let pass = Arc::new(Pass);
    let memory = Arc::new(Memory {
        store: store.clone(),
        backend: Arc::new(MapMemory::default()),
        screen: pass.clone(),
        guard: pass.clone(),
    });
    let asks = Arc::new(Asks {
        store: store.clone(),
        screen: pass.clone(),
        guard: pass.clone(),
    });
    let mut tools: Vec<Arc<dyn Tool>> = mandate::tools::memory::tools(memory.clone());
    tools.extend(mandate::tools::schedule::tools(store.clone()));
    tools.extend(mandate::tools::ask_member::tools(asks.clone()));
    tools.extend(mandate::tools::pending::tools(store.clone()));
    tools.extend(mandate::directory::tools(store.clone()));
    let state = Arc::new(AppState {
        store: store.clone(),
        policy,
        catalog: Catalog::new(tools),
        assertion_key: signing.verifying_key(),
        assertion_signing_key: signing,
        workos: None,
    });
    let api_state = Arc::new(ApiState {
        store: store.clone(),
        web_origin: env("MANDATE_WEB_ORIGIN")?,
        // Never called: sessions come from the `session` command, not a WorkOS sign-in.
        auth: Arc::new(WorkosAuth::new(
            workos::Client::builder()
                .api_key("unused")
                .client_id("unused")
                .build(),
        )),
        sso_redirect_uri: "http://localhost/v1/auth/sso/callback".into(),
        trust_cf_ip: false,
        catalog: state.catalog.clone(),
        debug_routes: false,
    });
    let eve = url::Url::parse(&env("MANDATE_EVE_URL")?)?;
    let conv = Conversations::new(
        state.clone(),
        api_state.clone(),
        EveClient::new(eve.clone())?,
        pass.clone(),
        Duration::from_secs(1),
    );
    let requests = Arc::new(Requests {
        store: store.clone(),
        screen: pass.clone(),
        guard: pass.clone(),
        conversations: Some(conv.clone()),
    });
    let mut web = api::router(api_state.clone());
    for routes in [
        mandate::settings::routes(),
        api::memory::routes(memory.clone()),
        api::schedules::routes(),
        conversations::routes(conv.clone()),
        api::requests::routes(requests),
    ] {
        web = web.merge(api::with_routes(routes, api_state.clone()));
    }
    let consumers = vec![
        mandate::events::consumer("agent-resume", Resume(conv.clone())),
        mandate::events::consumer("memory-purge", Purge(memory.backend.clone())),
        mandate::events::consumer("schedule-sync", ScheduleSync(Arc::new(LogScheduler))),
        mandate::events::consumer(
            "schedule-run",
            Run {
                store: store.clone(),
                signing: state.assertion_signing_key.clone(),
                web: Some(Arc::new(conv.clone()) as Arc<dyn mandate::schedules::run::WebRuns>),
                slack: Arc::new(EveClient::new(eve)?),
            },
        ),
        mandate::events::consumer(
            "member-request-notify",
            RequestNotify::new(
                store.clone(),
                vec![],
                None,
                Some(conv.clone()),
                &env("MANDATE_WEB_ORIGIN")?,
            ),
        ),
    ];
    // MANDATE_EVENT_BUS must be unset: events go to these consumers in this process.
    if std::env::var("MANDATE_EVENT_BUS").is_ok() {
        return Err("e2e_local delivers events in process; unset MANDATE_EVENT_BUS".into());
    }
    let aws = aws_config::SdkConfig::builder()
        .behavior_version(aws_config::BehaviorVersion::latest())
        .build();
    let events = mandate::events::start(&store, &aws, consumers).await?;
    // The registry eve reports sessions and turns to, channels or not, as `serve` mounts it.
    let app = router(state)
        .route("/healthz", axum::routing::get(|| async { "ok" }))
        .merge(conversations::registry_routes(conv.clone()))
        .merge(web);
    let bind = env("MANDATE_BIND")?;
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    tracing::info!(%bind, "e2e_local serving");
    let served = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await;
    events.iter().for_each(|t| t.abort());
    Ok(served?)
}
