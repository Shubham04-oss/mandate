use clap::{Parser, Subcommand};
use ed25519_dalek::pkcs8::{DecodePrivateKey, DecodePublicKey};
use ed25519_dalek::{SigningKey, VerifyingKey};
use mandate::api::conversations::{self, Conversations, Resume};
use mandate::api::requests::Requests;
use mandate::api::{self, ApiState, auth::WorkosAuth};
use mandate::assertion::{Assertion, TTL_SECS, sign};
use mandate::channels::credentials::{Cleanup, SecretsManagerStore};
use mandate::channels::decision::{DecisionKey, Decisions};
use mandate::channels::identity::SlackApp;
use mandate::channels::notify::{ApprovalNotify, CardUpdate, Cards};
use mandate::channels::slack::{SlackAdapter, SlackApi, SlackDeliver, SlackHttp, SlackRevoke};
use mandate::channels::twilio::Twilio;
use mandate::channels::{CoreActions, CredentialStore, Deliver, Secret, gateway, proxy};
use mandate::documents::Documents;
use mandate::eve::EveClient;
use mandate::events::email::Email;
use mandate::events::posthog::Posthog;
use mandate::guard::{BedrockGuard, BedrockScreen, Guard, Screen, Unconfigured};
use mandate::identity::{Workos, sync_directory};
use mandate::ids::{AgentId, MemberId, SpaceId, TenantId};
use mandate::mcp::{AppState, router};
use mandate::model::Gateway;
use mandate::pending::notify::RequestNotify;
use mandate::policy::Policy;
use mandate::schedules::run::Run;
use mandate::schedules::sync::{EventBridgeScheduler, ScheduleSync, Scheduler};
use mandate::store::{PoolSize, Store};
use mandate::tools::agentcore::AgentCoreBrowser;
use mandate::tools::ask_member::Asks;
use mandate::tools::browser::{BrowserBackend, ReadPage, SubmitForm};
use mandate::tools::code::{AgentCoreCode, CodeBackend, CodeRun};
use mandate::tools::learn::Learner;
use mandate::tools::memory::{AgentCoreMemory, Memory, Purge};
use mandate::tools::search::{AgentCoreSearch, WebSearch};
use mandate::tools::session::{self, Sessions};
use mandate::tools::{Catalog, Tool};
use std::error::Error;
use std::net::SocketAddr;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;
use time::OffsetDateTime;
use tokio::signal::unix::{SignalKind, signal};
use tokio::time::MissedTickBehavior;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Parser)]
#[command(name = "mandate", about = "Authorization core for AI agents")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run database migrations and exit.
    Migrate,
    /// Serve the MCP tool server.
    Serve,
    /// GET /healthz on the local server; exit 0 if it answers 2xx (the image has no curl).
    Healthcheck,
    /// Print a signed assertion; only with MANDATE_ENV=dev.
    DevAssert {
        #[arg(long, value_parser = TenantId::parse)]
        tenant: TenantId,
        #[arg(long, value_parser = MemberId::parse)]
        member: MemberId,
        #[arg(long, value_parser = AgentId::parse)]
        agent: AgentId,
        #[arg(long, value_parser = SpaceId::parse)]
        space: Option<SpaceId>,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    let cmd = Cli::parse().cmd;
    let server = matches!(cmd, Cmd::Serve);
    // Only the server exports spans and reports errors; the one-off commands just log.
    let exceptions = match server.then(posthog_client).transpose() {
        Ok(client) => client.flatten().map(mandate::exceptions::start),
        Err(e) => {
            eprintln!("mandate: {e}");
            return ExitCode::FAILURE;
        }
    };
    let (exceptions, reports) = exceptions.unzip();
    let telemetry = match mandate::telemetry::init(server, exceptions) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("mandate: {e}");
            return ExitCode::FAILURE;
        }
    };
    let result = match cmd {
        Cmd::Migrate => migrate().await,
        Cmd::Serve => serve().await,
        Cmd::Healthcheck => healthcheck().await,
        Cmd::DevAssert {
            tenant,
            member,
            agent,
            space,
        } => dev_assert(tenant, member, agent, space),
    };
    let code = match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            tracing::error!(error = %e, "mandate failed");
            ExitCode::FAILURE
        }
    };
    // After the last error is logged, so a failed start is reported too.
    if let Some(reports) = reports {
        reports.flush().await;
    }
    // The exporter's client blocks; flushing off the runtime's threads keeps it from panicking.
    let _ = tokio::task::spawn_blocking(move || telemetry.shutdown()).await;
    code
}

fn env(name: &str) -> Result<String> {
    std::env::var(name).map_err(|_| format!("{name} is not set").into())
}

async fn migrate() -> Result<()> {
    let url = env("MANDATE_MIGRATION_DATABASE_URL").or_else(|_| env("DATABASE_URL"))?;
    Store::connect_for_migration(&url).await?.migrate().await?;
    tracing::info!("migrations applied");
    Ok(())
}

async fn healthcheck() -> Result<()> {
    let bind = std::env::var("MANDATE_BIND").unwrap_or_else(|_| "127.0.0.1:8080".into());
    probe(&healthz_url(&bind)?).await
}

/// The server listens on `bind` (often 0.0.0.0); the probe always asks loopback on its port.
fn healthz_url(bind: &str) -> Result<String> {
    let port = bind
        .parse::<SocketAddr>()
        .map_err(|e| format!("MANDATE_BIND {bind}: {e}"))?
        .port();
    Ok(format!("http://127.0.0.1:{port}/healthz"))
}

