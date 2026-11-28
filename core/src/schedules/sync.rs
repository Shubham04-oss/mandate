//! `schedule-sync`: makes EventBridge Scheduler match the schedule row (docs/tools.md, section
//! 4.2). Events carry ids only, so each one reads the row as it is now: a repeat or a late event
//! converges on the same AWS schedule.
use super::{Schedule, When, load};
use crate::events::{Envelope, Event, Handler, HandlerError, Source};
use crate::ids::TenantId;
use crate::store::Tx;
use async_trait::async_trait;
use aws_sdk_scheduler::types::{
    ActionAfterCompletion, DeadLetterConfig, FlexibleTimeWindow, FlexibleTimeWindowMode,
    RetryPolicy, ScheduleState, SqsParameters, Target,
};
use serde_json::json;
use std::sync::Arc;
use tracing::Instrument;
use uuid::Uuid;

/// What EventBridge Scheduler is told about one Mandate schedule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleSpec {
    pub id: Uuid,
    pub tenant: TenantId,
    pub generation: i32,
    /// `cron(...)` or `at(...)`.
    pub expression: String,
    pub timezone: String,
    pub enabled: bool,
    /// An `at` schedule: AWS deletes it after its one run.
    pub one_time: bool,
}

impl ScheduleSpec {
    pub fn of(tenant: &TenantId, s: &Schedule) -> Option<ScheduleSpec> {
        let (expression, timezone) = s.when.eventbridge().ok()?;
        Some(ScheduleSpec {
            id: s.id,
            tenant: tenant.clone(),
            generation: s.generation,
            expression,
            timezone,
            enabled: s.state == "active",
            one_time: matches!(s.when, When::At(_)),
        })
    }

    /// The fire queue message: a hint the fire reader checks against the row (tools.md 4.2).
    pub fn input(&self) -> String {
        json!({
            "v": 1,
            "tenant": self.tenant.as_str(),
            "schedule": self.id,
            "generation": self.generation,
            "scheduled_for": "<aws.scheduler.scheduled-time>",
        })
        .to_string()
    }
}

/// Kinds only: an AWS error message may quote what it was sent.
#[derive(Debug, thiserror::Error)]
pub enum SchedulerError {
    #[error("the scheduler refused the request: {0}")]
    Refused(String),
    #[error("the scheduler could not be reached: {0}")]
    Transport(String),
}

/// EventBridge Scheduler behind a trait, for tests. Both calls are idempotent: an upsert that
/// finds the schedule updates it, and a delete that finds nothing is done.
#[async_trait]
pub trait Scheduler: Send + Sync {
    async fn upsert(&self, s: &ScheduleSpec, token: &str) -> Result<(), SchedulerError>;
    async fn delete(&self, id: Uuid, token: &str) -> Result<(), SchedulerError>;
}

/// The schedule group, fire queue, role and delivery dead-letter queue T5 made.
pub struct EventBridgeScheduler {
    client: aws_sdk_scheduler::Client,
    group: String,
    target_arn: String,
    role_arn: String,
    dlq_arn: String,
}

impl EventBridgeScheduler {
    pub fn new(
        aws: &aws_config::SdkConfig,
        group: String,
        target_arn: String,
        role_arn: String,
        dlq_arn: String,
    ) -> Self {
        Self {
            client: aws_sdk_scheduler::Client::new(aws),
            group,
            target_arn,
            role_arn,
            dlq_arn,
        }
    }

    fn target(&self, s: &ScheduleSpec) -> Result<Target, SchedulerError> {
        Target::builder()
            .arn(&self.target_arn)
            .role_arn(&self.role_arn)
            .input(s.input())
            .sqs_parameters(
                SqsParameters::builder()
                    .message_group_id(s.tenant.as_str())
                    .build(),
            )
            .retry_policy(
                RetryPolicy::builder()
                    .maximum_event_age_in_seconds(86_400)
                    .maximum_retry_attempts(10)
                    .build(),
            )
            .dead_letter_config(DeadLetterConfig::builder().arn(&self.dlq_arn).build())
            .build()
            .map_err(|e| SchedulerError::Refused(e.to_string()))
    }
}

fn kind<E: aws_sdk_scheduler::error::ProvideErrorMetadata>(
    e: &aws_sdk_scheduler::error::SdkError<E>,
) -> SchedulerError {
    use aws_sdk_scheduler::error::SdkError;
    match e {
        SdkError::ServiceError(s) => {
            SchedulerError::Refused(s.err().code().unwrap_or("unknown").to_owned())
        }
        _ => SchedulerError::Transport("request failed".into()),
    }
}

