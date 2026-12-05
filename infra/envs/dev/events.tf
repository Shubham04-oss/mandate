# The EventBridge enhanced custom bus (spec 6a). Adding a consumer is one entry here: a FIFO
# subscriber, its SQS FIFO queue and a dead-letter queue.
locals {
  # Memory that learns needs memory itself (variables.tf).
  memory_learning = var.memory_enabled && var.memory_learning_enabled
  # Member requests' answers and a browser handoff's end wake the asking session (docs/tools.md 9).
  member_request_ends = ["member_request.answered.v1", "member_request.declined.v1", "member_request.expired.v1"]
  consumers = merge({
    # Expiry answers eve deny (docs/channels.md 10.1), so a waiting agent never hangs.
    # It also starts the chat a Home inbox item was handed to (ORY-243).
    "agent-resume" = concat(["approval.decided.v1", "approval.expired.v1"], local.member_request_ends, ["tool_task.completed.v1", "inbox_item.handed.v1"])
    # Ids-only product events to PostHog's /batch. Always here, so the core starts whenever the key appears.
    "posthog" = [
      "approval.requested.v1", "approval.decided.v1", "conversation.started.v1", "conversation.finished.v1",
      "grant.created.v1", "grant.revoked.v1", "member.created.v1", "member.updated.v1", "member.removed.v1",
      "member.role_changed.v1",
      "organization.created.v1", "member.signed_up.v1", "member.signed_in.v1", "organization.chosen.v1",
      "setting.changed.v1", "email.sent.v1", "email.bounced.v1", "email.complained.v1",
      "invite.sent.v1", "invite.resent.v1", "invite.revoked.v1",
      "team.created.v1", "team.updated.v1", "team.deleted.v1", "team.member_added.v1",
      "team.member_removed.v1",
      "channel.installed.v1", "channel.updated.v1", "channel.removed.v1", "channel_identity.linked.v1",
      "channel_identity.unlinked.v1", "conversation.session_replaced.v1", "conversation.joined.v1",
      "conversation.turn_completed.v1",
      "approval.expired.v1", "notification.sent.v1", "message.withheld.v1",
      "memory.written.v1", "memory.removed.v1", "schedule.created.v1", "schedule.updated.v1",
      "schedule.removed.v1", "schedule.fired.v1", "member_request.created.v1", "member_request.delegated.v1",
      "member_request.answered.v1", "member_request.declined.v1", "member_request.expired.v1",
      "member_request.cancelled.v1", "member_request.held.v1", "tool_task.created.v1", "tool_task.completed.v1",
      "tool_app.enabled.v1", "tool_app.updated.v1", "tool_app.disabled.v1",
      "tool_connection.created.v1", "tool_connection.removed.v1",
      "tool_trigger.created.v1", "tool_trigger.removed.v1", "tool_trigger.fired.v1",
      "directory.pick_confirmed.v1", "tool.called.v1", "tool.failed.v1",
      "agent_thread.opened.v1", "agent_message.held.v1", "agent_message.released.v1",
      "agent_message.declined.v1", "agent_thread.closed.v1",
      "conversation.changed.v1", "conversation.shared.v1", "conversation.unshared.v1",
      "conversation.admin_accessed.v1", "document.recorded.v1", "today.prep_linked.v1",
      "inbox_item.added.v1", "inbox_item.updated.v1", "inbox_item.done.v1", "inbox_item.handed.v1",
      "memory.team_added.v1",
    ]
    # Tells the asked member, and the asker, as a request moves (docs/tools.md 5.2). ask_member has no switch.
    "member-request-notify" = concat(["member_request.created.v1", "member_request.delegated.v1", "member_request.held.v1"], local.member_request_ends, ["member_request.cancelled.v1"])
    # The core's own email (email.tf), only while email_enabled is on.
    }, var.email_enabled ? { "email" = ["approval.requested.v1"] } : {},
    # Cards on Slack, WhatsApp and SMS, and token cleanup (docs/channels.md 10.3), only while channels_enabled is on.
    var.channels_enabled ? {
      "approval-notify" = ["approval.requested.v1"]
      "card-update"     = ["approval.decided.v1", "approval.expired.v1"]
      "channel-cleanup" = ["channel.removed.v1"]
    } : {},
    # Deletes forgotten records, and a removed member's, from AgentCore Memory (memory.tf).
    var.memory_enabled ? { "memory-purge" = ["memory.removed.v1", "member.removed.v1"] } : {},
    # Runs each learning pass the core's sweep requests (ORY-230), only while memory learning is on.
    local.memory_learning ? { "memory-learn" = ["memory.learn_requested.v1"] } : {},
    # Makes EventBridge Scheduler match the schedules table, and starts each fired run (schedules.tf).
    var.schedules_enabled ? {
      "schedule-sync" = ["schedule.created.v1", "schedule.updated.v1", "schedule.removed.v1"]
      "schedule-run"  = ["schedule.fired.v1"]
    } : {},
    # Starts each Composio trigger's run (docs/tools.md 18.8).
    var.composio_enabled ? { "trigger-run" = ["tool_trigger.fired.v1"] } : {},
    # Starts, steers and stops each helper agent's session (docs/tools.md 19).
    var.helpers_enabled ? {
      "helper-run" = ["tool_task.created.v1", "tool_task.updated.v1", "tool_task.completed.v1"]
    } : {},
    # Delivers each agent-thread message to the other agent and stops an ended thread (docs/tools.md 20).
    var.agent_threads_enabled ? {
      "agent-thread" = ["agent_message.posted.v1", "agent_message.released.v1", "agent_message.declined.v1", "agent_thread.closed.v1"]
  } : {})
  # Receives before the dead-letter queue: PostHog, SES, Slack, Twilio, Scheduler and AgentCore are
  # outside services, so ride out about 50 and 20 minutes of outage (60 s visibility each) instead of 5.
  receive_limits = merge(
    { "posthog" = 50, "email" = 20, "approval-notify" = 20, "card-update" = 20, "channel-cleanup" = 20 },
    { "schedule-sync" = 20, "member-request-notify" = 20, "memory-purge" = 20, "memory-learn" = 20 },
  )
  # Seconds a received message stays hidden: past one try's longest run. A learning pass waits up to
  # 60 s for the model inside its transaction, so its queue gives it three times that.
  visibility = { "memory-learn" = 180 }
}