async fn probe(url: &str) -> Result<()> {
    let res = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()?
        .get(url)
        .send()
        .await?;
    if !res.status().is_success() {
        return Err(format!("{url}: {}", res.status()).into());
    }
    Ok(())
}

fn dev_assert(
    tenant: TenantId,
    member: MemberId,
    agent: AgentId,
    space: Option<SpaceId>,
) -> Result<()> {
    if std::env::var("MANDATE_ENV").as_deref() != Ok("dev") {
        return Err("dev-assert refuses to run unless MANDATE_ENV=dev".into());
    }
    let key = signing_key()?;
    let a = Assertion {
        tenant,
        member: Some(member),
        agent,
        run: None,
        space,
        principal: None,
        conversation: None,
        thread: None,
        body: None,
        purpose: None,
        source: None,
        turn: None,
        expires_at: OffsetDateTime::now_utc().unix_timestamp() + TTL_SECS,
    };
    println!("{}", sign(&a, &key));
    Ok(())
}

fn read(path: &str) -> Result<String> {
    std::fs::read_to_string(path).map_err(|e| format!("{path}: {e}").into())
}

/// The private key from its PKCS#8 PEM; refuses to start if a configured public key disagrees.
fn signing_key() -> Result<SigningKey> {
    let path = env("MANDATE_ASSERTION_PRIVATE_KEY")?;
    let key = SigningKey::from_pkcs8_pem(&read(&path)?)
        .map_err(|e| format!("{path}: not an Ed25519 PKCS#8 private key: {e}"))?;
    if let Ok(path) = env("MANDATE_ASSERTION_PUBLIC_KEY") {
        let public = VerifyingKey::from_public_key_pem(&read(&path)?)
            .map_err(|e| format!("{path}: not an Ed25519 SPKI public key: {e}"))?;
        if public != key.verifying_key() {
            return Err(format!("{path}: does not match MANDATE_ASSERTION_PRIVATE_KEY").into());
        }
    }
    Ok(key)
}

/// `MANDATE_READ_HOSTS`: comma-separated, trimmed, lowercased, empty entries dropped.
fn read_hosts(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|h| h.trim().to_lowercase())
        .filter(|h| !h.is_empty())
        .collect()
}