#[async_trait]
impl Scheduler for EventBridgeScheduler {
    async fn upsert(&self, s: &ScheduleSpec, token: &str) -> Result<(), SchedulerError> {
        let state = if s.enabled {
            ScheduleState::Enabled
        } else {
            ScheduleState::Disabled
        };
        let after = if s.one_time {
            ActionAfterCompletion::Delete
        } else {
            ActionAfterCompletion::None
        };
        let window = FlexibleTimeWindow::builder()
            .mode(FlexibleTimeWindowMode::Off)
            .build()
            .map_err(|e| SchedulerError::Refused(e.to_string()))?;
        let name = s.id.to_string();
        let created = self
            .client
            .create_schedule()
            .name(&name)
            .group_name(&self.group)
            .schedule_expression(&s.expression)
            .schedule_expression_timezone(&s.timezone)
            .state(state.clone())
            .flexible_time_window(window.clone())
            .action_after_completion(after.clone())
            .target(self.target(s)?)
            .client_token(token)
            .send()
            .await;
        match created {
            Ok(_) => return Ok(()),
            Err(e)
                if e.as_service_error()
                    .is_some_and(|e| e.is_conflict_exception()) => {}
            Err(e) => return Err(kind(&e)),
        }
        self.client
            .update_schedule()
            .name(&name)
            .group_name(&self.group)
            .schedule_expression(&s.expression)
            .schedule_expression_timezone(&s.timezone)
            .state(state)
            .flexible_time_window(window)
            .action_after_completion(after)
            .target(self.target(s)?)
            .client_token(token)
            .send()
            .await
            .map(drop)
            .map_err(|e| kind(&e))
    }

    async fn delete(&self, id: Uuid, token: &str) -> Result<(), SchedulerError> {
        let res = self
            .client
            .delete_schedule()
            .name(id.to_string())
            .group_name(&self.group)
            .client_token(token)
            .send()
            .await;
        match res {
            Ok(_) => Ok(()),
            Err(e)
                if e.as_service_error()
                    .is_some_and(|e| e.is_resource_not_found_exception()) =>
            {
                Ok(())
            }
            Err(e) => Err(kind(&e)),
        }
    }
}

/// The `schedule-sync` consumer (docs/tools.md, section 9).
pub struct ScheduleSync(pub Arc<dyn Scheduler>);

#[async_trait]
impl Handler for ScheduleSync {
    async fn handle(&self, tx: &mut Tx, env: &Envelope) -> Result<(), HandlerError> {
        if env.source != Source::core() {
            return Ok(());
        }
        let schedule = match Event::from_envelope(env) {
            Ok(Event::ScheduleCreated { schedule, .. })
            | Ok(Event::ScheduleUpdated { schedule, .. })
            | Ok(Event::ScheduleRemoved { schedule, .. }) => schedule,
            _ => return Ok(()),
        };
        let token = env.id.to_string();
        let row = load(tx, schedule, false).await?;
        // A removed or missing row deletes; anything else makes AWS match the row.
        let spec = row
            .filter(|s| s.state != "removed")
            .and_then(|s| ScheduleSpec::of(&env.tenant, &s));
        let op = if spec.is_some() { "upsert" } else { "delete" };
        let span = tracing::info_span!("schedule.sync", op, outcome = tracing::field::Empty);
        let res = async {
            match &spec {
                Some(spec) => self.0.upsert(spec, &token).await,
                None => self.0.delete(schedule, &token).await,
            }
        }
        .instrument(span.clone())
        .await;
        span.record("outcome", if res.is_ok() { "ok" } else { "error" });
        // Left for redelivery; the queue's DLQ after its receive limit.
        res.map_err(|e| HandlerError::Retry(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fire_message_carries_ids_and_aws_fills_the_time() {
        let spec = ScheduleSpec {
            id: Uuid::from_u128(5),
            tenant: TenantId::parse("acme").unwrap(),
            generation: 3,
            expression: "cron(0 9 * * ? *)".into(),
            timezone: "Asia/Kolkata".into(),
            enabled: true,
            one_time: false,
        };
        let v: serde_json::Value = serde_json::from_str(&spec.input()).unwrap();
        assert_eq!(
            v,
            json!({
                "v": 1,
                "tenant": "acme",
                "schedule": "00000000-0000-0000-0000-000000000005",
                "generation": 3,
                "scheduled_for": "<aws.scheduler.scheduled-time>",
            })
        );
    }
}
