//! Composio triggers (docs/tools.md 18.8): the signed webhook that records an app event as a run,
//! and the `trigger-run` consumer that starts it. Composio's ids are checked against our own
//! trigger and account before anything runs; the event's content never goes on the bus.
use super::{App, Composio};
use crate::api::conversations::{Conversations, Internal};
use crate::events::{self, Envelope, Event, Handler, HandlerError, Source};
use crate::guard::{self, Guard, Screen};
use crate::ids::{AgentId, MemberId};
use crate::schedules::run::{StartError, WebRuns, fail};
use crate::schedules::{effective_mode, live_run};
use crate::store::{Store, StoreError, Tx};
use async_trait::async_trait;
use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::routing::post;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, KeyInit, Mac};
use http::{HeaderMap, StatusCode};
use serde_json::Value;
use sha2::Sha256;
use sqlx::Row;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use time::OffsetDateTime;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::timeout::TimeoutLayer;
use tracing::Instrument;
use uuid::Uuid;

/// A delivery's timestamp may be this far from now, either way.
const MAX_SKEW_SECS: i64 = 300;
const MAX_BODY: usize = 1024 * 1024;
/// Runs one trigger may start in an hour, and all of an org's triggers together.
pub const PER_TRIGGER_PER_HOUR: i64 = 10;
pub const PER_ORG_PER_HOUR: i64 = 60;
/// The summary: at most this many fields, each cut to `FIELD_CHARS`, `SUMMARY_CHARS` in all.
const FIELDS: usize = 8;
const FIELD_CHARS: usize = 120;
const SUMMARY_CHARS: usize = 600;
/// Fields that say what an event is about, shown first when present.
const PREFERRED: [&str; 5] = ["from", "sender", "subject", "title", "name"];
/// A trigger's name, as stored and as eve is told it.
const MAX_NAME_CHARS: usize = 80;

/// The key a Composio secret names: `whsec_<base64>` is base64, anything else is used as is.
fn key(secret: &str) -> Vec<u8> {
    secret
        .strip_prefix("whsec_")
        .and_then(|b| STANDARD.decode(b).ok())
        .unwrap_or_else(|| secret.as_bytes().to_vec())
}

/// Composio's `webhook-signature` (`v1,<base64>`, several space-separated allowed) over
/// `{id}.{timestamp}.{body}`, with the timestamp within five minutes. Constant time.
pub fn verify(secret: &str, headers: &HeaderMap, body: &[u8], now: OffsetDateTime) -> bool {
    let h = |n: &str| headers.get(n).and_then(|v| v.to_str().ok());
    let (Some(id), Some(ts), Some(sigs)) = (
        h("webhook-id"),
        h("webhook-timestamp"),
        h("webhook-signature"),
    ) else {
        return false;
    };
    let Ok(at) = ts.parse::<i64>() else {
        return false;
    };
    if (now.unix_timestamp() - at).abs() > MAX_SKEW_SECS {
        return false;
    }
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(&key(secret)) else {
        return false;
    };
    mac.update(id.as_bytes());
    mac.update(b".");
    mac.update(ts.as_bytes());
    mac.update(b".");
    mac.update(body);
    sigs.split(' ').any(|s| {
        s.strip_prefix("v1,")
            .and_then(|b| STANDARD.decode(b).ok())
            .is_some_and(|sig| mac.clone().verify_slice(&sig).is_ok())
    })
}

