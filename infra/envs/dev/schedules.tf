# Schedules (variables.tf schedules_enabled; docs/tools.md 4). The core keeps one EventBridge
# Scheduler schedule per Mandate schedule in this group (schedule-sync); each firing is a hint on the
# fire queue, which the core checks against its own row before it starts a run.
resource "aws_scheduler_schedule_group" "main" {
  count = var.schedules_enabled ? 1 : 0
  name  = local.name
}

locals {
  schedule_arn_prefix = "arn:aws:scheduler:${var.region}:${data.aws_caller_identity.current.account_id}:schedule/${local.name}/"
}

resource "aws_sqs_queue" "schedule_fire_dead_letter" {
  count                     = var.schedules_enabled ? 1 : 0
  name                      = "${local.name}-schedule-fire-dlq.fifo"
  fifo_queue                = true
  sqs_managed_sse_enabled   = true
  message_retention_seconds = 1209600
}

# FIFO grouped by tenant (each schedule's SqsParameters); content-based deduplication, since the
# Scheduler sends no deduplication id. SSE-SQS, so the Scheduler needs no key grant.
resource "aws_sqs_queue" "schedule_fire" {
  count                       = var.schedules_enabled ? 1 : 0
  name                        = "${local.name}-schedule-fire.fifo"
  fifo_queue                  = true
  content_based_deduplication = true
  sqs_managed_sse_enabled     = true
  visibility_timeout_seconds  = 60
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.schedule_fire_dead_letter[0].arn
    maxReceiveCount     = 5
  })
}

# What the Scheduler could not deliver after its retries (each schedule's DeadLetterConfig).
# Standard: the Scheduler's dead-letter queue is a standard queue (spike 4 confirms).
resource "aws_sqs_queue" "schedule_deliver_dead_letter" {
  count                     = var.schedules_enabled ? 1 : 0
  name                      = "${local.name}-schedule-deliver-dlq"
  sqs_managed_sse_enabled   = true
  message_retention_seconds = 1209600
}

# The Scheduler assumes this role for schedules in the group only, to send to the fire queue (and
# its delivery dead-letter queue); it can do nothing else.
resource "aws_iam_role" "scheduler" {
  count = var.schedules_enabled ? 1 : 0
  name  = "${local.name}-scheduler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          "aws:SourceArn"     = aws_scheduler_schedule_group.main[0].arn
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "scheduler" {
  count = var.schedules_enabled ? 1 : 0
  name  = "fire"
  role  = aws_iam_role.scheduler[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "sqs:SendMessage"
      Resource = [aws_sqs_queue.schedule_fire[0].arn, aws_sqs_queue.schedule_deliver_dead_letter[0].arn]
    }]
  })
}

# The fire queue is an outside input: only the scheduler role may send to it. The deny holds even
# against a principal in the account whose own policy would allow it.
resource "aws_sqs_queue_policy" "schedule_fire" {
  count     = var.schedules_enabled ? 1 : 0
  queue_url = aws_sqs_queue.schedule_fire[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { AWS = aws_iam_role.scheduler[0].arn }
        Action    = "sqs:SendMessage"
        Resource  = aws_sqs_queue.schedule_fire[0].arn
      },
      {
        Effect    = "Deny"
        Principal = "*"
        Action    = "sqs:SendMessage"
        Resource  = aws_sqs_queue.schedule_fire[0].arn
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.scheduler[0].arn } }
      },
    ]
  })
}

# The core manages schedules in its group only, passes only the scheduler role, and reads the fire queue.
resource "aws_iam_role_policy" "core_schedules" {
  count = var.schedules_enabled ? 1 : 0
  name  = "schedules"
  role  = aws_iam_role.core_task.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule", "scheduler:GetSchedule"]
        Resource = "${local.schedule_arn_prefix}*"
      },
      {
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = aws_iam_role.scheduler[0].arn
        Condition = { StringEquals = { "iam:PassedToService" = "scheduler.amazonaws.com" } }
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.schedule_fire[0].arn
      },
    ]
  })
}
