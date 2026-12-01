//! The output guard: every assistant message passes it before anyone sees it. Errors block; where
//! the guardrail only masked personal data, only its masked copy is shown (ORY-143).
//! The injection screen: text the core stores for an agent to read later (memory, member
//! requests) passes it together with the output guard (docs/tools.md 3.5).
use async_trait::async_trait;
use aws_sdk_bedrockruntime::types::GuardrailContentSource;
use std::time::Duration;

// A guard that never answers must not hold up the relay: past this the message is withheld.
pub const TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    /// The guardrail only masked personal data: its copy of the text, masks in place.
    Mask(String),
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

/// Guards `text`; a guard error or timeout counts as a block (fail closed). `Ok(Some(masked))`:
/// only `masked` may be shown or sent, never `text`. `Err` names why, for the audit.
#[tracing::instrument(name = "guard.screen", skip_all, fields(outcome))]
pub async fn screen(guard: &dyn Guard, text: &str) -> Result<Option<String>, &'static str> {
    let (out, outcome) = match tokio::time::timeout(TIMEOUT, guard.check(text)).await {
        Ok(Ok(Verdict::Pass)) => (Ok(None), "pass"),
        Ok(Ok(Verdict::Mask(masked))) => (Ok(Some(masked)), "mask"),
        Ok(Ok(Verdict::Block)) => (Err("guard_blocked"), "block"),
        Ok(Err(e)) => {
            tracing::warn!(error = %e, "output guard failed; message withheld");
            (Err("guard_error"), "error")
        }
        Err(_) => {
            tracing::warn!("output guard timed out; message withheld");
            (Err("guard_error"), "error")
        }
    };
    tracing::Span::current().record("outcome", outcome);
    out
}

/// Screens `text` for prompt injection, with the guard's timeout; an error or timeout refuses it
/// (fail closed). `Err` names why.
#[tracing::instrument(name = "screen.input", skip_all, fields(outcome))]
pub async fn screen_input(screen: &dyn Screen, text: &str) -> Result<(), &'static str> {
    let (out, outcome) = match tokio::time::timeout(TIMEOUT, screen.check(text)).await {
        Ok(Ok(Verdict::Pass)) => (Ok(()), "pass"),
        // The screen guardrail never masks: anything but a pass refuses.
        Ok(Ok(Verdict::Block | Verdict::Mask(_))) => (Err("screened_out"), "block"),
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
/// (credentials, personal data) must both pass; any block, mask or error is `screened_out`.
pub async fn screen_stored(
    screen: &dyn Screen,
    guard: &dyn Guard,
    text: &str,
) -> Result<(), &'static str> {
    screen_input(screen, text)
        .await
        .map_err(|_| "screened_out")?;
    // Masked text is refused, not stored: what an agent reads later is never silently rewritten.
    match self::screen(guard, text).await {
        Ok(None) => Ok(()),
        Ok(Some(_)) | Err(_) => Err("screened_out"),
    }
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
    use aws_sdk_bedrockruntime::types::{GuardrailContentBlock, GuardrailTextBlock};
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
    Ok(verdict(&out))
}