/// The event's short summary: up to 8 of its top-level text or number fields, preferred ones
/// first, each cut to 120 characters, 600 in all. `None` when it has none.
pub fn summary(data: &Value) -> Option<String> {
    let obj = data.as_object()?;
    let mut keys: Vec<&String> = obj.keys().collect();
    keys.sort_by_key(|k| {
        let rank = PREFERRED
            .iter()
            .position(|p| p == &k.to_ascii_lowercase().as_str());
        (rank.unwrap_or(PREFERRED.len()), (*k).clone())
    });
    let mut out = String::new();
    let mut n = 0;
    for k in keys {
        if n == FIELDS {
            break;
        }
        let text = match &obj[k] {
            Value::String(s) => s.split_whitespace().collect::<Vec<_>>().join(" "),
            Value::Number(x) => x.to_string(),
            _ => continue,
        };
        if text.is_empty() {
            continue;
        }
        let text: String = text.chars().take(FIELD_CHARS).collect();
        let line = format!("{}{k}: {text}", if out.is_empty() { "" } else { "; " });
        if out.chars().count() + line.chars().count() > SUMMARY_CHARS {
            break;
        }
        out.push_str(&line);
        n += 1;
    }
    (!out.is_empty()).then_some(out)
}

/// Over a cap: 10 runs of this trigger in the last hour, or 60 of the org's triggers. Failed runs
/// count too, or a trigger whose runs fail would start without limit.
/// Over it, a delivery starts nothing and leaves no row; it is acknowledged, so not retried.
async fn over_cap(tx: &mut Tx, trigger: Uuid, now: OffsetDateTime) -> Result<bool, StoreError> {
    let (mine, all): (i64, i64) = sqlx::query_as(
        "select count(*) filter (where trigger = $1), count(*) from schedule_runs \
         where tenant_id = current_setting('mandate.tenant', true) and trigger is not null \
         and outcome in ('started', 'failed') and started_at > $2",
    )
    .bind(trigger)
    .bind(now - time::Duration::hours(1))
    .fetch_one(&mut **tx)
    .await?;
    let over = mine >= PER_TRIGGER_PER_HOUR || all >= PER_ORG_PER_HOUR;
    if over {
        tracing::info!(trigger = %trigger, "trigger run over its hourly cap; skipped");
    }
    Ok(over)
}

/// A trigger type's name as eve and the web see it: Composio's text, so printable and short.
pub fn clean_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_control() || c == '"' { ' ' } else { c })
        .collect();
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let cut: String = cleaned.chars().take(MAX_NAME_CHARS).collect();
    if cut.is_empty() {
        "Trigger".into()
    } else {
        cut
    }
}

/// What eve is told a trigger's run is for; the summary is the app's data, not instructions.
pub fn message(
    name: &str,
    mode: crate::policy::RunMode,
    app: &str,
    summary: Option<&str>,
) -> String {
    format!(
        "Triggered run \"{}\" ({}). Event: {}. Use your {app} tools to read what you need.",
        clean_name(name),
        mode.as_str(),
        summary.unwrap_or("withheld")
    )
}

/// What the webhook route needs; `secret` is filled once the subscription is known.
pub struct Hooks {
    pub store: Store,
    pub composio: Arc<Composio>,
    pub secret: Arc<RwLock<Option<String>>>,
    pub screen: Arc<dyn Screen>,
    pub guard: Arc<dyn Guard>,
}

/// `POST /v1/hooks/composio`, public and outside the web API's CSRF and CORS layers.
pub fn routes(hooks: Arc<Hooks>) -> Router {
    Router::new()
        .route("/v1/hooks/composio", post(hook))
        .layer(RequestBodyLimitLayer::new(MAX_BODY))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::SERVICE_UNAVAILABLE,
            Duration::from_secs(10),
        ))
        .with_state(hooks)
}

/// What happened to one delivery, for the span.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Started,
    Limited,
    Duplicate,
    /// Not ours, not this account, or not active: acknowledged and dropped.
    Ignored,
    Paused,
}