async fn serve() -> Result<()> {
    // Policies first: a broken policy stops startup before anything touches the network.
    let dir = std::env::var("MANDATE_POLICY_DIR").unwrap_or_else(|_| "policies".into());
    let policy = Policy::load(Path::new(&dir))?;
    let signing = signing_key()?;
    let browser_id = env("MANDATE_BROWSER_ID")?;
    let pool = PoolSize::parse(std::env::var("MANDATE_DB_POOL_MAX").ok().as_deref())?;
    let store = Store::connect_sized(&env("DATABASE_URL")?, pool).await?;
    tracing::info!(max = pool.max, "database pool");

    let aws = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    let browser = Arc::new(AgentCoreBrowser::new(&aws, browser_id));
    let backend: Arc<dyn BrowserBackend> = browser.clone();
    let hosts = read_hosts(&std::env::var("MANDATE_READ_HOSTS").unwrap_or_default());
    let sessions = Arc::new(Sessions {
        store: store.clone(),
        backend: browser,
        read_hosts: hosts.clone(),
        web_origin: std::env::var("MANDATE_WEB_ORIGIN")
            .unwrap_or_default()
            .trim_end_matches('/')
            .to_owned(),
        driving: Default::default(),
    });
    let memory = memory(&store, &aws);
    let mut tools: Vec<Arc<dyn Tool>> = vec![
        Arc::new(
            ReadPage::new(backend.clone(), hosts).with_documents(Arc::new(Documents {
                store: store.clone(),
            })),
        ),
        Arc::new(SubmitForm::new(backend)),
    ];
    tools.extend(session::tools(sessions.clone()));
    if let Some(m) = &memory {
        tools.extend(mandate::tools::memory::tools(m.clone()));
    }
    tools.extend(web_search(&store, &aws));
    let code = code_backend(&aws);
    if let Some(backend) = &code {
        tools.push(Arc::new(CodeRun::new(
            store.clone(),
            backend.clone(),
            output_guard(&aws),
        )));
    }
    let schedules = schedules_config(&aws)?;
    if schedules.is_some() {
        tools.extend(mandate::tools::schedule::tools(store.clone()));
    }
    // Member requests and pending items; without the screen every question is refused.
    let asks = Arc::new(Asks {
        store: store.clone(),
        screen: screen(&aws, "member requests are refused"),
        guard: output_guard(&aws),
    });
    tools.extend(mandate::tools::ask_member::tools(asks.clone()));
    tools.extend(mandate::tools::pending::tools(store.clone()));
    // ponytail: on the bus helpers need the helper-run queue (ORY-229); without it they are not
    // offered, rather than created and never started.
    let helpers_on = env("MANDATE_EVENT_BUS").is_err()
        || env(&mandate::events::run::queue_var("helper-run")).is_ok();
    if helpers_on {
        tools.extend(mandate::tools::helpers::tools(store.clone()));
    }
    // ponytail: likewise agent threads need the agent-thread queue on the bus (ORY-232); without it
    // they are not offered, rather than opened and never delivered.
    let threads_on = env("MANDATE_EVENT_BUS").is_err()
        || env(&mandate::events::run::queue_var("agent-thread")).is_ok();
    if threads_on {
        tools.extend(mandate::tools::agent_threads::tools(Arc::new(
            mandate::tools::agent_threads::Threads {
                store: store.clone(),
                screen: asks.screen.clone(),
                guard: asks.guard.clone(),
            },
        )));
    }
    tools.extend(mandate::directory::tools(store.clone()));
    tools.push(Arc::new(mandate::tools::today::Prepare::new(
        store.clone(),
        output_guard(&aws),
    )));
    tools.push(Arc::new(mandate::tools::inbox::InboxAdd::new(
        store.clone(),
        screen(&aws, "inbox items are refused"),
        output_guard(&aws),
    )));
    let mut catalog = Catalog::new(tools);
    let composio = composio(&store, &aws)?;
    if let Some(c) = &composio {
        catalog = catalog.with_composio(c.clone());
    }

    let workos = match (env("WORKOS_API_KEY"), env("WORKOS_CLIENT_ID")) {
        (Ok(key), Ok(client_id)) => Some((workos::Client::new(key), client_id)),
        _ => {
            tracing::warn!(
                "WORKOS_API_KEY or WORKOS_CLIENT_ID not set: /v1/assertions answers 503 and directory sync is off"
            );
            None
        }
    };
    let workos_client = workos.as_ref().map(|(client, _)| client.clone());
    let sync = workos
        .as_ref()
        .map(|(client, _)| tokio::spawn(sync_loop(store.clone(), client.clone())));
    let state = Arc::new(AppState {
        store: store.clone(),
        policy,
        catalog,
        assertion_key: signing.verifying_key(),
        assertion_signing_key: signing,
        workos: workos.map(|(client, id)| Arc::new(Workos::new(client, id))),
    });
    let channels_config = channels_config(&aws)?;
    let t1 = (memory.clone(), sessions.clone());
    let (web_api, conv) = web_api(&state, &aws, channels_config.as_ref(), t1, &asks)?.unzip();
    let conv = conv.flatten();
    let mut consumers: Vec<_> = conv
        .clone()
        .map(|c| mandate::events::consumer("agent-resume", Resume(c)))
        .into_iter()
        .collect();
    if helpers_on {
        consumers.extend(conv.clone().map(|c| {
            mandate::events::consumer("helper-run", mandate::api::conversations::HelperRun(c))
        }));
    }
    if threads_on {
        consumers.extend(conv.clone().map(|c| {
            mandate::events::consumer(
                "agent-thread",
                mandate::api::conversations::AgentThreadRun(c),
            )
        }));
    }
    let channels = match &channels_config {
        Some(config) => channels(&state, config, conv.clone())?,
        None => None,
    };
    // Member-request cards go only where channels are fully on; Slack is the kind that renders them.
    let notice_delivers: Vec<Arc<dyn Deliver>> = match (&channels, &channels_config) {
        (Some(_), Some(c)) => vec![Arc::new(SlackDeliver::new(
            c.slack.clone(),
            c.creds.clone(),
        ))],
        _ => vec![],
    };
    let (channel_routes, channel_consumers) = channels.unzip();
    consumers.extend(channel_consumers.into_iter().flatten());
    consumers.extend(posthog()?);
    consumers.extend(
        memory
            .as_ref()
            .map(|m| mandate::events::consumer("memory-purge", Purge(m.backend.clone()))),
    );
    // Memory that learns (ORY-230): the sweep, its consumer, and the recall at each web turn.
    let learning = learner(memory.as_ref(), &state.policy)?;
    if let Some(l) = &learning {
        if let Some(c) = &conv {
            c.recall_with(l.memory.clone());
        }
        consumers.push(mandate::events::consumer(
            "memory-learn",
            Learner {
                memory: l.memory.clone(),
                model: l.model.clone(),
                policy: l.policy.clone(),
            },
        ));
    }
    let mut fire = None;
    if let Some(sc) = schedules {
        consumers.push(mandate::events::consumer(
            "schedule-sync",
            ScheduleSync(sc.scheduler),
        ));
        consumers.push(mandate::events::consumer(
            "schedule-run",
            Run {
                store: store.clone(),
                signing: state.assertion_signing_key.clone(),
                // Without the web conversations a web run fails (logged); Slack runs start.
                web: conv
                    .clone()
                    .map(|c| Arc::new(c) as Arc<dyn mandate::schedules::run::WebRuns>),
                slack: Arc::new(sc.eve),
            },
        ));
        fire = Some(tokio::spawn(mandate::schedules::fire::run(
            store.clone(),
            aws_sdk_sqs::Client::new(&aws),
            sc.fire_queue,
        )));
    }
    let (email, email_tasks) = email(&store, &aws, workos_client)?.unzip();
    if let Some(e) = &email {
        consumers.push(mandate::events::consumer("email", e.clone()));
    }
    let notify = RequestNotify::new(
        store.clone(),
        notice_delivers,
        email,
        conv.clone(),
        &std::env::var("MANDATE_WEB_ORIGIN").unwrap_or_default(),
    );
    // ponytail: on the bus it needs its own queue, which infra may not have yet (ORY-101); until
    // then member-request notices are skipped rather than the core refusing to start.
    let notify_queue = mandate::events::run::queue_var("member-request-notify");
    if env("MANDATE_EVENT_BUS").is_err() || env(&notify_queue).is_ok() {
        consumers.push(mandate::events::consumer("member-request-notify", notify));
    } else {
        tracing::warn!("{notify_queue} not set: member-request notices are off");
    }
    // Composio triggers (docs/tools.md 18.8): the signed webhook, its subscription, and the
    // consumer that starts each run. Off without the key or the webhook's public URL.
    let mut trigger_hooks = None;
    let mut trigger_secret = None;
    match (&composio, env("MANDATE_COMPOSIO_WEBHOOK_URL")) {
        (Some(c), Ok(url)) => {
            let secret = Arc::new(std::sync::RwLock::new(None));
            trigger_secret = Some(tokio::spawn(mandate::composio::triggers::keep_secret(
                c.clone(),
                url,
                secret.clone(),
            )));
            trigger_hooks = Some(mandate::composio::triggers::routes(Arc::new(
                mandate::composio::triggers::Hooks {
                    store: store.clone(),
                    composio: c.clone(),
                    secret,
                    screen: screen(&aws, "trigger summaries are withheld"),
                    guard: output_guard(&aws),
                },
            )));
            // ponytail: on the bus it needs its own queue (ORY-101); without it runs are recorded
            // but not started, rather than the core refusing to start.
            let queue = mandate::events::run::queue_var("trigger-run");
            match &conv {
                Some(c) if env("MANDATE_EVENT_BUS").is_err() || env(&queue).is_ok() => {
                    consumers.push(mandate::events::consumer(
                        "trigger-run",
                        mandate::composio::triggers::TriggerRun {
                            web: Arc::new(c.clone()) as Arc<dyn mandate::schedules::run::WebRuns>,
                        },
                    ));
                }
                _ => tracing::warn!(
                    "{queue} or the web conversations not set: trigger runs won't start"
                ),
            }
        }
        (Some(_), Err(_)) => {
            tracing::info!("MANDATE_COMPOSIO_WEBHOOK_URL not set: Composio triggers are off");
        }
        _ => {}
    }
    let mut events = mandate::events::start(&store, &aws, consumers).await?;
    events.extend(trigger_secret);
    events.extend(fire);
    events.extend(email_tasks.into_iter().flatten());
    events.push(mandate::api::approvals::spawn_expiry_sweep(store.clone()));
    events.push(mandate::pending::sweep::spawn_sweep(store.clone()));
    events.push(mandate::events::prune::spawn_sweep(store.clone()));
    events.push(mandate::home_inbox::spawn_sweep(store.clone()));
    events.push(mandate::team_digest::spawn(store.clone()));
    if learning.is_some() {
        events.push(mandate::tools::learn::spawn_sweep(store.clone()));
    }
    events.push(session::spawn_sweep(
        store.clone(),
        sessions.backend.clone(),
    ));
    if let Some(backend) = code {
        events.push(mandate::tools::code::spawn_sweep(store.clone(), backend));
    }
    let mut app = router(state).route("/healthz", axum::routing::get(|| async { "ok" }));
    if let Some(web_api) = web_api {
        app = app.merge(web_api);
    }
    // The registry goes with the conversations, channels or not: eve renews a turn's token only
    // for a turn it reported (ORY-89).
    if let Some(conv) = &conv {
        app = app.merge(conversations::registry_routes(conv.clone()));
        // A local AI app's turn reports and renewal (ORY-304): bearer-only, called by the Mac app.
        app = app.merge(conversations::local::routes(conv.clone()));
    }
    if let Some(routes) = channel_routes {
        app = app.merge(routes);
    }
    if let Some(routes) = trigger_hooks {
        app = app.merge(routes);
    }
    // Last, so it wraps every route and reads its matched pattern.
    let app = app.layer(axum::middleware::from_fn(mandate::telemetry::http_span));

    let bind = std::env::var("MANDATE_BIND").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let listener = tokio::net::TcpListener::bind(&bind)
        .await
        .map_err(|e| format!("{bind}: {e}"))?;
    tracing::info!(%bind, "serving");
    // The peer address is the sign-in rate limit's fallback when there is no CF-Connecting-IP.
    let served = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await;
    // Each event applies in its own transaction, so aborting mid-sync loses nothing.
    if let Some(sync) = sync {
        sync.abort();
    }
    // Unsent rows stay in the outbox and unhandled messages in their queue.
    events.iter().for_each(|t| t.abort());
    served?;
    tracing::info!("stopped");
    Ok(())
}

