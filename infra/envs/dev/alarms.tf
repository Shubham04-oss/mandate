# Alarms to one SNS topic. No subscription unless alarm_email is set (it must be confirmed by email).
# The topic uses no KMS key: CloudWatch cannot publish to one under the AWS-managed SNS key, and
# alarm notices carry only resource names and metric values.
resource "aws_sns_topic" "alarms" {
  name = "${local.name}-alarms"
}

resource "aws_sns_topic_subscription" "alarm_email" {
  count     = var.alarm_email == null ? 0 : 1
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# Anything in a dead-letter queue is an event a consumer gave up on.
resource "aws_cloudwatch_metric_alarm" "dlq" {
  for_each            = aws_sqs_queue.dead_letter
  alarm_name          = "${local.name}-${each.key}-dlq-not-empty"
  alarm_description   = "Messages in ${each.value.name}: a consumer is failing events"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  # SQS stops reporting for an idle queue; an idle DLQ is the healthy state.
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

# The same for SES bounces and complaints the core gave up on (email.tf).
resource "aws_cloudwatch_metric_alarm" "email_feedback_dlq" {
  count               = var.email_enabled ? 1 : 0
  alarm_name          = "${local.name}-email-feedback-dlq-not-empty"
  alarm_description   = "Messages in ${aws_sqs_queue.email_feedback_dead_letter[0].name}: the core is failing bounce or complaint notices"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.email_feedback_dead_letter[0].name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  # SQS stops reporting for an idle queue; an idle DLQ is the healthy state.
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

# The same for schedule firings the core could not read, and ones the Scheduler could not deliver (schedules.tf).
resource "aws_cloudwatch_metric_alarm" "schedule_dlq" {
  for_each = var.schedules_enabled ? {
    "schedule-fire"    = aws_sqs_queue.schedule_fire_dead_letter[0].name
    "schedule-deliver" = aws_sqs_queue.schedule_deliver_dead_letter[0].name
  } : {}
  alarm_name          = "${local.name}-${each.key}-dlq-not-empty"
  alarm_description   = "Messages in ${each.value}: scheduled runs are not starting"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = each.value }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  # SQS stops reporting for an idle queue; an idle DLQ is the healthy state.
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

# A consumer that stopped reading: its oldest message is older than its retries would leave it
# (receive limit x its visibility, 60 s by default, plus 5 minutes), and never under 15 minutes. The posthog queue
# retries for 50 minutes, email and the channel queues for 20, by design (events.tf). Only posthog may go unread on
# purpose (its consumer runs once telemetry is on). The SES feedback and schedule fire queues are read too.
resource "aws_cloudwatch_metric_alarm" "consumer_stuck" {
  for_each = merge(
    { for k, q in aws_sqs_queue.consumer : k => q.name if k != "posthog" || var.telemetry_enabled },
    var.email_enabled ? { "email-feedback" = aws_sqs_queue.email_feedback[0].name } : {},
    var.schedules_enabled ? { "schedule-fire" = aws_sqs_queue.schedule_fire[0].name } : {},
  )
  alarm_name          = "${local.name}-${each.key}-consumer-stuck"
  alarm_description   = "The oldest message in ${each.value} has outlived its retries: its consumer is stuck or down"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = each.value }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = max(900, lookup(local.receive_limits, each.key, 5) * lookup(local.visibility, each.key, 60) + 300)
  # An idle queue reports nothing, and an idle queue is healthy.
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

# No running task. Container Insights (RunningTaskCount) is off on the cluster, so this counts the
# free AWS/ECS CPUUtilization datapoints: each running task reports one a minute.
resource "aws_cloudwatch_metric_alarm" "service_down" {
  for_each            = { core = aws_ecs_service.core.name, eve = aws_ecs_service.eve.name }
  alarm_name          = "${local.name}-${each.key}-no-running-task"
  alarm_description   = "ECS service ${each.value} has no running task"
  namespace           = "AWS/ECS"
  metric_name         = "CPUUtilization"
  dimensions          = { ClusterName = aws_ecs_cluster.main.name, ServiceName = each.value }
  statistic           = "SampleCount"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 5
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  # No datapoints is exactly what a stopped service looks like.
  treat_missing_data = "breaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

# Below 15% of the allocated storage. Storage autoscaling grows the volume at 10% free, so this fires
# first and clears once it grows.
resource "aws_cloudwatch_metric_alarm" "db_free_storage" {
  alarm_name          = "${local.name}-db-free-storage-low"
  alarm_description   = "${aws_db_instance.main.identifier} has under 15% of its allocated storage free"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 2
  comparison_operator = "LessThanThreshold"
  threshold           = aws_db_instance.main.allocated_storage * 0.15 * 1024 * 1024 * 1024
  # RDS always reports; a gap is a metrics hiccup, not a full disk.
  treat_missing_data = "missing"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

# eve's workflow runs that should be moving but have not for 30 minutes (ORY-275): eve prints the
# count every 5 minutes as an EMF line (agents/agent/lib/stuck-runs.ts), and CloudWatch Logs turns
# it into this metric. docs/eve-workflows.md says how to find, retry or cancel one.
resource "aws_cloudwatch_metric_alarm" "eve_stuck_workflow_runs" {
  alarm_name          = "${local.name}-eve-stuck-workflow-runs"
  alarm_description   = "eve has workflow runs unfinished and not moving for 30+ minutes: see docs/eve-workflows.md"
  namespace           = "Mandate"
  metric_name         = "StuckWorkflowRuns"
  dimensions          = { Service = "eve" }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  # No line means eve is down (service_down covers that) or the check failed (a warning in its logs).
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

# Events a consumer refused (core/src/events/consume.rs logs "event quarantined" with a reason
# code). Anything not ours (unsigned, unknown key, bad signature, wrong source) or undecodable is
# a forgery or a broken signing key: one is enough. A few stale ones follow a long outage or a late
# redrive; many mean the publisher fell behind or a clock is wrong.
resource "aws_cloudwatch_log_metric_filter" "events_untrusted" {
  name           = "${local.name}-events-untrusted"
  log_group_name = aws_cloudwatch_log_group.this["core"].name
  pattern        = "{ ($.fields.message = \"event quarantined\") && ($.fields.reason != \"stale\") }"
  metric_transformation {
    name      = "EventsQuarantinedUntrusted"
    namespace = "Mandate"
    value     = "1"
  }
}

resource "aws_cloudwatch_log_metric_filter" "events_stale" {
  name           = "${local.name}-events-stale"
  log_group_name = aws_cloudwatch_log_group.this["core"].name
  pattern        = "{ ($.fields.message = \"event quarantined\") && ($.fields.reason = \"stale\") }"
  metric_transformation {
    name      = "EventsQuarantinedStale"
    namespace = "Mandate"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "events_untrusted" {
  alarm_name          = "${local.name}-events-untrusted"
  alarm_description   = "A consumer refused a forged, unsigned, wrong-source or undecodable event: check the event keys (reason in the core log)"
  namespace           = "Mandate"
  metric_name         = aws_cloudwatch_log_metric_filter.events_untrusted.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  # A filter reports only when a line matches; no line is no refusal.
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudwatch_metric_alarm" "events_stale" {
  alarm_name          = "${local.name}-events-stale"
  alarm_description   = "Over 5 stale refusals in an hour (one per consumer, so about 2 events): the publisher is behind, a DLQ was redriven late, or a clock is off"
  namespace           = "Mandate"
  metric_name         = aws_cloudwatch_log_metric_filter.events_stale.metric_transformation[0].name
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 5
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

# Outbox lag: the core logs "outbox lag" with oldest_unsent_seconds once a minute (events/run.rs).
# Consumers refuse an event 24 h after it was written, so a stalled publisher must be caught early.
resource "aws_cloudwatch_log_metric_filter" "outbox_lag" {
  name           = "${local.name}-outbox-lag"
  log_group_name = aws_cloudwatch_log_group.this["core"].name
  pattern        = "{ $.fields.message = \"outbox lag\" }"
  metric_transformation {
    name      = "OutboxOldestUnsentSeconds"
    namespace = "Mandate"
    value     = "$.fields.oldest_unsent_seconds"
  }
}

resource "aws_cloudwatch_metric_alarm" "outbox_lag" {
  alarm_name          = "${local.name}-outbox-lag"
  alarm_description   = "An event has waited over 5 minutes in the outbox for 5 of the last 6 minutes: the publisher is stalled (consumers refuse events older than 24 h)"
  namespace           = "Mandate"
  metric_name         = aws_cloudwatch_log_metric_filter.outbox_lag.metric_transformation[0].name
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 6
  datapoints_to_alarm = 5
  comparison_operator = "GreaterThanThreshold"
  threshold           = 300
  # No line means the core is not running, which service_down already alarms on.
  treat_missing_data = "notBreaching"
  alarm_actions      = [aws_sns_topic.alarms.arn]
  ok_actions         = [aws_sns_topic.alarms.arn]
}