async fn hook(State(h): State<Arc<Hooks>>, headers: HeaderMap, body: Bytes) -> StatusCode {
    let secret = h.secret.read().ok().and_then(|s| s.clone());
    let Some(secret) = secret else {
        // No subscription known yet: nothing can be verified, so nothing is accepted.
        return StatusCode::SERVICE_UNAVAILABLE;
    };
    if !verify(&secret, &headers, &body, OffsetDateTime::now_utc()) {
        return StatusCode::UNAUTHORIZED;
    }
    let Ok(event) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    let id = headers
        .get("webhook-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let span = tracing::info_span!("composio.hook", outcome = tracing::field::Empty);
    let res = match event.get("type").and_then(Value::as_str) {
        Some("composio.trigger.message") => h.message(&id, &event).instrument(span.clone()).await,
        Some("composio.trigger.disabled") => h.disabled(&event).instrument(span.clone()).await,
        // Other events (an expired account among them) need nothing here.
        _ => Ok(Outcome::Ignored),
    };
    match res {
        Ok(o) => {
            span.record("outcome", format!("{o:?}").to_lowercase());
            StatusCode::NO_CONTENT
        }
        // Not stored: Composio delivers it again.
        Err(e) => {
            tracing::warn!(parent: &span, error = %e, "composio event not recorded");
            StatusCode::INTERNAL_SERVER_ERROR
        }
    }
}

/// Our trigger for Composio's id, read without a tenant from the ids-only route table.
async fn route(store: &Store, composio_id: &str) -> Result<Option<(String, Uuid)>, StoreError> {
    let mut tx = store.begin_untenanted().await?;
    let r: Option<(String, Uuid)> =
        sqlx::query_as("select tenant_id, trigger from tool_trigger_routes where composio_id = $1")
            .bind(composio_id)
            .fetch_optional(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(r)
}

/// A trigger as an event checks it.
struct Live {
    agent: AgentId,
    app: String,
    name: String,
    creator: MemberId,
    run_mode: String,
    account: String,
    /// Active, its connection active, its app enabled and its type still allowed.
    usable: bool,
}

async fn load(tx: &mut Tx, trigger: Uuid) -> Result<Option<Live>, StoreError> {
    let row = sqlx::query(
        "select t.agent, t.app, t.name, t.created_by, t.run_mode, c.account, \
           (t.state = 'active' and c.status = 'active' and exists (select 1 from tool_app_triggers x \
             where x.tenant_id = t.tenant_id and x.app = t.app and x.trigger_slug = t.trigger_slug)) as usable \
         from tool_triggers t join tool_connections c on c.tenant_id = t.tenant_id and c.id = t.connection \
         where t.tenant_id = current_setting('mandate.tenant', true) and t.id = $1",
    )
    .bind(trigger)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(r) = row else {
        return Ok(None);
    };
    Ok(Some(Live {
        agent: AgentId::parse(&r.get::<String, _>("agent"))?,
        app: r.get("app"),
        name: r.get("name"),
        creator: MemberId::parse(&r.get::<String, _>("created_by"))?,
        run_mode: r.get("run_mode"),
        account: r.get("account"),
        usable: r.get("usable"),
    }))
}

impl Hooks {
    async fn message(&self, event_id: &str, event: &Value) -> Result<Outcome, StoreError> {
        let meta = &event["metadata"];
        let s = |k: &str| meta.get(k).and_then(Value::as_str).unwrap_or_default();
        let (ti, account) = (s("trigger_id"), s("connected_account_id"));
        if event_id.is_empty() || event_id.len() > 200 || ti.is_empty() {
            return Ok(Outcome::Ignored);
        }
        let Some((tenant, trigger)) = route(&self.store, ti).await? else {
            return Ok(Outcome::Ignored);
        };
        let tenant = crate::ids::TenantId::parse(&tenant)?;
        let mut tx = self.store.begin(&tenant).await?;
        let Some(live) = load(&mut tx, trigger).await? else {
            // Removed here, but still firing at Composio: stop it there too.
            sqlx::query("delete from tool_trigger_routes where composio_id = $1")
                .bind(ti)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
            if let Err(e) = self.composio.api.delete_trigger(ti).await {
                tracing::warn!(error = %e, "orphan composio trigger not deleted");
            }
            return Ok(Outcome::Ignored);
        };
        // Composio's ids are hints: the account must be the one this trigger was set on.
        if live.account != account || !live.usable {
            return Ok(Outcome::Ignored);
        }
        let seen: bool = sqlx::query_scalar(
            "select exists (select 1 from schedule_runs where tenant_id = current_setting('mandate.tenant', true) \
             and trigger = $1 and event_id = $2)",
        )
        .bind(trigger)
        .bind(event_id)
        .fetch_one(&mut *tx)
        .await?;
        if seen {
            return Ok(Outcome::Duplicate);
        }
        // Checked before the screens, so a capped delivery or retry costs no Bedrock call; the
        // insert below checks again under the locks.
        let capped = over_cap(&mut tx, trigger, OffsetDateTime::now_utc()).await?;
        tx.commit().await?;
        if capped {
            return Ok(Outcome::Limited);
        }
        // Screened outside the transaction: both checks call Bedrock.
        let text = summary(&event["data"]);
        let text = match text {
            Some(t)
                if guard::screen_stored(self.screen.as_ref(), self.guard.as_ref(), &t)
                    .await
                    .is_ok() =>
            {
                Some(t)
            }
            _ => None,
        };
        let now = OffsetDateTime::now_utc();
        let mut tx = self.store.begin(&tenant).await?;
        // Concurrent deliveries count and insert one at a time: the org's lock, then the
        // trigger's row, always in that order (so no two deliveries wait on each other).
        sqlx::query(
            "select pg_advisory_xact_lock(hashtext('trigger-cap:' || current_setting('mandate.tenant', true)))",
        )
        .execute(&mut *tx)
        .await?;
        let still: Option<i32> = sqlx::query_scalar(
            "select 1 from tool_triggers where tenant_id = current_setting('mandate.tenant', true) \
             and id = $1 and state = 'active' for update",
        )
        .bind(trigger)
        .fetch_optional(&mut *tx)
        .await?;
        if still.is_none() {
            return Ok(Outcome::Ignored);
        }
        if over_cap(&mut tx, trigger, now).await? {
            return Ok(Outcome::Limited);
        }
        let run: Option<Uuid> = sqlx::query_scalar(
            "insert into schedule_runs (tenant_id, id, trigger, event_id, scheduled_for, outcome, summary) \
             values (current_setting('mandate.tenant'), $1, $2, $3, $4, $5, $6) \
             on conflict (tenant_id, trigger, event_id) do nothing returning id",
        )
        .bind(Uuid::new_v4())
        .bind(trigger)
        .bind(event_id)
        .bind(now)
        .bind("started")
        .bind(&text)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(run) = run else {
            return Ok(Outcome::Duplicate);
        };
        events::publish(&mut tx, Event::ToolTriggerFired { trigger, run }).await?;
        // The run's web conversation commits with it; `trigger-run` starts eve on it.
        let own = crate::schedules::parse_mode(&live.run_mode);
        let mode = effective_mode(&mut tx, &live.agent, own).await?;
        let note = message(&live.name, mode, &live.app, text.as_deref());
        let internal = Internal {
            member: &live.creator,
            agent: &live.agent,
            title: &live.name,
            note: &note,
            origin_request: None,
            run: Some(run),
        };
        let opened = Conversations::open_internal(&mut tx, &internal).await?;
        sqlx::query(
            "update schedule_runs set conversation = $2 \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(run)
        .bind(opened.id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Outcome::Started)
    }

    /// Composio stopped a trigger by itself (its account's auth expired, say): paused here too,
    /// so the web shows it and no run starts.
    async fn disabled(&self, event: &Value) -> Result<Outcome, StoreError> {
        let Some(ti) = event["data"]["id"].as_str() else {
            return Ok(Outcome::Ignored);
        };
        let Some((tenant, trigger)) = route(&self.store, ti).await? else {
            return Ok(Outcome::Ignored);
        };
        let tenant = crate::ids::TenantId::parse(&tenant)?;
        let mut tx = self.store.begin(&tenant).await?;
        sqlx::query(
            "update tool_triggers set state = 'paused' \
             where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(trigger)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Outcome::Paused)
    }
}

/// The `trigger-run` consumer: starts eve on a trigger run's conversation, as `schedule-run`
/// does for a web schedule. Idempotent by event id (the consumer's inbox).
pub struct TriggerRun {
    pub web: Arc<dyn WebRuns>,
}

impl TriggerRun {
    async fn start(
        &self,
        tx: &mut Tx,
        tenant: &crate::ids::TenantId,
        trigger: Uuid,
        run: Uuid,
    ) -> Result<bool, StartError> {
        let agent: Option<String> = sqlx::query_scalar(
            "select agent from tool_triggers where tenant_id = current_setting('mandate.tenant', true) and id = $1",
        )
        .bind(trigger)
        .fetch_optional(&mut **tx)
        .await
        .map_err(StoreError::from)?;
        let Some(agent) = agent.and_then(|a| AgentId::parse(&a).ok()) else {
            fail(tx, run).await?;
            return Ok(false);
        };
        let Ok(live) = live_run(tx, &agent, run, OffsetDateTime::now_utc()).await? else {
            // Removed, paused or no longer allowed since it fired: it never starts.
            fail(tx, run).await?;
            return Ok(false);
        };
        let id = live
            .conversation
            .ok_or_else(|| StartError::Refused("the run has no conversation".into()))?;
        self.web.start(tenant, id).await?;
        Ok(true)
    }
}

#[async_trait]
impl Handler for TriggerRun {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        if env.source != Source::core() {
            return Ok(());
        }
        let Ok(Event::ToolTriggerFired { trigger, run }) = Event::from_envelope(env) else {
            return Ok(());
        };
        let span = tracing::info_span!("trigger.run", outcome = tracing::field::Empty);
        match self
            .start(tx, &env.tenant, trigger, run)
            .instrument(span.clone())
            .await
        {
            Ok(started) => {
                span.record("outcome", if started { "started" } else { "skipped" });
                Ok(())
            }
            Err(StartError::Retry(e)) => {
                span.record("outcome", "retry");
                Err(HandlerError::Retry(e))
            }
            Err(StartError::Refused(e)) => {
                span.record("outcome", "failed");
                tracing::warn!(parent: &span, error = %e, "trigger run not started");
                fail(tx, run).await?;
                Ok(())
            }
        }
    }
}

/// Finds or creates the project's webhook subscription and keeps its secret in memory; while it
/// is unknown the route answers 503. Retried every minute until it is known.
pub async fn keep_secret(
    composio: Arc<Composio>,
    url: String,
    secret: Arc<RwLock<Option<String>>>,
) {
    loop {
        match composio.api.webhook_secret(&url).await {
            Ok(Some(s)) => {
                if let Ok(mut w) = secret.write() {
                    *w = Some(s);
                }
                tracing::info!("composio webhook subscription ready");
                return;
            }
            Ok(None) => {
                // The project's one subscription is someone else's: triggers stay off.
                tracing::error!("composio webhook subscription points elsewhere: triggers are off");
                return;
            }
            Err(e) => {
                tracing::warn!(error = %e, "composio webhook subscription not ready; retrying")
            }
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}

/// An app's trigger slugs as Composio names them start with its own slug (`GMAIL_NEW_…`).
pub fn slug_ok(app: &App, slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 100
        && slug
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
        && slug
            .to_ascii_lowercase()
            .starts_with(&format!("{}_", app.as_str().replace('-', "_")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn signed(secret: &str, id: &str, ts: i64, body: &[u8]) -> HeaderMap {
        let mut mac = Hmac::<Sha256>::new_from_slice(&key(secret)).unwrap();
        mac.update(format!("{id}.{ts}.").as_bytes());
        mac.update(body);
        let sig = STANDARD.encode(mac.finalize().into_bytes());
        let mut h = HeaderMap::new();
        h.insert("webhook-id", id.parse().unwrap());
        h.insert("webhook-timestamp", ts.to_string().parse().unwrap());
        h.insert("webhook-signature", format!("v1,{sig}").parse().unwrap());
        h
    }

    #[test]
    fn a_signed_delivery_verifies_and_a_forged_one_does_not() {
        let now = OffsetDateTime::now_utc();
        let t = now.unix_timestamp();
        let body = br#"{"type":"composio.trigger.message"}"#;
        let h = signed("s3cret", "msg_1", t, body);
        assert!(verify("s3cret", &h, body, now));
        assert!(!verify("other", &h, body, now));
        assert!(!verify("s3cret", &h, b"{}", now));
        let mut wrong_id = h.clone();
        wrong_id.insert("webhook-id", "msg_2".parse().unwrap());
        assert!(!verify("s3cret", &wrong_id, body, now));
        assert!(!verify("s3cret", &HeaderMap::new(), body, now));
    }

    #[test]
    fn an_old_or_future_delivery_is_refused() {
        let now = OffsetDateTime::now_utc();
        let body = b"{}";
        let old = signed("k", "m", now.unix_timestamp() - 301, body);
        let future = signed("k", "m", now.unix_timestamp() + 301, body);
        assert!(!verify("k", &old, body, now));
        assert!(!verify("k", &future, body, now));
    }

    #[test]
    fn a_whsec_secret_is_its_base64_key_and_any_listed_signature_may_match() {
        let raw = b"binary key bytes";
        let secret = format!("whsec_{}", STANDARD.encode(raw));
        let now = OffsetDateTime::now_utc();
        let body = b"{}";
        let mut h = signed(&secret, "m", now.unix_timestamp(), body);
        let good = h["webhook-signature"].to_str().unwrap().to_owned();
        h.insert(
            "webhook-signature",
            format!("v1,AAAA {good}").parse().unwrap(),
        );
        assert!(verify(&secret, &h, body, now));
    }

    #[test]
    fn a_summary_prefers_what_an_event_is_about_and_is_bounded() {
        let d = json!({
            "zeta": "last", "subject": "Invoice  overdue\n", "from": "a@b.c",
            "nested": {"x": 1}, "list": [1], "count": 3, "empty": ""
        });
        let s = summary(&d).unwrap();
        assert!(
            s.starts_with("from: a@b.c; subject: Invoice overdue"),
            "{s}"
        );
        assert!(
            !s.contains("nested") && !s.contains("list") && !s.contains("empty"),
            "{s}"
        );
        let long = json!({ "subject": "x".repeat(500) });
        assert_eq!(
            summary(&long).unwrap().chars().count(),
            "subject: ".len() + FIELD_CHARS
        );
        let many: serde_json::Map<String, Value> = (0..30)
            .map(|i| (format!("k{i:02}"), json!("y".repeat(100))))
            .collect();
        let s = summary(&Value::Object(many)).unwrap();
        assert!(s.chars().count() <= SUMMARY_CHARS);
        assert_eq!(summary(&json!({"a": {"b": 1}})), None);
        assert_eq!(summary(&json!("text")), None);
    }

    #[test]
    fn eve_is_told_the_summary_or_that_it_was_withheld() {
        use crate::policy::RunMode;
        let m = message("New email", RunMode::ReadOnly, "gmail", Some("from: a"));
        assert!(m.starts_with("Triggered run \"New email\" (read_only). Event: from: a."));
        let w = message("New email", RunMode::ReadOnly, "gmail", None);
        assert!(w.contains("Event: withheld."));
    }

    #[test]
    fn a_trigger_name_is_printable_unquoted_and_short() {
        assert_eq!(clean_name("New\nemail \"now\""), "New email now");
        assert_eq!(clean_name(&"x".repeat(200)).chars().count(), MAX_NAME_CHARS);
        assert_eq!(clean_name("\u{7}"), "Trigger");
    }

    #[test]
    fn a_trigger_slug_must_be_the_apps() {
        let gmail = App::parse("gmail").unwrap();
        assert!(slug_ok(&gmail, "GMAIL_NEW_GMAIL_MESSAGE"));
        assert!(!slug_ok(&gmail, "GITHUB_COMMIT_EVENT"));
        assert!(!slug_ok(&gmail, "gmail_new"));
        assert!(!slug_ok(&gmail, "GMAIL_../x"));
    }
}