/// The output guard for text the core stores or sends out (memory, search queries); without a
/// guardrail nothing passes.
fn output_guard(aws: &aws_config::SdkConfig) -> Arc<dyn Guard> {
    match (
        env("MANDATE_GUARDRAIL_ID"),
        env("MANDATE_GUARDRAIL_VERSION"),
    ) {
        (Ok(id), Ok(version)) => Arc::new(BedrockGuard::new(aws, id, version)),
        _ => Arc::new(Unconfigured),
    }
}

/// The injection screen for text the core stores for an agent; without it nothing passes and
/// `refused` says what that stops.
fn screen(aws: &aws_config::SdkConfig, refused: &str) -> Arc<dyn Screen> {
    match (
        env("MANDATE_SCREEN_GUARDRAIL_ID"),
        env("MANDATE_SCREEN_GUARDRAIL_VERSION"),
    ) {
        (Ok(id), Ok(version)) => Arc::new(BedrockScreen::new(aws, id, version)),
        _ => {
            tracing::warn!("MANDATE_SCREEN_GUARDRAIL_ID not set: {refused}");
            Arc::new(Unconfigured)
        }
    }
}

/// AgentCore Memory and its tools; off unless `MANDATE_MEMORY_ID` is set. Without the screen
/// guardrail every write is refused (fail closed).
fn memory(store: &Store, aws: &aws_config::SdkConfig) -> Option<Arc<Memory>> {
    let Ok(id) = env("MANDATE_MEMORY_ID") else {
        tracing::info!("MANDATE_MEMORY_ID not set: memory tools are off");
        return None;
    };
    let screen = screen(aws, "every memory write is refused");
    // An empty value reads as unset, as an unwired tofu variable leaves it.
    let strategy = env("MANDATE_MEMORY_STRATEGY_ID")
        .ok()
        .filter(|s| !s.is_empty());
    Some(Arc::new(Memory {
        store: store.clone(),
        backend: Arc::new(AgentCoreMemory::new(aws, id, strategy)),
        screen,
        guard: output_guard(aws),
    }))
}