resource "awscc_eventsv2_event_bus" "main" {
  name        = local.name
  description = "Mandate core events; app events join later as new sources"
  # Envelopes carry ids only, so the AWS-owned key is enough for dev.
  storage_configuration = {
    retention_period_in_days = 7
  }
}

resource "aws_sqs_queue" "dead_letter" {
  for_each                  = local.consumers
  name                      = "${local.name}-${each.key}-dlq.fifo"
  fifo_queue                = true
  sqs_managed_sse_enabled   = true
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "consumer" {
  for_each                    = local.consumers
  name                        = "${local.name}-${each.key}.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  sqs_managed_sse_enabled     = true
  visibility_timeout_seconds  = lookup(local.visibility, each.key, 60)
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dead_letter[each.key].arn
    maxReceiveCount     = lookup(local.receive_limits, each.key, 5)
  })
}

resource "aws_iam_role" "subscriber" {
  name = "${local.name}-event-delivery"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "subscriber" {
  name = "deliver"
  role = aws_iam_role.subscriber.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "sqs:SendMessage"
      Resource = concat(values(aws_sqs_queue.consumer)[*].arn, values(aws_sqs_queue.dead_letter)[*].arn)
    }]
  })
}

resource "awscc_eventsv2_subscriber" "consumer" {
  for_each      = local.consumers
  name          = each.key
  event_bus_arn = awscc_eventsv2_event_bus.main.event_bus_arn
  type          = "FIFO"
  # For PutEvents the DATA scope is EventBridge's envelope with our payload under `detail`, so a
  # top-level `type` never matched. aws:DetailType comes from the entry and publishers can't forge it.
  filter_configuration = {
    filters = [{
      scope   = "SYSTEM_METADATA"
      pattern = jsonencode({ "aws:DetailType" = each.value })
    }]
  }
  invoke_configuration = {
    target_arn = aws_sqs_queue.consumer[each.key].arn
    role_arn   = aws_iam_role.subscriber.arn
    # The core publishes with EventGroupId = the tenant narrowed by the type's order key (docs/events.md
    # rule 6) and DeduplicationId = event id (spec 6a).
    sqs_parameters = {
      message_group_id         = "{% $events.SystemMetadata.EventGroupId %}"
      message_deduplication_id = "{% $events.SystemMetadata.DeduplicationId %}"
    }
  }
  transformer = {
    type = "RAW"
  }
  retry_policy = {
    max_event_age_in_seconds = 86400
  }
  on_failure_configuration = {
    arn = aws_sqs_queue.dead_letter[each.key].arn
  }
  depends_on = [aws_iam_role_policy.subscriber]
}

resource "aws_iam_role_policy" "core_events" {
  name = "events"
  role = aws_iam_role.core_task.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "events:PutEvents"
        Resource = awscc_eventsv2_event_bus.main.event_bus_arn
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
        Resource = values(aws_sqs_queue.consumer)[*].arn
      },
    ]
  })
}
