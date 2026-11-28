//! The output guard: every assistant message passes it before anyone sees it. Errors block.
//! The injection screen: text the core stores for an agent to read later (memory, member
//! requests) passes it together with the output guard (docs/tools.md 3.5).
use async_trait::async_trait;
use aws_sdk_bedrockruntime::types::GuardrailContentSource;
use std::time::Duration;

// A guard that never answers must not hold up the relay: past this the message is withheld.
pub const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Block,
}

#[derive(Debug, thiserror::Error)]
#[error("output guard failed: {0}")]
pub struct GuardError(pub String);

#[async_trait]
pub trait Guard: Send + Sync {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError>;
}

/// The injection screen: does this text try to instruct the agent that later reads it?
#[async_trait]
pub trait Screen: Send + Sync {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError>;
}

/// What the browser sees instead of a blocked (or unguardable) message.
pub const NOTICE: &str = "This message was withheld by the output guard.";

/// Guards `text`; a guard error or timeout counts as a block (fail closed). `Err` names why, for the audit.
#[tracing::instrument(name = "guard.screen", skip_all)]
pub async fn screen(guard: &dyn Guard, text: &str) -> Result<(), &'static str> {
    match tokio::time::timeout(TIMEOUT, guard.check(text)).await {
        Ok(Ok(Verdict::Pass)) => Ok(()),
        Ok(Ok(Verdict::Block)) => Err("guard_blocked"),
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "output guard failed; message withheld");
            Err("guard_error")
        }
        Err(_) => {
            tracing::warn!("output guard timed out; message withheld");
            Err("guard_error")
        }
    }
}

/// Screens `text` for prompt injection, with the guard's timeout; an error or timeout refuses it
/// (fail closed). `Err` names why.
#[tracing::instrument(name = "screen.input", skip_all, fields(outcome))]
pub async fn screen_input(screen: &dyn Screen, text: &str) -> Result<(), &'static str> {
    let (out, outcome) = match tokio::time::timeout(TIMEOUT, screen.check(text)).await {
        Ok(Ok(Verdict::Pass)) => (Ok(()), "pass"),
        Ok(Ok(Verdict::Block)) => (Err("screened_out"), "block"),
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "injection screen failed; text refused");
            (Err("screen_error"), "error")
        }
        Err(_) => {
            tracing::warn!("injection screen timed out; text refused");
            (Err("screen_error"), "error")
        }
    };
    tracing::Span::current().record("outcome", outcome);
    out
}

/// Text the core stores for an agent to read later: the injection screen and the output guard
/// (credentials, personal data) must both pass; any block or error is `screened_out`.
pub async fn screen_stored(
    screen: &dyn Screen,
    guard: &dyn Guard,
    text: &str,
) -> Result<(), &'static str> {
    screen_input(screen, text)
        .await
        .map_err(|_| "screened_out")?;
    self::screen(guard, text).await.map_err(|_| "screened_out")
}

/// Bedrock Guardrails `ApplyGuardrail` on model output: personal data, credentials, denied topics.
pub struct BedrockGuard {
    client: aws_sdk_bedrockruntime::Client,
    id: String,
    version: String,
}

impl BedrockGuard {
    pub fn new(aws: &aws_config::SdkConfig, id: String, version: String) -> Self {
        Self {
            client: aws_sdk_bedrockruntime::Client::new(aws),
            id,
            version,
        }
    }
}

#[async_trait]
impl Guard for BedrockGuard {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        let source = GuardrailContentSource::Output;
        apply(&self.client, &self.id, &self.version, source, text).await
    }
}

/// `ApplyGuardrail` with source `INPUT` on the screen guardrail (only the `PROMPT_ATTACK` filter).
pub struct BedrockScreen {
    client: aws_sdk_bedrockruntime::Client,
    id: String,
    version: String,
}

impl BedrockScreen {
    pub fn new(aws: &aws_config::SdkConfig, id: String, version: String) -> Self {
        Self {
            client: aws_sdk_bedrockruntime::Client::new(aws),
            id,
            version,
        }
    }
}

#[async_trait]
impl Screen for BedrockScreen {
    async fn check(&self, text: &str) -> Result<Verdict, GuardError> {
        let source = GuardrailContentSource::Input;
        apply(&self.client, &self.id, &self.version, source, text).await
    }
}

async fn apply(
    client: &aws_sdk_bedrockruntime::Client,
    id: &str,
    version: &str,
    source: GuardrailContentSource,
    text: &str,
) -> Result<Verdict, GuardError> {
    use aws_sdk_bedrockruntime::types::{
        GuardrailAction, GuardrailContentBlock, GuardrailTextBlock,
    };
    let block = GuardrailTextBlock::builder()
        .text(text)
        .build()
        .map_err(|e| GuardError(e.to_string()))?;
    let out = client
        .apply_guardrail()
        .guardrail_identifier(id)
        .guardrail_version(version)
        .source(source)
        .content(GuardrailContentBlock::Text(block))
        .send()
        .await
        // Kind only: the SDK's error text can echo the request.
        .map_err(|e| GuardError(format!("{:?}", e.raw_response().map(|r| r.status()))))?;
    Ok(match out.action() {
        GuardrailAction::None => Verdict::Pass,
        // Intervened, or an action this SDK does not know: block.
        _ => Verdict::Block,
    })
}

/// Used when no guardrail is configured: nothing passes.
pub struct Unconfigured;

#[async_trait]
impl Guard for Unconfigured {
    async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
        Err(GuardError("no guardrail configured".into()))
    }
}

#[async_trait]
impl Screen for Unconfigured {
    async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
        Err(GuardError("no screen guardrail configured".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Hangs;

    #[async_trait]
    impl Guard for Hangs {
        async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
            std::future::pending().await
        }
    }

    #[async_trait]
    impl Screen for Hangs {
        async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
            std::future::pending().await
        }
    }

    /// Answers the same every time; `Err` is a guardrail outage.
    struct Fixed(Result<Verdict, ()>);

    #[async_trait]
    impl Guard for Fixed {
        async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
            self.0.map_err(|_| GuardError("down".into()))
        }
    }

    #[async_trait]
    impl Screen for Fixed {
        async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
            self.0.map_err(|_| GuardError("down".into()))
        }
    }

    #[tokio::test(start_paused = true)]
    async fn hanging_guard_withholds_after_the_timeout() {
        let started = tokio::time::Instant::now();
        assert_eq!(screen(&Hangs, "hello").await, Err("guard_error"));
        assert_eq!(started.elapsed(), TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn hanging_screen_refuses_after_the_timeout() {
        let started = tokio::time::Instant::now();
        assert_eq!(screen_input(&Hangs, "hello").await, Err("screen_error"));
        assert_eq!(started.elapsed(), TIMEOUT);
    }

    #[tokio::test]
    async fn stored_text_needs_both_the_screen_and_the_guard() {
        let pass = Fixed(Ok(Verdict::Pass));
        let block = Fixed(Ok(Verdict::Block));
        let down = Fixed(Err(()));
        assert_eq!(screen_stored(&pass, &pass, "x").await, Ok(()));
        for (s, g) in [
            (&block, &pass),
            (&pass, &block),
            (&down, &pass),
            (&pass, &down),
        ] {
            assert_eq!(screen_stored(s, g, "x").await, Err("screened_out"));
        }
        // No screen configured: nothing is stored.
        assert_eq!(
            screen_stored(&Unconfigured, &pass, "x").await,
            Err("screened_out")
        );
    }
}