/// Memory that learns (ORY-230); off unless memory is on and the AI Gateway, its key and a model
/// (`MANDATE_MODEL_FAST`, else `MANDATE_MODEL_DEFAULT`) are set, and, on the bus, the
/// `memory-learn` queue. Off, no pass is requested and nothing is recalled at a turn's start.
fn learner(memory: Option<&Arc<Memory>>, policy: &Policy) -> Result<Option<Learner>> {
    let Some(memory) = memory else {
        return Ok(None);
    };
    // An empty value reads as unset, as an unwired tofu variable leaves it.
    let set = |k: &str| env(k).ok().filter(|v| !v.trim().is_empty());
    let model = set("MANDATE_MODEL_FAST").or_else(|| set("MANDATE_MODEL_DEFAULT"));
    let (Some(url), Some(key), Some(model)) = (
        set("MANDATE_AI_GATEWAY_URL"),
        set("MANDATE_AI_GATEWAY_KEY"),
        model,
    ) else {
        tracing::info!(
            "MANDATE_AI_GATEWAY_URL, MANDATE_AI_GATEWAY_KEY or a model id not set: memory learning is off"
        );
        return Ok(None);
    };
    let queue = mandate::events::run::queue_var("memory-learn");
    if env("MANDATE_EVENT_BUS").is_ok() && env(&queue).is_err() {
        tracing::warn!("{queue} not set: memory learning is off");
        return Ok(None);
    }
    let gateway = Gateway::new(&url, key, model).map_err(|e| format!("AI gateway: {e}"))?;
    Ok(Some(Learner {
        memory: memory.clone(),
        model: Arc::new(gateway),
        policy: Arc::new(policy.clone()),
    }))
}

/// Composio app tools (docs/tools.md 18); off unless `MANDATE_COMPOSIO_API_KEY` is set.
fn composio(
    store: &Store,
    aws: &aws_config::SdkConfig,
) -> Result<Option<Arc<mandate::composio::Composio>>> {
    let Ok(key) = env("MANDATE_COMPOSIO_API_KEY") else {
        tracing::info!("MANDATE_COMPOSIO_API_KEY not set: Composio apps are off");
        return Ok(None);
    };
    let api = mandate::composio::ComposioHttp::new(key)?;
    // skills.find's text passes both screens; unconfigured, each refuses (fail closed).
    let c = mandate::composio::Composio::new(api, store.clone()).with_screens(
        screen(aws, "Composio skills are refused"),
        output_guard(aws),
    );
    Ok(Some(Arc::new(c)))
}

/// `code.run` on the AgentCore Code Interpreter `MANDATE_CODE_INTERPRETER_ID` (docs/tools.md 20);
/// off unless it is set.
fn code_backend(aws: &aws_config::SdkConfig) -> Option<Arc<dyn CodeBackend>> {
    let Ok(id) = env("MANDATE_CODE_INTERPRETER_ID") else {
        tracing::info!("MANDATE_CODE_INTERPRETER_ID not set: code.run is off");
        return None;
    };
    Some(Arc::new(AgentCoreCode::new(aws, id)))
}

/// `web.search` on AgentCore Web Search in its own region; off unless `MANDATE_WEB_SEARCH_REGION`
/// is set.
fn web_search(store: &Store, aws: &aws_config::SdkConfig) -> Option<Arc<dyn Tool>> {
    let Ok(region) = env("MANDATE_WEB_SEARCH_REGION") else {
        tracing::info!("MANDATE_WEB_SEARCH_REGION not set: web.search is off");
        return None;
    };
    let config = aws
        .clone()
        .into_builder()
        .region(aws_config::Region::new(region))
        .build();
    Some(Arc::new(WebSearch::new(
        store.clone(),
        Arc::new(AgentCoreSearch::new(&config)),
        output_guard(aws),
    )))
}

/// What schedules need from the environment (docs/tools.md 10); off unless
/// `MANDATE_SCHEDULE_GROUP` is set, and then every schedule variable and eve are required.
struct SchedulesConfig {
    scheduler: Arc<dyn Scheduler>,
    fire_queue: String,
    eve: EveClient,
}

fn schedules_config(aws: &aws_config::SdkConfig) -> Result<Option<SchedulesConfig>> {
    let Ok(group) = env("MANDATE_SCHEDULE_GROUP") else {
        tracing::info!("MANDATE_SCHEDULE_GROUP not set: schedules are off");
        return Ok(None);
    };
    let scheduler = EventBridgeScheduler::new(
        aws,
        group,
        env("MANDATE_SCHEDULE_TARGET_ARN")?,
        env("MANDATE_SCHEDULE_ROLE_ARN")?,
        env("MANDATE_SCHEDULE_DLQ_ARN")?,
    );
    let eve = env("MANDATE_EVE_URL").map_err(|_| "schedules need MANDATE_EVE_URL")?;
    let eve = EveClient::new(url::Url::parse(&eve).map_err(|e| format!("MANDATE_EVE_URL: {e}"))?)?;
    Ok(Some(SchedulesConfig {
        scheduler: Arc::new(scheduler),
        fire_queue: env("MANDATE_SCHEDULE_FIRE_QUEUE")?,
        eve,
    }))
}