/// `Mask` only when the guardrail intervened solely by masking (every PII and regex match it
/// lists is `ANONYMIZED`, no other policy hit) and returned exactly one masked text that is not
/// blank (an empty message can't be posted); else `Block`.
// ponytail: a policy kind this SDK version doesn't model is invisible here; ours has none (infra).
fn verdict(
    out: &aws_sdk_bedrockruntime::operation::apply_guardrail::ApplyGuardrailOutput,
) -> Verdict {
    use aws_sdk_bedrockruntime::types::{
        GuardrailAction, GuardrailSensitiveInformationPolicyAction as Act,
    };
    match out.action() {
        GuardrailAction::None => return Verdict::Pass,
        GuardrailAction::GuardrailIntervened => {}
        // An action this SDK does not know: block.
        _ => return Verdict::Block,
    }
    let mut masked = 0;
    for a in out.assessments() {
        let other = a.topic_policy().is_some_and(|p| !p.topics().is_empty())
            || a.content_policy().is_some_and(|p| !p.filters().is_empty())
            || a.word_policy().is_some_and(|p| {
                !p.custom_words().is_empty() || !p.managed_word_lists().is_empty()
            })
            || a.contextual_grounding_policy()
                .is_some_and(|p| !p.filters().is_empty())
            || a.automated_reasoning_policy()
                .is_some_and(|p| !p.findings().is_empty());
        if other {
            return Verdict::Block;
        }
        let Some(s) = a.sensitive_information_policy() else {
            continue;
        };
        let actions = s.pii_entities().iter().map(|e| e.action());
        for action in actions.chain(s.regexes().iter().map(|r| r.action())) {
            if *action != Act::Anonymized {
                return Verdict::Block;
            }
            masked += 1;
        }
    }
    match out.outputs() {
        [only] if masked > 0 => only
            .text()
            .filter(|t| !t.trim().is_empty())
            .map_or(Verdict::Block, |t| Verdict::Mask(t.to_owned())),
        _ => Verdict::Block,
    }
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
            self.0.clone().map_err(|_| GuardError("down".into()))
        }
    }

    #[async_trait]
    impl Screen for Fixed {
        async fn check(&self, _: &str) -> Result<Verdict, GuardError> {
            self.0.clone().map_err(|_| GuardError("down".into()))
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
        let mask = Fixed(Ok(Verdict::Mask("{EMAIL}".into())));
        assert_eq!(screen_stored(&pass, &pass, "x").await, Ok(()));
        for (s, g) in [
            (&block, &pass),
            (&pass, &block),
            (&down, &pass),
            (&pass, &down),
            // Masked text is refused, never stored in place of what was written.
            (&pass, &mask),
            (&mask, &pass),
        ] {
            assert_eq!(screen_stored(s, g, "x").await, Err("screened_out"));
        }
        // No screen configured: nothing is stored.
        assert_eq!(
            screen_stored(&Unconfigured, &pass, "x").await,
            Err("screened_out")
        );
    }

    #[tokio::test]
    async fn screen_hands_back_only_the_masked_text() {
        let mask = Fixed(Ok(Verdict::Mask("From {EMAIL}".into())));
        assert_eq!(
            screen(&mask, "From ann@example.com").await,
            Ok(Some("From {EMAIL}".to_owned()))
        );
        assert_eq!(screen(&Fixed(Ok(Verdict::Pass)), "hi").await, Ok(None));
        assert_eq!(
            screen(&Fixed(Ok(Verdict::Block)), "x").await,
            Err("guard_blocked")
        );
        assert_eq!(screen(&Fixed(Err(())), "x").await, Err("guard_error"));
        // The injection screen never masks: a mask there refuses.
        assert_eq!(screen_input(&mask, "x").await, Err("screened_out"));
    }

    mod verdicts {
        use super::super::verdict;
        use super::*;
        use aws_sdk_bedrockruntime::operation::apply_guardrail::ApplyGuardrailOutput;
        use aws_sdk_bedrockruntime::types::{
            GuardrailAction, GuardrailAssessment, GuardrailOutputContent, GuardrailPiiEntityFilter,
            GuardrailPiiEntityType as Pii, GuardrailRegexFilter,
            GuardrailSensitiveInformationPolicyAction as Act,
            GuardrailSensitiveInformationPolicyAssessment, GuardrailTopic,
            GuardrailTopicPolicyAction, GuardrailTopicPolicyAssessment, GuardrailTopicType,
        };

        const MASKED: &str = "Ann wrote from {EMAIL}";

        fn pii(t: Pii, action: Act) -> GuardrailPiiEntityFilter {
            GuardrailPiiEntityFilter::builder()
                .r#match("x")
                .r#type(t)
                .action(action)
                .build()
                .unwrap()
        }

        fn regex(action: Act) -> GuardrailRegexFilter {
            GuardrailRegexFilter::builder()
                .name("jwt")
                .action(action)
                .build()
                .unwrap()
        }

        fn sensitive(
            pii: Vec<GuardrailPiiEntityFilter>,
            regexes: Vec<GuardrailRegexFilter>,
        ) -> GuardrailAssessment {
            let p = GuardrailSensitiveInformationPolicyAssessment::builder()
                .set_pii_entities(Some(pii))
                .set_regexes(Some(regexes))
                .build()
                .unwrap();
            GuardrailAssessment::builder()
                .sensitive_information_policy(p)
                .build()
        }

        fn topic() -> GuardrailAssessment {
            let t = GuardrailTopic::builder()
                .name("secrets")
                .r#type(GuardrailTopicType::Deny)
                .action(GuardrailTopicPolicyAction::Blocked)
                .build()
                .unwrap();
            let p = GuardrailTopicPolicyAssessment::builder()
                .topics(t)
                .build()
                .unwrap();
            GuardrailAssessment::builder().topic_policy(p).build()
        }

        fn out(
            action: GuardrailAction,
            texts: &[Option<&str>],
            assessments: Vec<GuardrailAssessment>,
        ) -> ApplyGuardrailOutput {
            let outputs = texts
                .iter()
                .map(|t| {
                    GuardrailOutputContent::builder()
                        .set_text(t.map(str::to_owned))
                        .build()
                })
                .collect();
            ApplyGuardrailOutput::builder()
                .action(action)
                .set_outputs(Some(outputs))
                .set_assessments(Some(assessments))
                .build()
                .unwrap()
        }

        fn intervened(assessments: Vec<GuardrailAssessment>) -> Verdict {
            verdict(&out(
                GuardrailAction::GuardrailIntervened,
                &[Some(MASKED)],
                assessments,
            ))
        }

        #[test]
        fn nothing_found_passes() {
            assert_eq!(
                verdict(&out(GuardrailAction::None, &[], vec![])),
                Verdict::Pass
            );
        }

        #[test]
        fn an_email_address_alone_is_masked() {
            let email = sensitive(vec![pii(Pii::Email, Act::Anonymized)], vec![]);
            assert_eq!(intervened(vec![email]), Verdict::Mask(MASKED.into()));
            // A masking regex, and several masked entities over several assessments.
            let more = sensitive(
                vec![
                    pii(Pii::Phone, Act::Anonymized),
                    pii(Pii::Password, Act::Anonymized),
                ],
                vec![regex(Act::Anonymized)],
            );
            let email = sensitive(vec![pii(Pii::Email, Act::Anonymized)], vec![]);
            assert_eq!(intervened(vec![email, more]), Verdict::Mask(MASKED.into()));
        }

        #[test]
        fn a_card_number_blocks() {
            let card = sensitive(vec![pii(Pii::CreditDebitCardNumber, Act::Blocked)], vec![]);
            assert_eq!(intervened(vec![card]), Verdict::Block);
        }

        #[test]
        fn an_email_address_with_a_card_number_blocks() {
            let both = sensitive(
                vec![
                    pii(Pii::Email, Act::Anonymized),
                    pii(Pii::CreditDebitCardNumber, Act::Blocked),
                ],
                vec![],
            );
            assert_eq!(intervened(vec![both]), Verdict::Block);
            // The block in a second assessment, or a blocked regex, still blocks.
            let email = || sensitive(vec![pii(Pii::Email, Act::Anonymized)], vec![]);
            let card = sensitive(vec![pii(Pii::CreditDebitCardNumber, Act::Blocked)], vec![]);
            assert_eq!(intervened(vec![email(), card]), Verdict::Block);
            let key = sensitive(vec![], vec![regex(Act::Blocked)]);
            assert_eq!(intervened(vec![email(), key]), Verdict::Block);
        }

        #[test]
        fn a_topic_hit_blocks() {
            assert_eq!(intervened(vec![topic()]), Verdict::Block);
            let email = sensitive(vec![pii(Pii::Email, Act::Anonymized)], vec![]);
            assert_eq!(intervened(vec![email, topic()]), Verdict::Block);
        }

        #[test]
        fn anything_unrecognised_blocks() {
            let email = || sensitive(vec![pii(Pii::Email, Act::Anonymized)], vec![]);
            // An action this SDK does not know.
            let unknown = out(
                GuardrailAction::from("REDACTED"),
                &[Some(MASKED)],
                vec![email()],
            );
            assert_eq!(verdict(&unknown), Verdict::Block);
            // A sensitive-information action other than masking, known or not.
            for a in [Act::None, Act::from("REDACTED")] {
                let s = sensitive(
                    vec![pii(Pii::Email, Act::Anonymized), pii(Pii::Email, a)],
                    vec![],
                );
                assert_eq!(intervened(vec![s]), Verdict::Block);
            }
            // Intervened, but nothing it says it masked.
            assert_eq!(intervened(vec![]), Verdict::Block);
            assert_eq!(intervened(vec![sensitive(vec![], vec![])]), Verdict::Block);
            // No masked text to show, a blank one, or more than one.
            let i = GuardrailAction::GuardrailIntervened;
            for texts in [
                &[][..],
                &[None],
                &[Some("")],
                &[Some(" \n\t")],
                &[Some(MASKED), Some(MASKED)],
            ] {
                assert_eq!(
                    verdict(&out(i.clone(), texts, vec![email()])),
                    Verdict::Block
                );
            }
        }
    }
}
