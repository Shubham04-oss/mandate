//! Starts the publisher and consumers from the environment.
use super::consume::Consumer;
use super::publisher::{BusSink, InProcessSink, Sink, outbox_lag, publish_pending};
use super::sign::{KeyError, Keyring, Signer};
use crate::store::Store;
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;

#[derive(Debug, thiserror::Error)]
pub enum StartError {
    #[error(transparent)]
    Key(#[from] KeyError),
    #[error("{0} is not set")]
    Missing(String),
    #[error("MANDATE_EVENT_BUS is set but no event public key is configured")]
    NoKeys,
}

/// `MANDATE_QUEUE_<NAME>`, the name upper-cased with `-` as `_`.
pub fn queue_var(name: &str) -> String {
    format!("MANDATE_QUEUE_{}", name.to_uppercase().replace('-', "_"))
}

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

/// With `MANDATE_EVENT_BUS` set, publishes to that bus and runs each consumer on its own SQS
/// queue, and refuses to start without `MANDATE_EVENT_SIGNING_KEY`; otherwise delivers to the
/// consumers in this process, and without a signing key events wait in the outbox unsigned.
pub async fn start(
    store: &Store,
    aws: &aws_config::SdkConfig,
    consumers: Vec<Consumer>,
) -> Result<Vec<JoinHandle<()>>, StartError> {
    let signer = var("MANDATE_EVENT_SIGNING_KEY")
        .map(|p| Signer::from_pem_file(&p))
        .transpose()?;
    let mut keys = Keyring::from_spec(&var("MANDATE_EVENT_PUBLIC_KEYS").unwrap_or_default())?;
    if let Some(s) = &signer {
        keys.add(s.source().clone(), s.verifying_key());
    }
    let consumers: Vec<Arc<Consumer>> = consumers.into_iter().map(Arc::new).collect();
    let mut tasks = Vec::new();
    let sink: Arc<dyn Sink> = match var("MANDATE_EVENT_BUS") {
        Some(bus) => {
            // A bus without a signer would let events age past the consumers' 24 h window unseen.
            if signer.is_none() {
                return Err(StartError::Missing("MANDATE_EVENT_SIGNING_KEY".into()));
            }
            if keys.is_empty() && !consumers.is_empty() {
                return Err(StartError::NoKeys);
            }
            let sqs = aws_sdk_sqs::Client::new(aws);
            for c in &consumers {
                let name = queue_var(c.name());
                let queue = var(&name).ok_or(StartError::Missing(name))?;
                tasks.push(tokio::spawn(c.clone().run_sqs(
                    store.clone(),
                    keys.clone(),
                    sqs.clone(),
                    queue,
                )));
            }
            Arc::new(BusSink::new(aws, bus))
        }
        None => Arc::new(InProcessSink::new(store.clone(), keys, consumers)),
    };
    match signer {
        Some(signer) => {
            tasks.push(tokio::spawn(publish_loop(store.clone(), signer, sink)));
            // Its own task, so a publisher stuck mid-send still reports how far behind it is.
            tasks.push(tokio::spawn(lag_loop(store.clone())));
        }
        None => tracing::warn!("MANDATE_EVENT_SIGNING_KEY not set: events stay in the outbox"),
    }
    Ok(tasks)
}

async fn publish_loop(store: Store, signer: Signer, sink: Arc<dyn Sink>) {
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        // Drain what is waiting before sleeping again.
        loop {
            match publish_pending(&store, &signer, sink.as_ref()).await {
                Ok(0) => break,
                Ok(sent) => tracing::debug!(sent, "events published"),
                Err(e) => {
                    tracing::error!(error = %e, "event publish failed");
                    break;
                }
            }
        }
    }
}

/// Once a minute, the outbox lag as a log line the outbox-lag alarm reads (alarms.tf).
async fn lag_loop(store: Store) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        match outbox_lag(&store).await {
            Ok((unsent, oldest)) => report_lag(unsent, oldest),
            Err(e) => tracing::error!(error = %e, "outbox lag check failed"),
        }
    }
}

/// Fixed message and numeric fields: a CloudWatch metric filter matches on exactly these.
fn report_lag(unsent: i64, oldest_unsent_seconds: i64) {
    tracing::info!(unsent, oldest_unsent_seconds, "outbox lag");
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    #[test]
    fn queue_var_names() {
        assert_eq!(
            super::queue_var("agent-resume"),
            "MANDATE_QUEUE_AGENT_RESUME"
        );
    }

    #[derive(Clone, Default)]
    struct Lines(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Lines {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(b);
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// The production JSON log line, parsed: what the CloudWatch metric filters see.
    fn logged(f: impl FnOnce()) -> serde_json::Value {
        let lines = Lines::default();
        let writer = lines.clone();
        let traces = opentelemetry_sdk::trace::SdkTracerProvider::builder().build();
        let subscriber = crate::telemetry::subscriber(&traces, None, None, move || writer.clone());
        tracing::subscriber::with_default(subscriber, f);
        let out = lines.0.lock().unwrap().clone();
        serde_json::from_slice(&out).unwrap()
    }

    #[test]
    fn outbox_lag_line_has_the_fields_the_alarm_reads() {
        let line = logged(|| super::report_lag(3, 420));
        // infra/envs/dev/alarms.tf: $.fields.message and $.fields.oldest_unsent_seconds.
        assert_eq!(line["fields"]["message"], "outbox lag");
        assert_eq!(line["fields"]["oldest_unsent_seconds"], 420);
        assert_eq!(line["fields"]["unsent"], 3);
    }
}