/// Product events to PostHog; off unless `POSTHOG_API_KEY` is set.
fn posthog() -> Result<Option<mandate::events::Consumer>> {
    let Some(handler) = posthog_client()? else {
        tracing::info!("POSTHOG_API_KEY not set: product events stay in the core");
        return Ok(None);
    };
    Ok(Some(mandate::events::batch_consumer("posthog", handler)))
}

/// A PostHog client when `POSTHOG_API_KEY` is set; `POSTHOG_HOST` defaults to the EU region.
fn posthog_client() -> Result<Option<Posthog>> {
    let Ok(key) = env("POSTHOG_API_KEY") else {
        return Ok(None);
    };
    let host = std::env::var("POSTHOG_HOST").unwrap_or_else(|_| "https://eu.i.posthog.com".into());
    Ok(Some(Posthog::new(&host, key)?))
}

type Tasks = Vec<tokio::task::JoinHandle<()>>;

/// Email through SES: the event subscriber, the auth and invitation emails from WorkOS's events,
/// and bounce and complaint feedback; off unless `MANDATE_EMAIL_CONFIGURATION_SET` is set, and
/// then it needs its templates, WorkOS (for codes and names) and the web origin (for links).
fn email(
    store: &Store,
    aws: &aws_config::SdkConfig,
    workos: Option<workos::Client>,
) -> Result<Option<(Arc<Email>, Tasks)>> {
    use mandate::email::auth::{AuthMail, WorkosAuth};
    use mandate::email::{Ses, WorkosNames, feedback, templates::Templates};
    use mandate::events::email::TEMPLATES;
    let Ok(configuration_set) = env("MANDATE_EMAIL_CONFIGURATION_SET") else {
        tracing::info!("MANDATE_EMAIL_CONFIGURATION_SET not set: no email is sent");
        return Ok(None);
    };
    let dir = std::env::var("MANDATE_EMAIL_TEMPLATES").unwrap_or_else(|_| "/app/emails".into());
    let required = [TEMPLATES, mandate::email::auth::TEMPLATES].concat();
    let templates = Arc::new(Templates::load(Path::new(&dir), &required)?);
    let workos = workos.ok_or("email needs WORKOS_API_KEY and WORKOS_CLIENT_ID")?;
    let web_origin = env("MANDATE_WEB_ORIGIN")?;
    let ses: Arc<Ses> = Arc::new(Ses::new(aws, configuration_set));
    let names = Arc::new(WorkosNames(workos.clone()));
    let handler = Arc::new(Email::new(
        store.clone(),
        templates.clone(),
        ses.clone(),
        names.clone(),
        &web_origin,
    ));
    let auth = AuthMail::new(
        store.clone(),
        templates,
        ses,
        names,
        Arc::new(WorkosAuth(workos)),
        &web_origin,
    );
    let mut tasks = vec![tokio::spawn(auth.run())];
    match env("MANDATE_EMAIL_FEEDBACK_QUEUE") {
        Ok(queue) => tasks.push(tokio::spawn(feedback::run(
            store.clone(),
            aws_sdk_sqs::Client::new(aws),
            queue,
        ))),
        Err(_) => {
            tracing::warn!("MANDATE_EMAIL_FEEDBACK_QUEUE not set: bounces are not suppressed")
        }
    }
    Ok(Some((handler, tasks)))
}

/// What the channels need from the environment (docs/channels.md 13); off unless
/// `MANDATE_SLACK_SIGNING_SECRET` is set.
struct ChannelsConfig {
    signing_secret: Secret,
    client_id: String,
    client_secret: Secret,
    proxy_key: Secret,
    creds: Arc<dyn CredentialStore>,
    slack: Arc<dyn SlackApi>,
    /// eve's view of the core's private origin (`MANDATE_CORE_PRIVATE_URL`): file and upload URLs
    /// eve is handed point there.
    private_base: Option<String>,
    /// WhatsApp and SMS; off unless `MANDATE_TWILIO_ACCOUNT_SID` is set.
    twilio: Option<Arc<Twilio>>,
}

fn channels_config(aws: &aws_config::SdkConfig) -> Result<Option<ChannelsConfig>> {
    let Ok(signing_secret) = env("MANDATE_SLACK_SIGNING_SECRET") else {
        tracing::info!("MANDATE_SLACK_SIGNING_SECRET not set: channels are off");
        return Ok(None);
    };
    let proxy_key = env("MANDATE_CHANNEL_PROXY_KEY")?;
    // 32 random bytes, base64url: anything shorter is not the key deploy.md makes.
    if proxy_key.len() < 43 {
        return Err("MANDATE_CHANNEL_PROXY_KEY is shorter than 32 random bytes".into());
    }
    let private_base = env("MANDATE_CORE_PRIVATE_URL").ok();
    if private_base.is_none() {
        tracing::warn!("MANDATE_CORE_PRIVATE_URL not set: eve gets no Slack file or upload URLs");
    }
    let creds: Arc<dyn CredentialStore> = Arc::new(SecretsManagerStore::new(
        aws,
        env("MANDATE_CREDENTIAL_PREFIX")?,
        env("MANDATE_CREDENTIAL_KMS_KEY")?,
    ));
    Ok(Some(ChannelsConfig {
        signing_secret: Secret::new(signing_secret),
        client_id: env("MANDATE_SLACK_CLIENT_ID")?,
        client_secret: Secret::new(env("MANDATE_SLACK_CLIENT_SECRET")?),
        proxy_key: Secret::new(proxy_key),
        creds,
        slack: Arc::new(SlackHttp::new()?),
        private_base,
        // An empty value reads as unset, as an unwired tofu variable leaves it.
        twilio: Twilio::from_env(|k| env(k).ok().filter(|v| !v.is_empty()))
            .map_err(|e| e.to_string())?,
    }))
}

/// The gateway's webhooks, the proxy, and the channel consumers. They need eve and the web API (for
/// the relay and the link page); without them channels stay off.
fn channels(
    state: &Arc<AppState>,
    config: &ChannelsConfig,
    conv: Option<Arc<Conversations>>,
) -> Result<Option<(axum::Router, Vec<mandate::events::Consumer>)>> {
    let (Some(conv), Ok(eve), Ok(web_origin), Ok(api_origin)) = (
        conv,
        env("MANDATE_EVE_URL"),
        env("MANDATE_WEB_ORIGIN"),
        env("MANDATE_API_ORIGIN"),
    ) else {
        tracing::warn!("channels need eve and the web API configured: channels are off");
        return Ok(None);
    };
    let eve = url::Url::parse(&eve).map_err(|e| format!("MANDATE_EVE_URL: {e}"))?;
    let guard = conv.guard.clone();
    let file_base = config.private_base.as_ref().map(|b| {
        format!(
            "{}/private/v1/channels/slack/files/",
            b.trim_end_matches('/')
        )
    });
    let adapter = Arc::new(SlackAdapter::new(
        config.signing_secret.clone(),
        file_base,
        config.slack.clone(),
        config.creds.clone(),
    ));
    let key = DecisionKey::parse(&env("MANDATE_DECISION_KEY")?)
        .map_err(|e| format!("MANDATE_DECISION_KEY: {e}"))?;
    let actions: Arc<dyn CoreActions> = Arc::new(Decisions::new(state.store.clone(), key.clone()));
    let twilio = config.twilio.as_ref();
    let twilio_adapters = twilio.map_or(vec![], |t| t.adapters(config.private_base.as_deref()));
    let gateway = gateway::Gateway::new(
        state.store.clone(),
        state.assertion_signing_key.clone(),
        eve,
        actions,
        [
            vec![adapter.clone() as Arc<dyn mandate::channels::Adapter>],
            twilio_adapters,
        ]
        .concat(),
        api_origin,
        &web_origin,
    )?;
    let proxy = proxy::Proxy::new(
        state.store.clone(),
        config.proxy_key.clone(),
        config.creds.clone(),
        config.slack.clone(),
        adapter,
        guard.clone(),
        config.private_base.clone(),
        Duration::from_secs(1),
    );
    let mut routes = gateway::public_routes(gateway).merge(proxy::private_routes(proxy));
    // One Deliver per kind.
    let mut delivers: Vec<Arc<dyn Deliver>> = vec![Arc::new(SlackDeliver::new(
        config.slack.clone(),
        config.creds.clone(),
    ))];
    if let Some(t) = twilio {
        routes = routes.merge(t.private_routes(
            state.store.clone(),
            config.proxy_key.clone(),
            guard.clone(),
        ));
        delivers.extend(t.delivers());
    }
    let cards = Cards::new(state.store.clone(), delivers, guard, key, &web_origin);
    let consumers = vec![
        mandate::events::consumer(
            "channel-cleanup",
            Cleanup {
                creds: config.creds.clone(),
                revokers: vec![Arc::new(SlackRevoke(config.slack.clone()))],
            },
        ),
        mandate::events::consumer("approval-notify", ApprovalNotify(cards.clone())),
        mandate::events::consumer("card-update", CardUpdate(cards)),
    ];
    Ok(Some((routes, consumers)))
}

/// The web app's API, and the agent conversations when eve is configured; off unless WorkOS
/// and both origins are configured.
fn web_api(
    state: &Arc<AppState>,
    aws: &aws_config::SdkConfig,
    channels: Option<&ChannelsConfig>,
    (memory, sessions): (Option<Arc<Memory>>, Arc<Sessions>),
    asks: &Asks,
) -> Result<Option<(axum::Router, Option<Arc<Conversations>>)>> {
    let (Ok(key), Ok(client_id), Ok(web_origin), Ok(api_origin)) = (
        env("WORKOS_API_KEY"),
        env("WORKOS_CLIENT_ID"),
        env("MANDATE_WEB_ORIGIN"),
        env("MANDATE_API_ORIGIN"),
    ) else {
        tracing::warn!(
            "WORKOS_API_KEY, WORKOS_CLIENT_ID, MANDATE_WEB_ORIGIN or MANDATE_API_ORIGIN not set: the web API is off"
        );
        return Ok(None);
    };
    let client = workos::Client::builder()
        .api_key(key)
        .client_id(client_id)
        .build();
    let api_state = Arc::new(ApiState {
        store: state.store.clone(),
        web_origin,
        auth: Arc::new(WorkosAuth::new(client)),
        sso_redirect_uri: format!("{}/v1/auth/sso/callback", api_origin.trim_end_matches('/')),
        trust_cf_ip: std::env::var("MANDATE_TRUST_CF_IP").as_deref() == Ok("1"),
        catalog: state.catalog.clone(),
        debug_routes: std::env::var("MANDATE_DEBUG_ROUTES").as_deref() == Ok("1"),
    });
    let mut web = api::router(api_state.clone());
    web = web.merge(api::with_routes(
        mandate::settings::routes(),
        api_state.clone(),
    ));
    if let Some(c) = channels {
        let app = Arc::new(SlackApp {
            client_id: c.client_id.clone(),
            client_secret: c.client_secret.clone(),
            slack: c.slack.clone(),
            creds: c.creds.clone(),
            api_origin: api_origin.clone(),
        });
        web = web.merge(api::with_routes(
            mandate::channels::identity::web_routes(app),
            api_state.clone(),
        ));
        if let Some(t) = &c.twilio {
            web = web.merge(api::with_routes(t.web_routes(), api_state.clone()));
        }
    }
    web = web.merge(api::with_routes(
        api::browser::routes(sessions),
        api_state.clone(),
    ));
    if let Some(m) = memory {
        let routes = api::memory::routes(m.clone()).merge(api::team_memory::routes(m));
        web = web.merge(api::with_routes(routes, api_state.clone()));
    }
    web = web.merge(api::with_routes(
        api::schedules::routes(),
        api_state.clone(),
    ));
    let today = Arc::new(mandate::today::Today::new(state.clone(), output_guard(aws)));
    web = web.merge(api::with_routes(
        api::today::routes(today),
        api_state.clone(),
    ));
    let conv = agent_conversations(state, &api_state, aws)?;
    if let Some(conv) = &conv {
        web = web.merge(api::with_routes(
            conversations::routes(conv.clone()),
            api_state.clone(),
        ));
    }
    let home_inbox = Arc::new(api::home_inbox::HomeInbox {
        conversations: conv.clone(),
    });
    web = web.merge(api::with_routes(
        api::home_inbox::routes(home_inbox),
        api_state.clone(),
    ));
    let requests = Arc::new(Requests {
        store: state.store.clone(),
        screen: asks.screen.clone(),
        guard: asks.guard.clone(),
        conversations: conv.clone(),
    });
    web = web.merge(api::with_routes(
        api::requests::routes(requests),
        api_state.clone(),
    ));
    let threads = Arc::new(api::agent_threads::AgentThreads {
        store: state.store.clone(),
        screen: asks.screen.clone(),
        guard: asks.guard.clone(),
    });
    web = web.merge(api::with_routes(
        api::agent_threads::routes(threads),
        api_state.clone(),
    ));
    web = web.merge(api::with_routes(
        api::debug::routes(&api_state, conv.clone()),
        api_state,
    ));
    Ok(Some((web, conv)))
}

/// The agent conversations; off unless `MANDATE_EVE_URL` is set.
fn agent_conversations(
    state: &Arc<AppState>,
    api_state: &Arc<ApiState>,
    aws: &aws_config::SdkConfig,
) -> Result<Option<Arc<Conversations>>> {
    let Ok(url) = env("MANDATE_EVE_URL") else {
        tracing::warn!("MANDATE_EVE_URL not set: /v1/conversations is off");
        return Ok(None);
    };
    let eve = EveClient::new(url::Url::parse(&url).map_err(|e| format!("MANDATE_EVE_URL: {e}"))?)?;
    let guard: Arc<dyn Guard> = match (
        env("MANDATE_GUARDRAIL_ID"),
        env("MANDATE_GUARDRAIL_VERSION"),
    ) {
        (Ok(id), Ok(version)) => Arc::new(BedrockGuard::new(aws, id, version)),
        _ => {
            tracing::warn!(
                "MANDATE_GUARDRAIL_ID or MANDATE_GUARDRAIL_VERSION not set: every agent message is withheld"
            );
            Arc::new(Unconfigured)
        }
    };
    Ok(Some(Conversations::new(
        state.clone(),
        api_state.clone(),
        eve,
        guard,
        Duration::from_secs(1),
    )))
}

async fn sync_loop(store: Store, client: workos::Client) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        match sync_directory(&store, &client, &client).await {
            Ok(0) => {}
            Ok(applied) => tracing::info!(applied, "directory synced"),
            Err(e) => tracing::error!(error = %e, "directory sync failed"),
        }
    }
}

/// SIGTERM or ctrl-c: stop accepting connections and let in-flight requests finish.
async fn shutdown() {
    let mut term = signal(SignalKind::terminate()).expect("install the SIGTERM handler");
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
    tracing::info!("shutting down");
}

#[cfg(test)]
mod tests {
    use super::{healthz_url, probe, read_hosts};
    use axum::http::StatusCode;
    use axum::routing::get;

    #[test]
    fn healthz_url_asks_loopback_on_the_bind_port() {
        assert_eq!(
            healthz_url("0.0.0.0:8080").unwrap(),
            "http://127.0.0.1:8080/healthz"
        );
        assert_eq!(
            healthz_url("[::]:9000").unwrap(),
            "http://127.0.0.1:9000/healthz"
        );
        assert!(healthz_url("localhost").is_err());
    }

    #[tokio::test]
    async fn probe_passes_on_2xx_and_fails_otherwise() {
        let app = axum::Router::new()
            .route("/healthz", get(|| async { "ok" }))
            .route("/down", get(|| async { StatusCode::SERVICE_UNAVAILABLE }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await });
        assert!(probe(&format!("http://{addr}/healthz")).await.is_ok());
        assert!(probe(&format!("http://{addr}/down")).await.is_err());
        // Nothing listening: refused, not a pass.
        let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gone = closed.local_addr().unwrap();
        drop(closed);
        assert!(probe(&format!("http://{gone}/healthz")).await.is_err());
    }

    #[test]
    fn read_hosts_are_trimmed_lowercased_and_never_empty() {
        assert_eq!(
            read_hosts(" Example.COM, ,docs.rs,,"),
            vec!["example.com", "docs.rs"]
        );
        assert!(read_hosts("").is_empty());
    }
}
