# Checks against mock providers (a mocked apply, so computed values are concrete): no AWS or
# Cloudflare account or credentials involved.
# One file, because mock providers cannot be shared between test files.
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-south-1a", "ap-south-1b"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/mock" }
  }
  mock_resource "aws_service_discovery_service" {
    defaults = { arn = "arn:aws:servicediscovery:ap-south-1:000000000000:service/srv-mock" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { bucket = "mandate-dev-recordings-mock", arn = "arn:aws:s3:::mandate-dev-recordings-mock" }
  }
  mock_resource "aws_bedrock_guardrail" {
    defaults = { guardrail_arn = "arn:aws:bedrock:ap-south-1:000000000000:guardrail/mock", guardrail_id = "mock" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:ap-south-1:000000000000:cluster/mandate-dev" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-south-1:000000000000:mandate-dev-alarms" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:ap-south-1:000000000000:key/mock" }
  }
  mock_resource "aws_bedrockagentcore_memory" {
    defaults = { arn = "arn:aws:bedrock-agentcore:ap-south-1:000000000000:memory/mandate_dev-mock", id = "mandate_dev-mock" }
  }
  mock_resource "aws_bedrockagentcore_code_interpreter" {
    defaults = { code_interpreter_arn = "arn:aws:bedrock-agentcore:ap-south-1:000000000000:code-interpreter-custom/mandate_code_dev-mock", code_interpreter_id = "mandate_code_dev-mock" }
  }
  mock_resource "aws_scheduler_schedule_group" {
    defaults = { arn = "arn:aws:scheduler:ap-south-1:000000000000:schedule-group/mandate-dev" }
  }
}
mock_provider "awscc" {
  mock_resource "awscc_eventsv2_event_bus" {
    defaults = { event_bus_arn = "arn:aws:events:ap-south-1:000000000000:event-busv2/mandate-dev/abcdefghij0123456789abcde" }
  }
}
mock_provider "cloudflare" {
  mock_resource "cloudflare_zero_trust_tunnel_cloudflared" {
    defaults = { id = "00000000-0000-4000-8000-000000000001" }
  }
  mock_data "cloudflare_zero_trust_tunnel_cloudflared_token" {
    defaults = { token = "mock-tunnel-token" }
  }
}

# Mocks give every instance of a type the same values; distinct ids let the checks tell them apart.
override_resource {
  target = aws_secretsmanager_secret.this["core/database-url"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/database-url" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/workos-api-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/workos-api-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/workos-client-id"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/workos-client-id" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/assertion-private-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/assertion-private-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/event-signing-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/event-signing-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/event-public-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/event-public-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["eve/database-url"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/eve/database-url" }
}
override_resource {
  target = aws_secretsmanager_secret.this["eve/ai-gateway-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/eve/ai-gateway-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["eve/assertion-public-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/eve/assertion-public-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["posthog-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/posthog-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/slack-client-secret"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/slack-client-secret" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/slack-signing-secret"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/slack-signing-secret" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/decision-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/decision-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/twilio-auth-token"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/twilio-auth-token" }
}
override_resource {
  target = aws_secretsmanager_secret.this["core/composio-api-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/composio-api-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["channel-proxy-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/channel-proxy-key" }
}
override_resource {
  target = aws_secretsmanager_secret.this["twilio-resign-key"]
  values = { arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/twilio-resign-key" }
}
# Mocks leave computed blocks empty; RDS always returns the managed secret when it manages the password.
override_resource {
  target = aws_db_instance.main
  values = {
    address            = "mandate-dev.mock.ap-south-1.rds.amazonaws.com"
    master_user_secret = [{ secret_arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:rds!db-mock", kms_key_id = "arn:aws:kms:ap-south-1:000000000000:key/mock", secret_status = "active" }]
  }
}
override_resource {
  target = aws_subnet.public[0]
  values = { id = "subnet-public-a" }
}
override_resource {
  target = aws_subnet.public[1]
  values = { id = "subnet-public-b" }
}
override_resource {
  target = aws_subnet.private[0]
  values = { id = "subnet-private-a" }
}
override_resource {
  target = aws_subnet.private[1]
  values = { id = "subnet-private-b" }
}
override_resource {
  target = aws_security_group.core
  values = { id = "sg-core" }
}
override_resource {
  target = aws_security_group.eve
  values = { id = "sg-eve" }
}
override_resource {
  target = aws_security_group.migrate
  values = { id = "sg-migrate" }
}
override_resource {
  target = aws_security_group.db
  values = { id = "sg-db" }
}
override_resource {
  target = aws_security_group.db_bootstrap
  values = { id = "sg-db-bootstrap" }
}
override_resource {
  target = aws_security_group.collector[0]
  values = { id = "sg-collector" }
}
override_resource {
  target = aws_secretsmanager_secret.tunnel_token
  # A secret's id is its ARN.
  values = {
    arn = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/cloudflared/tunnel-token"
    id  = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/cloudflared/tunnel-token"
  }
}
override_resource {
  target = aws_sqs_queue.consumer["agent-resume"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-agent-resume.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["agent-resume"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-agent-resume-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["posthog"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-posthog.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-posthog.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["posthog"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-posthog-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["email"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-email.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["email"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["approval-notify"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-approval-notify.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-approval-notify.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["approval-notify"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-approval-notify-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["card-update"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-card-update.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-card-update.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["card-update"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-card-update-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["channel-cleanup"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-channel-cleanup.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-channel-cleanup.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["channel-cleanup"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-channel-cleanup-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["member-request-notify"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-member-request-notify.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-member-request-notify.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["member-request-notify"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-member-request-notify-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["memory-purge"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-memory-purge.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-memory-purge.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["memory-purge"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-memory-purge-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["memory-learn"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-memory-learn.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-memory-learn.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["memory-learn"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-memory-learn-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["schedule-sync"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-sync.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-schedule-sync.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["schedule-sync"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-sync-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["schedule-run"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-run.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-schedule-run.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["trigger-run"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-trigger-run.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-trigger-run.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["trigger-run"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-trigger-run-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["helper-run"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-helper-run.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-helper-run.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["helper-run"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-helper-run-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.consumer["agent-thread"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-agent-thread.fifo", url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-agent-thread.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["agent-thread"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-agent-thread-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.dead_letter["schedule-run"]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-run-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.schedule_fire[0]
  values = {
    arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-fire.fifo"
    url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-schedule-fire.fifo"
    id  = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-schedule-fire.fifo"
  }
}
override_resource {
  target = aws_sqs_queue.schedule_fire_dead_letter[0]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-fire-dlq.fifo" }
}
override_resource {
  target = aws_sqs_queue.schedule_deliver_dead_letter[0]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-deliver-dlq" }
}
override_resource {
  target = aws_iam_role.scheduler[0]
  values = { arn = "arn:aws:iam::000000000000:role/mandate-dev-scheduler" }
}
override_resource {
  target = aws_bedrock_guardrail.screen
  values = { guardrail_arn = "arn:aws:bedrock:ap-south-1:000000000000:guardrail/screen", guardrail_id = "screen" }
}
override_resource {
  target = aws_sqs_queue.email_feedback[0]
  # A queue's id is its URL.
  values = {
    arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email-feedback"
    url = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-email-feedback"
    id  = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-email-feedback"
  }
}
override_resource {
  target = aws_sqs_queue.email_feedback_dead_letter[0]
  values = { arn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email-feedback-dlq" }
}
override_resource {
  target = aws_sesv2_configuration_set.main[0]
  values = { arn = "arn:aws:ses:ap-south-1:000000000000:configuration-set/mandate-dev" }
}
override_resource {
  target = aws_cloudwatch_event_rule.email_feedback[0]
  values = { arn = "arn:aws:events:ap-south-1:000000000000:rule/mandate-dev-email-feedback" }
}

override_resource {
  target = aws_iam_role.execution["core"]
  values = { arn = "arn:aws:iam::000000000000:role/mandate-dev-core-execution" }
}
override_resource {
  target = aws_iam_role.execution["eve"]
  values = { arn = "arn:aws:iam::000000000000:role/mandate-dev-eve-execution" }
}
override_resource {
  target = aws_iam_role.execution["migrate"]
  values = { arn = "arn:aws:iam::000000000000:role/mandate-dev-migrate-execution" }
}
override_resource {
  target = aws_iam_role.db_bootstrap_execution
  values = { arn = "arn:aws:iam::000000000000:role/mandate-dev-db-bootstrap-execution" }
}
override_resource {
  target = aws_iam_role.core_task
  values = { arn = "arn:aws:iam::000000000000:role/mandate-dev-core-task" }
}

variables {
  domain                = "example.test"
  cloudflare_zone_id    = "0123456789abcdef0123456789abcdef"
  cloudflare_account_id = "fedcba9876543210fedcba9876543210"
  ai_gateway_url        = "https://gateway.example.test"
  model_default         = "model"
}

run "nothing_gives_the_database_a_public_route" {
  command = apply

  assert {
    condition     = alltrue([for s in aws_subnet.private : !s.map_public_ip_on_launch])
    error_message = "private subnets must not hand out public IPs"
  }
  assert {
    condition     = length(aws_subnet.private) == 2 && length(aws_subnet.public) == 2
    error_message = "two AZs: the RDS subnet group needs two subnets"
  }
  assert {
    condition     = length(aws_route_table.private.route) == 0
    error_message = "the private route table has no route out of the VPC (no NAT, no internet gateway)"
  }
  assert {
    condition = (
      toset(aws_db_subnet_group.main.subnet_ids) == toset(aws_subnet.private[*].id)
      && toset([for a in aws_route_table_association.private : a.subnet_id]) == toset(aws_subnet.private[*].id)
      && alltrue([for a in aws_route_table_association.private : a.route_table_id == aws_route_table.private.id])
      && length(setintersection(toset([for a in aws_route_table_association.public : a.subnet_id]), toset(aws_subnet.private[*].id))) == 0
    )
    error_message = "the database lives only in the private subnets, which use only the private route table"
  }
  assert {
    condition     = !aws_db_instance.main.publicly_accessible
    error_message = "the database has no public address"
  }
}

run "default_security_group_allows_nothing" {
  command = apply

  assert {
    condition     = length(aws_default_security_group.locked.ingress) == 0 && length(aws_default_security_group.locked.egress) == 0
    error_message = "the default security group must have no rules"
  }
}

run "database_is_private_encrypted_and_never_holds_a_password_in_state" {
  command = apply

  assert {
    condition     = !aws_db_instance.main.publicly_accessible && !aws_db_instance.main.multi_az
    error_message = "one private instance, never public"
  }
  assert {
    condition     = aws_db_instance.main.storage_encrypted && aws_db_instance.main.kms_key_id == aws_kms_key.main.arn
    error_message = "storage encrypted with the CMK"
  }
  assert {
    condition     = aws_db_instance.main.manage_master_user_password == true && aws_db_instance.main.password == null && aws_db_instance.main.master_user_secret_kms_key_id == aws_kms_key.main.arn
    error_message = "RDS manages the master password in Secrets Manager under the CMK; it never enters state"
  }
  assert {
    condition     = one([for p in aws_db_parameter_group.main.parameter : p.value if p.name == "rds.force_ssl"]) == "1" && aws_db_instance.main.parameter_group_name == aws_db_parameter_group.main.name
    error_message = "connections must use TLS"
  }
  assert {
    condition     = aws_db_instance.main.ca_cert_identifier == "rds-ca-rsa2048-g1"
    error_message = "the server certificate chains to the RSA2048 G1 root in rds-ca/"
  }
  assert {
    condition     = var.db_instance_class == "db.t4g.micro" && aws_db_instance.main.instance_class == var.db_instance_class
    error_message = "dev runs on db.t4g.micro unless the variable says otherwise"
  }
  assert {
    condition     = aws_db_instance.main.deletion_protection && !aws_db_instance.main.skip_final_snapshot && aws_db_instance.main.backup_retention_period == 7
    error_message = "protected from deletion, final snapshot kept, a week of backups"
  }
}

run "db_bootstrap_takes_role_passwords_from_secrets_only" {
  command = apply

  assert {
    condition     = jsondecode(aws_ecs_task_definition.db_bootstrap.container_definitions)[0].user == "postgres"
    error_message = "the shell holding the master password does not run as root"
  }
  assert {
    condition = toset([for s in jsondecode(aws_ecs_task_definition.db_bootstrap.container_definitions)[0].secrets : s.valueFrom]) == toset([
      "${one(aws_db_instance.main.master_user_secret[*].secret_arn)}:password::",
      aws_secretsmanager_secret.this["core/database-url"].arn,
      aws_secretsmanager_secret.this["eve/database-url"].arn,
    ])
    error_message = "the master password and the two role URLs arrive as task secrets"
  }
  assert {
    condition     = !anytrue([for e in jsondecode(aws_ecs_task_definition.db_bootstrap.container_definitions)[0].environment : e.name == "PGPASSWORD" || endswith(e.name, "_URL")])
    error_message = "no password is a plain environment value"
  }
  assert {
    condition     = one([for e in jsondecode(aws_ecs_task_definition.db_bootstrap.container_definitions)[0].environment : e.value if e.name == "PGSSLMODE"]) == "verify-full"
    error_message = "the bootstrap verifies the server certificate and host name"
  }
  assert {
    condition     = one([for e in jsondecode(aws_ecs_task_definition.db_bootstrap.container_definitions)[0].environment : e.value if e.name == "RDS_CA_PEM"]) == file("${path.module}/rds-ca/ap-south-1-bundle.crt")
    error_message = "the bootstrap trusts exactly the RDS CA bundle"
  }
  assert {
    condition     = startswith(jsondecode(aws_ecs_task_definition.db_bootstrap.container_definitions)[0].image, "${aws_ecr_repository.this["core"].repository_url}@") && can(regex("@sha256:[0-9a-f]{64}$", jsondecode(aws_ecs_task_definition.db_bootstrap.container_definitions)[0].image))
    error_message = "the image that holds the master password comes from the private repository, pinned by digest"
  }
  assert {
    condition     = !contains(flatten([for st in jsondecode(aws_iam_role_policy.deploy.policy).Statement : st.Resource if contains(flatten([st.Action]), "iam:PassRole")]), aws_iam_role.db_bootstrap_execution.arn)
    error_message = "the deploy workflow cannot run the bootstrap"
  }
}

run "migrate_reads_the_master_password_live" {
  command = apply

  assert {
    condition     = [for s in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].secrets : s if s.name == "PGPASSWORD"] == [{ name = "PGPASSWORD", valueFrom = "${one(aws_db_instance.main.master_user_secret[*].secret_arn)}:password::" }]
    error_message = "migrate takes the password from the RDS-managed secret, so rotation never stales it"
  }
  assert {
    condition     = one([for e in jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].environment : e.value if e.name == "MANDATE_MIGRATION_DATABASE_URL"]) == "postgres://mandate_migrator@mandate-dev.mock.ap-south-1.rds.amazonaws.com:5432/mandate?sslmode=verify-full&sslrootcert=/run/mandate/rds-ca.pem"
    error_message = "the migration URL holds no password and verifies the server"
  }
}

run "every_database_client_gets_the_pinned_rds_ca" {
  command = apply

  assert {
    condition     = filesha256("${path.module}/rds-ca/ap-south-1-bundle.crt") == "ca4a9dc14e06c3f84274eff3ffed0e5d4d3463141593e1159eb4a0904df6cd74"
    error_message = "the RDS CA bundle is the one fetched from truststore.pki.rds.amazonaws.com; re-check before changing the hash"
  }
  assert {
    condition = alltrue([for td in [aws_ecs_task_definition.core, aws_ecs_task_definition.eve, aws_ecs_task_definition.migrate] :
    one([for e in jsondecode(td.container_definitions)[0].environment : e.value if e.name == "RDS_CA_PEM"]) == file("${path.module}/rds-ca/ap-south-1-bundle.crt")])
    error_message = "the core, eve and migrate get the CA their verify-full URLs name"
  }
}

run "database_takes_no_traffic_from_addresses" {
  command = apply

  assert {
    condition     = length(aws_security_group.db.ingress) == 0
    error_message = "the database security group admits only other security groups, by rule"
  }
}

run "secrets_are_containers_under_the_cmk" {
  command = apply

  assert {
    condition = toset(keys(aws_secretsmanager_secret.this)) == toset([
      "core/database-url", "core/workos-api-key", "core/workos-client-id",
      "core/assertion-private-key", "core/event-signing-key", "core/event-public-key",
      "eve/database-url", "eve/ai-gateway-key", "eve/assertion-public-key", "posthog-key",
      "core/slack-client-secret", "core/slack-signing-secret", "core/decision-key", "core/twilio-auth-token",
      "channel-proxy-key", "twilio-resign-key", "core/composio-api-key",
    ])
    error_message = "one secret per value a task needs, named by who reads it (posthog-key, channel-proxy-key, twilio-resign-key: more than one task)"
  }
  assert {
    condition     = alltrue([for s in aws_secretsmanager_secret.this : s.kms_key_id == aws_kms_key.main.arn])
    error_message = "every secret container, the channel ones included, is under the CMK"
  }
  assert {
    condition     = aws_kms_key.main.enable_key_rotation
    error_message = "the CMK rotates"
  }
}

run "the_tunnel_forwards_the_web_api_only" {
  command = apply

  assert {
    condition = jsonencode([for r in cloudflare_zero_trust_tunnel_cloudflared_config.api.config.ingress : [r.hostname, r.path, r.service]]) == jsonencode([
      ["api.example.test", "^/(v1/.*|healthz)$", "http://localhost:8080"],
      [null, null, "http_status:404"],
    ])
    error_message = "api.<domain> /v1/* and /healthz go to the core on localhost:8080; anything else is a 404 (the MCP server stays private)"
  }
  assert {
    condition     = cloudflare_zero_trust_tunnel_cloudflared.api.config_src == "cloudflare" && cloudflare_zero_trust_tunnel_cloudflared_config.api.tunnel_id == cloudflare_zero_trust_tunnel_cloudflared.api.id
    error_message = "a remotely managed tunnel, configured here"
  }
}

run "the_core_admits_only_eve_so_cf_connecting_ip_comes_from_the_sidecar" {
  command = apply

  assert {
    condition = alltrue([
      for r in concat([aws_vpc_security_group_ingress_rule.core_from_eve, aws_vpc_security_group_ingress_rule.eve_from_core], values(aws_vpc_security_group_ingress_rule.db)) :
      r.referenced_security_group_id == aws_security_group.eve.id && r.cidr_ipv4 == null && r.cidr_ipv6 == null && r.prefix_list_id == null
      if r.security_group_id == aws_security_group.core.id
      ]) && length([
      for r in concat([aws_vpc_security_group_ingress_rule.core_from_eve, aws_vpc_security_group_ingress_rule.eve_from_core], values(aws_vpc_security_group_ingress_rule.db)) : r if r.security_group_id == aws_security_group.core.id
    ]) == 1
    error_message = "the core's only ingress rule is from eve, by security group; no address or prefix list"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value
      if contains(["MANDATE_TRUST_CF_IP", "MANDATE_API_ORIGIN", "MANDATE_WEB_ORIGIN"], e.name)
      } == {
      MANDATE_TRUST_CF_IP = "1"
      MANDATE_API_ORIGIN  = "https://api.example.test"
      MANDATE_WEB_ORIGIN  = "https://app.example.test"
    }
    error_message = "the core trusts CF-Connecting-IP and has both origins, so its web API starts"
  }
}

run "cloudflared_runs_beside_the_core_pinned_and_unprivileged" {
  command = apply

  assert {
    condition     = [for c in jsondecode(aws_ecs_task_definition.core.container_definitions) : c.name] == ["core", "cloudflared"]
    error_message = "the core stays first: the deploy workflow swaps containerDefinitions[0]'s image"
  }
  assert {
    condition     = can(regex("^docker\\.io/cloudflare/cloudflared@sha256:[0-9a-f]{64}$", jsondecode(aws_ecs_task_definition.core.container_definitions)[1].image))
    error_message = "the official cloudflared image, pinned by digest"
  }
  assert {
    condition = (
      jsondecode(aws_ecs_task_definition.core.container_definitions)[1].user == "65532:65532"
      && jsondecode(aws_ecs_task_definition.core.container_definitions)[1].command == ["tunnel", "--no-autoupdate", "run"]
      && jsondecode(aws_ecs_task_definition.core.container_definitions)[1].logConfiguration.options["awslogs-stream-prefix"] == "cloudflared"
    )
    error_message = "cloudflared runs non-root, never self-updates, and logs to its own stream"
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.core.container_definitions)[1].secrets == [{ name = "TUNNEL_TOKEN", valueFrom = aws_secretsmanager_secret.tunnel_token.arn }]
    error_message = "the tunnel token arrives as a task secret"
  }
  assert {
    condition     = !contains([for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.valueFrom], aws_secretsmanager_secret.tunnel_token.arn)
    error_message = "the core container never sees the tunnel token"
  }
  assert {
    condition     = aws_secretsmanager_secret.tunnel_token.kms_key_id == aws_kms_key.main.arn && aws_secretsmanager_secret_version.tunnel_token.secret_string == "mock-tunnel-token"
    error_message = "the tunnel's own token, under the CMK"
  }
  assert {
    condition     = aws_secretsmanager_secret_version.tunnel_token.secret_id == "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/cloudflared/tunnel-token"
    error_message = "the token is written into the tunnel secret, not another one"
  }
  assert {
    condition = jsondecode(aws_ecs_task_definition.core.container_definitions)[0].healthCheck == {
      command     = ["CMD", "/usr/local/bin/mandate", "healthcheck"]
      interval    = 10
      timeout     = 5
      retries     = 3
      startPeriod = 30
    }
    error_message = "the core has a health check: its own binary probing /healthz"
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.core.container_definitions)[1].dependsOn == [{ containerName = "core", condition = "HEALTHY" }]
    error_message = "cloudflared starts only once the core is healthy"
  }
  assert {
    condition = contains(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["core"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
    ]), aws_secretsmanager_secret.tunnel_token.arn)
    error_message = "the core's execution role can inject the tunnel token"
  }
  assert {
    condition     = toset([for r in aws_vpc_security_group_egress_rule.core_to_tunnel : "${r.ip_protocol}/${r.from_port}-${r.to_port}"]) == toset(["tcp/7844-7844", "udp/7844-7844"])
    error_message = "cloudflared reaches Cloudflare's edge on 7844 only"
  }
}

run "eve_is_private_and_reachable_only_from_the_core" {
  command = apply

  assert {
    condition = alltrue([
      for r in concat([aws_vpc_security_group_ingress_rule.core_from_eve, aws_vpc_security_group_ingress_rule.eve_from_core], values(aws_vpc_security_group_ingress_rule.db)) :
      r.referenced_security_group_id == aws_security_group.core.id && r.cidr_ipv4 == null && r.cidr_ipv6 == null && r.prefix_list_id == null
      if r.security_group_id == aws_security_group.eve.id
      ]) && length([
      for r in concat([aws_vpc_security_group_ingress_rule.core_from_eve, aws_vpc_security_group_ingress_rule.eve_from_core], values(aws_vpc_security_group_ingress_rule.db)) : r if r.security_group_id == aws_security_group.eve.id
    ]) == 1
    error_message = "eve's only ingress rule is from the core, by security group; no address or prefix list"
  }
  assert {
    condition     = length(aws_ecs_service.eve.load_balancer) == 0
    error_message = "eve has no load balancer"
  }
  assert {
    condition     = aws_ecs_task_definition.eve.task_role_arn == null
    error_message = "eve holds no AWS credentials at all"
  }
}

run "each_task_reads_only_its_own_secrets" {
  command = apply

  assert {
    condition = toset([for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.valueFrom]) == toset([
      for k, s in aws_secretsmanager_secret.this : s.arn
      if startswith(k, "core/") && !contains(["core/slack-client-secret", "core/slack-signing-secret", "core/decision-key", "core/twilio-auth-token", "core/composio-api-key"], k)
    ])
    error_message = "the core gets exactly the core secrets (the channel and Composio ones only while they are on)"
  }
  assert {
    condition = toset([for s in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].secrets : s.valueFrom]) == toset([
      for k, s in aws_secretsmanager_secret.this : s.arn if startswith(k, "eve/")
    ])
    error_message = "eve gets exactly the eve secrets"
  }
  assert {
    condition = toset(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["eve"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
      ])) == toset([
      for k, s in aws_secretsmanager_secret.this : s.arn if startswith(k, "eve/")
    ])
    error_message = "eve's execution role can read only eve's secrets"
  }
  assert {
    condition = toset(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["migrate"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
    ])) == toset([one(aws_db_instance.main.master_user_secret[*].secret_arn)])
    error_message = "the migrate task reads only the RDS-managed master secret"
  }
  assert {
    condition = toset([for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.name]) == toset([
      "DATABASE_URL", "WORKOS_API_KEY", "WORKOS_CLIENT_ID", "MANDATE_ASSERTION_PRIVATE_KEY_PEM",
      "MANDATE_EVENT_SIGNING_KEY_PEM", "MANDATE_EVENT_PUBLIC_KEY_PEM",
    ])
    error_message = "the core signs events and verifies its own (lane F's MANDATE_EVENT_PUBLIC_KEYS)"
  }
  assert {
    condition = toset([for s in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].secrets : s.name]) == toset([
      "WORKFLOW_POSTGRES_URL", "MANDATE_AI_GATEWAY_KEY", "MANDATE_ASSERTION_PUBLIC_KEY",
    ])
    error_message = "eve's secrets under the names lane D's agents/ reads"
  }
  assert {
    condition     = !strcontains(aws_ecs_task_definition.core.container_definitions, "MANDATE_ENV")
    error_message = "dev-assert stays disabled in the deployed core"
  }
}

run "services_run_on_spot_in_public_subnets_without_nat" {
  command = apply

  assert {
    condition = alltrue([for svc in [aws_ecs_service.core, aws_ecs_service.eve] : (
      length(svc.capacity_provider_strategy) == 1 && one(svc.capacity_provider_strategy).capacity_provider == "FARGATE_SPOT" && one(svc.capacity_provider_strategy).weight == 1
    )])
    error_message = "core and eve run on Fargate Spot when use_fargate_spot is true (the default)"
  }
  assert {
    condition     = toset(aws_ecs_cluster_capacity_providers.main.capacity_providers) == toset(["FARGATE", "FARGATE_SPOT"])
    error_message = "the cluster offers Spot and on-demand Fargate"
  }
  assert {
    condition = alltrue([for svc in [aws_ecs_service.core, aws_ecs_service.eve] : (
      svc.network_configuration[0].assign_public_ip && toset(svc.network_configuration[0].subnets) == toset(aws_subnet.public[*].id)
    )])
    error_message = "the services egress through their own public IPs, not a NAT gateway"
  }
  assert {
    condition     = alltrue([for o in [output.migrate_network_configuration, output.db_bootstrap_network_configuration] : jsondecode(o).awsvpcConfiguration.assignPublicIp == "ENABLED" && toset(jsondecode(o).awsvpcConfiguration.subnets) == toset(aws_subnet.public[*].id)])
    error_message = "the one-off tasks run in the public subnets with a public IP"
  }
}

run "eve_stops_before_its_replacement_starts" {
  command = plan
  assert {
    condition     = aws_ecs_service.eve.deployment_minimum_healthy_percent == 0 && aws_ecs_service.eve.deployment_maximum_percent == 100
    error_message = "eve's Postgres world serves one eve version at a time: a deploy never overlaps two eve tasks"
  }
  assert {
    condition     = aws_ecs_service.eve.availability_zone_rebalancing == "DISABLED"
    error_message = "AWS refuses a 100% maximum while AZ rebalancing is on"
  }
}

run "spot_can_be_switched_off" {
  command = plan
  variables {
    use_fargate_spot = false
  }
  assert {
    condition     = alltrue([for svc in [aws_ecs_service.core, aws_ecs_service.eve] : one(svc.capacity_provider_strategy).capacity_provider == "FARGATE"])
    error_message = "use_fargate_spot = false puts the services on on-demand Fargate"
  }
}

run "images_are_immutable" {
  command = apply

  assert {
    condition     = alltrue([for r in aws_ecr_repository.this : r.image_tag_mutability == "IMMUTABLE"])
    error_message = "a deployed tag always names the same image"
  }
}

run "api_is_proxied_and_auth_is_rate_limited_at_the_edge" {
  command = apply

  assert {
    condition     = cloudflare_dns_record.api.proxied && cloudflare_dns_record.api.type == "CNAME" && cloudflare_dns_record.api.content == "00000000-0000-4000-8000-000000000001.cfargotunnel.com"
    error_message = "api.<domain> is a proxied CNAME to the tunnel"
  }
  assert {
    condition     = cloudflare_ruleset.auth_rate_limit.phase == "http_ratelimit" && strcontains(cloudflare_ruleset.auth_rate_limit.rules[0].expression, "/v1/auth/")
    error_message = "WAF rate limit on /v1/auth/*"
  }
}

run "the_one_off_tasks_take_nothing_in_and_reach_https_and_the_database" {
  command = apply

  assert {
    condition = alltrue([for t, sg in { migrate = aws_security_group.migrate, "db-bootstrap" = aws_security_group.db_bootstrap } : (
      length(sg.ingress) == 0
      && aws_vpc_security_group_egress_rule.https[t].security_group_id == sg.id
      && aws_vpc_security_group_egress_rule.https[t].from_port == 443 && aws_vpc_security_group_egress_rule.https[t].to_port == 443
      && aws_vpc_security_group_egress_rule.to_db[t].referenced_security_group_id == aws_security_group.db.id
    )])
    error_message = "no ingress; HTTPS out (dev trade-off: no endpoints) and Postgres to the database"
  }
}

run "the_database_admits_only_the_tasks" {
  command = apply

  assert {
    condition = toset([for r in aws_vpc_security_group_ingress_rule.db : r.referenced_security_group_id]) == toset([
      aws_security_group.core.id, aws_security_group.eve.id, aws_security_group.migrate.id, aws_security_group.db_bootstrap.id,
    ])
    error_message = "Postgres from the core, eve, migrate and db-bootstrap only"
  }
}

run "each_consumer_has_a_fifo_queue_with_a_dead_letter_queue" {
  command = apply

  assert {
    condition     = keys(aws_sqs_queue.consumer) == ["agent-resume", "member-request-notify", "posthog"] && alltrue([for q in aws_sqs_queue.consumer : q.fifo_queue && q.sqs_managed_sse_enabled])
    error_message = "one encrypted FIFO queue per consumer: agent-resume, member-request-notify and posthog"
  }
  assert {
    condition = toset(jsondecode(awscc_eventsv2_subscriber.consumer["posthog"].filter_configuration.filters[0].pattern)["aws:DetailType"]) == toset([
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
      "tool_connection.created.v1", "tool_connection.removed.v1", "directory.pick_confirmed.v1",
      "tool_trigger.created.v1", "tool_trigger.removed.v1", "tool_trigger.fired.v1", "tool.called.v1", "tool.failed.v1",
      "agent_thread.opened.v1", "agent_message.held.v1", "agent_message.released.v1",
      "agent_message.declined.v1", "agent_thread.closed.v1",
      "conversation.changed.v1", "conversation.shared.v1", "conversation.unshared.v1",
      "conversation.admin_accessed.v1", "document.recorded.v1", "today.prep_linked.v1",
      "inbox_item.added.v1", "inbox_item.updated.v1", "inbox_item.done.v1", "inbox_item.handed.v1",
      "memory.team_added.v1",
    ]) && awscc_eventsv2_subscriber.consumer["posthog"].filter_configuration.filters[0].scope == "SYSTEM_METADATA"
    error_message = "posthog receives every core event type, matched on the trusted detail type"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value if startswith(e.name, "MANDATE_QUEUE_")
      } == {
      MANDATE_QUEUE_AGENT_RESUME          = aws_sqs_queue.consumer["agent-resume"].url
      MANDATE_QUEUE_POSTHOG               = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-posthog.fifo"
      MANDATE_QUEUE_MEMBER_REQUEST_NOTIFY = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-member-request-notify.fifo"
    }
    error_message = "the core gets one MANDATE_QUEUE_<NAME> per consumer, posthog included even with telemetry off"
  }
  assert {
    condition     = keys(aws_cloudwatch_metric_alarm.dlq) == ["agent-resume", "member-request-notify", "posthog"]
    error_message = "the posthog dead-letter queue has an alarm too"
  }
  assert {
    condition     = alltrue([for k, q in aws_sqs_queue.consumer : jsondecode(q.redrive_policy).deadLetterTargetArn == aws_sqs_queue.dead_letter[k].arn])
    error_message = "every consumer queue redrives to its own dead-letter queue"
  }
  assert {
    # The core publishes with EventGroupId = tenant and DeduplicationId = event id (publisher.rs).
    condition = alltrue([for s in awscc_eventsv2_subscriber.consumer : s.type == "FIFO" &&
      s.invoke_configuration.sqs_parameters.message_group_id == "{% $events.SystemMetadata.EventGroupId %}" &&
    s.invoke_configuration.sqs_parameters.message_deduplication_id == "{% $events.SystemMetadata.DeduplicationId %}"])
    error_message = "FIFO delivery grouped by the publisher's EventGroupId (the tenant) and deduplicated by its id"
  }
  assert {
    # For PutEvents the DATA scope is EventBridge's envelope (detail is nested), so match the
    # trusted aws:DetailType system field instead.
    condition = awscc_eventsv2_subscriber.consumer["agent-resume"].filter_configuration.filters[0].scope == "SYSTEM_METADATA" && jsondecode(awscc_eventsv2_subscriber.consumer["agent-resume"].filter_configuration.filters[0].pattern) == { "aws:DetailType" = [
      "approval.decided.v1", "approval.expired.v1", "member_request.answered.v1", "member_request.declined.v1",
      "member_request.expired.v1", "tool_task.completed.v1", "inbox_item.handed.v1",
    ] }
    error_message = "agent-resume receives approval decisions and expiries (it answers eve deny on expiry), the ends of member requests and tool tasks (docs/tools.md 9), and handed inbox items (ORY-243), matched on the trusted detail type"
  }
  assert {
    condition     = jsondecode(aws_sqs_queue.consumer["agent-resume"].redrive_policy).maxReceiveCount == 5 && jsondecode(aws_sqs_queue.consumer["posthog"].redrive_policy).maxReceiveCount == 50
    error_message = "agent-resume keeps 5 receives and posthog 50"
  }
}

run "the_core_may_publish_and_consume_and_nothing_more" {
  command = apply

  assert {
    condition = jsondecode(aws_iam_role_policy.core_events.policy).Statement == [
      {
        Effect   = "Allow"
        Action   = "events:PutEvents"
        Resource = awscc_eventsv2_event_bus.main.event_bus_arn
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
        Resource = [aws_sqs_queue.consumer["agent-resume"].arn, "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-member-request-notify.fifo", "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-posthog.fifo"]
      },
    ]
    error_message = "the core publishes to its bus and reads its consumer queues; nothing else"
  }
  assert {
    condition     = jsondecode(aws_iam_role.subscriber.assume_role_policy).Statement[0].Principal.Service == "events.amazonaws.com"
    error_message = "only EventBridge assumes the delivery role"
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.subscriber.policy).Statement[0].Resource == concat(values(aws_sqs_queue.consumer)[*].arn, values(aws_sqs_queue.dead_letter)[*].arn)
    error_message = "the delivery role sends only to the consumer queues and their dead letters"
  }
}

run "the_browser_is_public_mode_and_records_to_a_private_bucket" {
  command = apply

  assert {
    condition     = aws_bedrockagentcore_browser.main.network_configuration[0].network_mode == "PUBLIC"
    error_message = "the core requires a PUBLIC network mode browser (docs/security.md)"
  }
  assert {
    condition     = aws_bedrockagentcore_browser.main.recording[0].enabled && aws_bedrockagentcore_browser.main.recording[0].s3_location[0].bucket == aws_s3_bucket.recordings.bucket
    error_message = "every session records to the recordings bucket"
  }
  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.recordings.block_public_acls,
      aws_s3_bucket_public_access_block.recordings.block_public_policy,
      aws_s3_bucket_public_access_block.recordings.ignore_public_acls,
      aws_s3_bucket_public_access_block.recordings.restrict_public_buckets,
    ])
    error_message = "recordings are never public"
  }
  assert {
    condition     = jsondecode(aws_s3_bucket_policy.recordings.policy).Statement[0].Condition.Bool["aws:SecureTransport"] == "false" && jsondecode(aws_s3_bucket_policy.recordings.policy).Statement[0].Effect == "Deny"
    error_message = "the bucket refuses plain HTTP"
  }
}

run "the_guardrail_blocks_credentials" {
  command = apply

  assert {
    condition = toset([
      for p in aws_bedrock_guardrail.main.sensitive_information_policy_config[0].pii_entities_config : p.type if p.action == "BLOCK"
    ]) == toset(["AWS_ACCESS_KEY", "AWS_SECRET_KEY", "CREDIT_DEBIT_CARD_NUMBER", "CREDIT_DEBIT_CARD_CVV", "US_BANK_ACCOUNT_NUMBER", "INTERNATIONAL_BANK_ACCOUNT_NUMBER"])
    error_message = "keys and payment secrets are blocked outright"
  }
  assert {
    condition = alltrue([
      for t in ["PASSWORD", "PIN"] : contains([
        for p in aws_bedrock_guardrail.main.sensitive_information_policy_config[0].pii_entities_config : p.type if p.action == "ANONYMIZE"
      ], t)
    ])
    error_message = "passwords and PINs are masked, so a sign-in code doesn't withhold a whole reply"
  }
  assert {
    condition     = length(aws_bedrock_guardrail.main.topic_policy_config[0].topics_config) > 0
    error_message = "at least one denied topic"
  }
}

run "the_core_uses_its_browser_and_guardrail_only" {
  command = apply

  assert {
    condition = jsondecode(aws_iam_role_policy.core_tools.policy).Statement == [
      {
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:StartBrowserSession", "bedrock-agentcore:StopBrowserSession", "bedrock-agentcore:ConnectBrowserAutomationStream",
          "bedrock-agentcore:GetBrowserSession", "bedrock-agentcore:UpdateBrowserStream", "bedrock-agentcore:ConnectBrowserLiveViewStream",
        ]
        Resource = aws_bedrockagentcore_browser.main.browser_arn
      },
      {
        Effect   = "Allow"
        Action   = "bedrock:ApplyGuardrail"
        Resource = [aws_bedrock_guardrail.main.guardrail_arn, "arn:aws:bedrock:ap-south-1:000000000000:guardrail/screen"]
      },
    ]
    error_message = "one browser (sessions, takeover and live view) and the two guardrails; nothing else"
  }
  assert {
    condition = alltrue([for k in ["MANDATE_BROWSER_ID", "MANDATE_GUARDRAIL_ID", "MANDATE_GUARDRAIL_VERSION", "MANDATE_SCREEN_GUARDRAIL_ID", "MANDATE_SCREEN_GUARDRAIL_VERSION"] :
    contains([for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name], k)])
    error_message = "the core's task definition carries the browser and both guardrails' ids"
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.browser_recordings.policy).Statement[0].Resource == "${aws_s3_bucket.recordings.arn}/recordings/*"
    error_message = "the browser may write recordings under its prefix only"
  }
}

run "only_the_dev_environment_of_this_repo_can_deploy" {
  command = apply

  assert {
    condition = jsondecode(aws_iam_role.deploy.assume_role_policy).Statement[0].Condition == {
      StringEquals = {
        "token.actions.githubusercontent.com:aud"              = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub"              = "repo:Shubham04-oss@218535561/mandate@1466076280:environment:dev"
        "token.actions.githubusercontent.com:job_workflow_ref" = "Shubham04-oss/mandate/.github/workflows/deploy.yml@refs/heads/main"
      }
    }
    error_message = "GitHub OIDC for main's deploy workflow in the dev environment of this repository only"
  }
  assert {
    condition = toset(flatten([
      for st in jsondecode(aws_iam_role_policy.deploy.policy).Statement : st.Action if st.Resource == "*"
    ])) == toset(["ecr:GetAuthorizationToken", "ecs:DescribeTaskDefinition", "ecs:RegisterTaskDefinition"])
    error_message = "only actions without resource-level permissions use a wildcard"
  }
  assert {
    condition = one([
      for st in jsondecode(aws_iam_role_policy.deploy.policy).Statement : st if contains(flatten([st.Action]), "iam:PassRole")
    ]).Condition == { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
    error_message = "the deploy role passes the task roles to ECS only"
  }
  assert {
    condition = toset(one([
      for st in jsondecode(aws_iam_role_policy.deploy.policy).Statement : st.Resource if contains(flatten([st.Action]), "iam:PassRole")
    ])) == toset(concat([for r in aws_iam_role.execution : r.arn], [aws_iam_role.core_task.arn]))
    error_message = "and only the task roles"
  }
}

run "an_existing_github_oidc_provider_is_reused_not_owned" {
  command = plan
  variables {
    github_oidc_provider_arn = "arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com"
  }
  assert {
    condition     = length(aws_iam_openid_connect_provider.github) == 0
    error_message = "with an existing provider ARN, this stack must not create or own one"
  }
  assert {
    condition     = jsondecode(aws_iam_role.deploy.assume_role_policy).Statement[0].Principal.Federated == "arn:aws:iam::000000000000:oidc-provider/token.actions.githubusercontent.com"
    error_message = "the deploy role must trust the given provider"
  }
}

run "alarms_cover_every_dlq_and_service_with_no_default_subscriber" {
  command = apply
  assert {
    condition     = keys(aws_cloudwatch_metric_alarm.dlq) == keys(aws_sqs_queue.dead_letter)
    error_message = "every dead-letter queue has an alarm"
  }
  assert {
    condition     = alltrue([for a in aws_cloudwatch_metric_alarm.service_down : a.treat_missing_data == "breaching"])
    error_message = "a service that reports nothing is down"
  }
  assert {
    condition     = keys(aws_cloudwatch_metric_alarm.consumer_stuck) == ["agent-resume", "member-request-notify"]
    error_message = "every consumer queue that is read has a stuck alarm; the unread posthog queue has none while telemetry is off"
  }
  assert {
    condition     = alltrue([for a in aws_cloudwatch_metric_alarm.consumer_stuck : a.metric_name == "ApproximateAgeOfOldestMessage"]) && aws_cloudwatch_metric_alarm.consumer_stuck["agent-resume"].threshold == 900
    error_message = "a stuck consumer with the default 5 receives is one whose oldest message is over 15 minutes old"
  }
  assert {
    condition     = length(aws_sns_topic_subscription.alarm_email) == 0
    error_message = "no subscription is created unless alarm_email is set"
  }
  assert {
    condition     = aws_cloudwatch_metric_alarm.db_free_storage.threshold == 20 * 0.15 * 1024 * 1024 * 1024
    error_message = "the storage alarm fires below 15% of the allocated 20 GB"
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.eve_stuck_workflow_runs.namespace == "Mandate"
      && aws_cloudwatch_metric_alarm.eve_stuck_workflow_runs.metric_name == "StuckWorkflowRuns"
      && aws_cloudwatch_metric_alarm.eve_stuck_workflow_runs.dimensions["Service"] == "eve"
      && aws_cloudwatch_metric_alarm.eve_stuck_workflow_runs.threshold == 0
      && aws_cloudwatch_metric_alarm.eve_stuck_workflow_runs.evaluation_periods == 2
      && aws_cloudwatch_metric_alarm.eve_stuck_workflow_runs.treat_missing_data == "notBreaching"
    )
    error_message = "eve's stuck workflow runs alarm reads the EMF metric eve prints (agents/agent/lib/stuck-runs.ts) and fires after two 5-minute periods above zero"
  }
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.events_untrusted.log_group_name == "/mandate-dev/core"
      && aws_cloudwatch_log_metric_filter.events_untrusted.pattern == "{ ($.fields.message = \"event quarantined\") && ($.fields.reason != \"stale\") }"
      && aws_cloudwatch_log_metric_filter.events_stale.pattern == "{ ($.fields.message = \"event quarantined\") && ($.fields.reason = \"stale\") }"
      && aws_cloudwatch_metric_alarm.events_untrusted.metric_name == "EventsQuarantinedUntrusted"
      && aws_cloudwatch_metric_alarm.events_untrusted.namespace == "Mandate"
      && aws_cloudwatch_metric_alarm.events_untrusted.comparison_operator == "GreaterThanOrEqualToThreshold"
      && aws_cloudwatch_metric_alarm.events_untrusted.threshold == 1 && aws_cloudwatch_metric_alarm.events_untrusted.period == 300
      && aws_cloudwatch_metric_alarm.events_stale.metric_name == "EventsQuarantinedStale"
      && aws_cloudwatch_metric_alarm.events_stale.threshold == 5 && aws_cloudwatch_metric_alarm.events_stale.period == 3600
    )
    error_message = "one untrusted quarantined event in 5 minutes alarms, and over 5 stale ones in an hour (core log lines, core/src/events/consume.rs)"
  }
  assert {
    condition = (
      aws_cloudwatch_log_metric_filter.outbox_lag.log_group_name == "/mandate-dev/core"
      && aws_cloudwatch_log_metric_filter.outbox_lag.pattern == "{ $.fields.message = \"outbox lag\" }"
      && one(aws_cloudwatch_log_metric_filter.outbox_lag.metric_transformation).value == "$.fields.oldest_unsent_seconds"
      && aws_cloudwatch_metric_alarm.outbox_lag.metric_name == "OutboxOldestUnsentSeconds"
      && aws_cloudwatch_metric_alarm.outbox_lag.statistic == "Maximum"
      && aws_cloudwatch_metric_alarm.outbox_lag.threshold == 300
      && aws_cloudwatch_metric_alarm.outbox_lag.period == 60 && aws_cloudwatch_metric_alarm.outbox_lag.datapoints_to_alarm == 5
      && aws_cloudwatch_metric_alarm.outbox_lag.treat_missing_data == "notBreaching"
    )
    error_message = "an event unsent for over 5 minutes, 5 minutes running, alarms (the core's outbox lag log line, core/src/events/run.rs)"
  }
  assert {
    condition     = strcontains(jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].healthCheck.command[3], "http://127.0.0.1:3000/eve/v1/health")
    error_message = "eve's health check probes its own health route"
  }
}

run "telemetry_is_off_by_default_and_changes_nothing" {
  command = apply

  assert {
    condition = (
      length(aws_ecs_service.collector) == 0 && length(aws_ecs_task_definition.collector) == 0
      && length(aws_security_group.collector) == 0 && length(aws_iam_role.collector_execution) == 0
      && length(aws_vpc_security_group_ingress_rule.collector) == 0 && length(aws_vpc_security_group_egress_rule.to_collector) == 0
      && !contains(keys(aws_service_discovery_service.this), "collector") && !contains(keys(aws_cloudwatch_log_group.this), "collector")
    )
    error_message = "with telemetry_enabled false there is no collector at all"
  }
  assert {
    condition = !anytrue([for td in [aws_ecs_task_definition.core, aws_ecs_task_definition.eve] : anytrue([
      for e in jsondecode(td.container_definitions)[0].environment : startswith(e.name, "OTEL_") || startswith(e.name, "POSTHOG_")
    ])])
    error_message = "no OTEL or PostHog env on the core or eve while telemetry is off"
  }
  assert {
    condition = !anytrue([for td in [aws_ecs_task_definition.core, aws_ecs_task_definition.eve] : contains(
      [for s in jsondecode(td.container_definitions)[0].secrets : s.valueFrom], aws_secretsmanager_secret.this["posthog-key"].arn
    )])
    error_message = "the PostHog key reaches no task while telemetry is off"
  }
  assert {
    condition = !anytrue([for t in ["core", "eve", "migrate"] : contains(flatten([
      for st in jsondecode(aws_iam_role_policy.execution[t].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
    ]), aws_secretsmanager_secret.this["posthog-key"].arn)])
    error_message = "no execution role can read the PostHog key while telemetry is off"
  }
  assert {
    condition = !anytrue([for td in [aws_ecs_task_definition.core, aws_ecs_task_definition.eve] : anytrue([
      for e in jsondecode(td.container_definitions)[0].environment : e.name == "MANDATE_DEBUG_ROUTES"
    ])])
    error_message = "the forced-error routes are off unless debug_routes is set"
  }
}

run "debug_routes_switches_on_the_forced_error_route_for_the_core_and_eve" {
  command = apply
  variables {
    debug_routes = true
  }

  assert {
    condition = alltrue([for td in [aws_ecs_task_definition.core, aws_ecs_task_definition.eve] : contains(
      jsondecode(td.container_definitions)[0].environment, { name = "MANDATE_DEBUG_ROUTES", value = "1" }
    )])
    error_message = "debug_routes sets MANDATE_DEBUG_ROUTES=1 on the core and eve"
  }
  assert {
    condition     = !contains(jsondecode(aws_ecs_task_definition.migrate.container_definitions)[0].environment, { name = "MANDATE_DEBUG_ROUTES", value = "1" })
    error_message = "the migrate task never mounts routes"
  }
}

run "the_collector_is_the_only_way_out_for_telemetry" {
  command = apply
  variables {
    telemetry_enabled = true
  }

  assert {
    condition     = keys(aws_cloudwatch_metric_alarm.consumer_stuck) == ["agent-resume", "member-request-notify", "posthog"]
    error_message = "with telemetry on, the posthog queue is read, so it gets a stuck alarm too"
  }
  assert {
    condition     = aws_cloudwatch_metric_alarm.consumer_stuck["posthog"].threshold == 50 * 60 + 300
    error_message = "the posthog alarm waits out its 50 retries (50 minutes) plus 5 before firing"
  }

  assert {
    condition = (
      toset([for r in aws_vpc_security_group_ingress_rule.collector : r.referenced_security_group_id]) == toset([aws_security_group.core.id, aws_security_group.eve.id])
      && alltrue([for r in aws_vpc_security_group_ingress_rule.collector : r.security_group_id == "sg-collector" && r.ip_protocol == "tcp" && r.from_port == 4318 && r.to_port == 4318 && r.cidr_ipv4 == null && r.cidr_ipv6 == null && r.prefix_list_id == null])
    )
    error_message = "the collector admits OTLP/HTTP on 4318 from the core and eve only, by security group"
  }
  assert {
    condition = length([
      for r in concat([aws_vpc_security_group_ingress_rule.core_from_eve, aws_vpc_security_group_ingress_rule.eve_from_core], values(aws_vpc_security_group_ingress_rule.db)) : r if r.security_group_id == "sg-collector"
    ]) == 0 && length(aws_security_group.collector[0].ingress) == 0
    error_message = "no other rule admits anything to the collector"
  }
  assert {
    condition = (
      aws_vpc_security_group_egress_rule.collector_https[0].security_group_id == "sg-collector"
      && aws_vpc_security_group_egress_rule.collector_https[0].cidr_ipv4 == "0.0.0.0/0"
      && aws_vpc_security_group_egress_rule.collector_https[0].from_port == 443 && aws_vpc_security_group_egress_rule.collector_https[0].to_port == 443
      && !contains([for r in aws_vpc_security_group_egress_rule.to_db : r.security_group_id], "sg-collector")
    )
    error_message = "the collector reaches HTTPS (PostHog) and not the database"
  }
  assert {
    condition = alltrue([for k, sg in { core = aws_security_group.core.id, eve = aws_security_group.eve.id } : (
      aws_vpc_security_group_egress_rule.to_collector[k].security_group_id == sg
      && aws_vpc_security_group_egress_rule.to_collector[k].referenced_security_group_id == "sg-collector"
      && aws_vpc_security_group_egress_rule.to_collector[k].from_port == 4318 && aws_vpc_security_group_egress_rule.to_collector[k].to_port == 4318
    )])
    error_message = "the core and eve reach the collector on 4318"
  }
  assert {
    condition = (
      aws_ecs_service.collector[0].desired_count == 1
      && aws_ecs_service.collector[0].network_configuration[0].assign_public_ip
      && toset(aws_ecs_service.collector[0].network_configuration[0].subnets) == toset(aws_subnet.public[*].id)
      && aws_ecs_service.collector[0].network_configuration[0].security_groups == toset(["sg-collector"])
      && one(aws_ecs_service.collector[0].service_registries).registry_arn == aws_service_discovery_service.this["collector"].arn
      && aws_service_discovery_service.this["collector"].name == "collector"
      && aws_ecs_task_definition.collector[0].cpu == "256" && aws_ecs_task_definition.collector[0].memory == "512"
    )
    error_message = "one small collector task in the public subnets, registered as collector.<ns>"
  }
  assert {
    condition = (
      can(regex("^docker\\.io/otel/opentelemetry-collector-contrib@sha256:[0-9a-f]{64}$", jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].image))
      && jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].user == "10001:10001"
      && jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].command == ["--config=env:OTELCOL_CONFIG"]
      && jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].portMappings == [{ containerPort = 4318, protocol = "tcp" }]
    )
    error_message = "the contrib collector, pinned by digest, non-root, config from the env, OTLP/HTTP port only"
  }
  assert {
    condition     = jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].secrets == [{ name = "POSTHOG_API_KEY", valueFrom = aws_secretsmanager_secret.this["posthog-key"].arn }]
    error_message = "the collector gets the PostHog key as a task secret, and nothing else"
  }
  assert {
    condition = toset(flatten([
      for st in jsondecode(aws_iam_role_policy.collector_execution[0].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
    ])) == toset([aws_secretsmanager_secret.this["posthog-key"].arn])
    error_message = "the collector's execution role reads only the PostHog key"
  }
  assert {
    condition     = !contains(one([for st in jsondecode(aws_iam_role_policy.deploy.policy).Statement : st.Resource if contains(flatten([st.Action]), "iam:PassRole")]), aws_iam_role.collector_execution[0].arn)
    error_message = "the deploy workflow cannot run anything as the collector"
  }
  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets, { name = "POSTHOG_API_KEY", valueFrom = aws_secretsmanager_secret.this["posthog-key"].arn })
      && contains(flatten([
        for st in jsondecode(aws_iam_role_policy.execution["core"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
      ]), aws_secretsmanager_secret.this["posthog-key"].arn)
    )
    error_message = "the core gets the PostHog key for product events"
  }
  assert {
    condition = (
      contains(jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].secrets, { name = "POSTHOG_API_KEY", valueFrom = aws_secretsmanager_secret.this["posthog-key"].arn })
      && contains(flatten([
        for st in jsondecode(aws_iam_role_policy.execution["eve"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
      ]), aws_secretsmanager_secret.this["posthog-key"].arn)
    )
    error_message = "eve gets the PostHog key for its errors and model calls (ORY-82)"
  }
  assert {
    condition = !contains(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["migrate"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
    ]), aws_secretsmanager_secret.this["posthog-key"].arn)
    error_message = "the migrate task never sees the PostHog key"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value if startswith(e.name, "OTEL_") || startswith(e.name, "POSTHOG_")
      } == {
      OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector.mandate-dev.internal:4318"
      OTEL_EXPORTER_OTLP_PROTOCOL = "http/protobuf"
      OTEL_SERVICE_NAME           = "mandate-core"
      POSTHOG_HOST                = "https://eu.i.posthog.com"
    }
    error_message = "the core exports to the collector as mandate-core and sends product events to PostHog EU"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : e.name => e.value if startswith(e.name, "OTEL_") || startswith(e.name, "POSTHOG_")
      } == {
      OTEL_EXPORTER_OTLP_ENDPOINT = "http://collector.mandate-dev.internal:4318"
      OTEL_EXPORTER_OTLP_PROTOCOL = "http/protobuf"
      OTEL_SERVICE_NAME           = "eve"
      POSTHOG_HOST                = "https://eu.i.posthog.com"
    }
    error_message = "eve exports to the collector as eve and sends its errors and model calls to PostHog EU"
  }
}

run "the_collector_config_lets_only_allowlisted_data_out" {
  command = apply
  variables {
    telemetry_enabled = true
  }

  assert {
    condition     = keys(yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).receivers) == ["otlp"]
    error_message = "one receiver: OTLP"
  }
  assert {
    condition     = yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).receivers.otlp.protocols == { http = { endpoint = "0.0.0.0:4318" } }
    error_message = "OTLP over HTTP on 4318 only, no gRPC"
  }
  assert {
    condition = yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).service.pipelines == {
      traces = { receivers = ["otlp"], processors = ["memory_limiter", "redaction", "transform", "batch"], exporters = ["otlp_http/posthog"] }
      logs   = { receivers = ["otlp"], processors = ["memory_limiter", "filter/warn", "redaction", "batch"], exporters = ["otlp_http/posthog"] }
    }
    error_message = "every pipeline redacts before it exports; logs below WARN are dropped; no sampling at 100%"
  }
  assert {
    condition     = yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors["filter/warn"].log_conditions == ["log.severity_number < SEVERITY_NUMBER_WARN"]
    error_message = "the logs pipeline keeps WARN and above only"
  }
  assert {
    condition = (
      yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.allow_all_keys == false
      && yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.ignored_keys == ["trace_id", "span_id"]
      && length(setintersection(toset(yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.allowed_keys), toset([
        "exception.message", "exception.stacktrace", "otel.status_description", "url.full", "url.path", "url.query",
        "db.statement", "db.query.text", "http.request.header.authorization", "user.email", "enduser.id", "client.address",
        "gen_ai.prompt", "gen_ai.completion",
      ]))) == 0
      && length(setsubtract(toset(["tenant.id", "agent.id", "conversation.id", "http.route", "http.request.method", "http.response.status_code", "otel.status_code", "error.type", "exception.type", "service.name"]),
      toset(yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.allowed_keys))) == 0
    )
    error_message = "an allowlist: ids, routes, codes and types pass; messages, stack traces, URLs, queries and user fields do not"
  }
  assert {
    # Fake look-alikes of each kind of secret; tofu's regex() is RE2 like the collector's Go regexp.
    condition = alltrue([for v in [
      "mail alice@example.com now", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "Bearer abc.def",
      "sk-xxxxxxxxxxxxxxxxxxxxxxxx", "sk_test_xxxxxxxxxxxxxxxxxxxx", "phc_xxxxxxxxxxxxxxxxxxxxxxxx", "AKIAIOSFODNN7EXAMPLE",
      "xoxb-xxxxxxxxxxxx", "-----BEGIN PRIVATE KEY-----", "0123456789abcdef0123456789abcdef0123456789abcdef",
      "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5", "your code is 123456", "from 203.0.113.7",
      ] : anytrue([for re in yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.blocked_values : can(regex(re, v))])
    ])
    error_message = "emails, tokens, keys, long hex/base64, 6-digit codes and IPs are masked"
  }
  assert {
    condition = alltrue([for re in yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.blocked_values : anytrue([for v in [
      "mail alice@example.com now", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "Bearer abc.def",
      "sk-xxxxxxxxxxxxxxxxxxxxxxxx", "sk_test_xxxxxxxxxxxxxxxxxxxx", "phc_xxxxxxxxxxxxxxxxxxxxxxxx", "AKIAIOSFODNN7EXAMPLE",
      "xoxb-xxxxxxxxxxxx", "-----BEGIN PRIVATE KEY-----", "0123456789abcdef0123456789abcdef0123456789abcdef",
      "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5", "your code is 123456", "from 203.0.113.7",
    ] : can(regex(re, v))])])
    error_message = "every blocked pattern compiles and masks at least one sample (an invalid RE2 pattern would match nothing)"
  }
  assert {
    condition = !anytrue([for v in [
      "GET /v1/conversations/{conversation}/approvals", "/v1/things/{id}", "acme", "mandate-core", "eve",
      "0b9d6c1e-3c2a-4f1e-9a7b-2d1f0e8c4b5a", "core/src/telemetry.rs", "approval.decided.v1", "0.33.1", "200", "dynamic/mandate-default",
      ] : anytrue([for re in yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.blocked_values : can(regex(re, v))])
    ])
    error_message = "routes, names, UUIDs, paths, versions and status codes are not masked"
  }
  assert {
    condition = (
      yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.transform.error_mode == "propagate"
      && yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.transform.trace_statements[0].statements[0] == "set(span.status.message, \"\")"
      && length(yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.transform.trace_statements[0].statements) == 1 + length(yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.blocked_values)
      && length(yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.transform.trace_statements[1].statements) == length(yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.redaction.blocked_values)
      && yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.transform.trace_statements[1].statements[0] == "replace_pattern(spanevent.name, \"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\\\.[A-Za-z]{2,}\", \"****\")"
    )
    error_message = "status messages are cleared; span and event names are masked with every blocked pattern; a failing statement drops the batch"
  }
  assert {
    condition = yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).exporters == {
      "otlp_http/posthog" = {
        traces_endpoint = "https://eu.i.posthog.com/i/v1/traces"
        logs_endpoint   = "https://eu.i.posthog.com/i/v1/logs"
        headers         = { Authorization = "Bearer $${env:POSTHOG_API_KEY}" }
      }
    }
    error_message = "one exporter: PostHog EU, the project key from the task secret (never in the config itself)"
  }
}

run "tail_sampling_keeps_errors_and_samples_the_rest" {
  command = apply
  variables {
    telemetry_enabled        = true
    telemetry_sample_percent = 25
  }

  assert {
    condition     = yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).service.pipelines.traces.processors == ["memory_limiter", "tail_sampling", "redaction", "transform", "batch"]
    error_message = "below 100% the traces pipeline samples first"
  }
  assert {
    condition = [for p in yamldecode(one([for e in jsondecode(aws_ecs_task_definition.collector[0].container_definitions)[0].environment : e.value if e.name == "OTELCOL_CONFIG"])).processors.tail_sampling.policies : p.type == "status_code" ? jsonencode(p.status_code) : jsonencode(p.probabilistic)] == [
      jsonencode({ status_codes = ["ERROR"] }), jsonencode({ sampling_percentage = 25 }),
    ]
    error_message = "every error trace is kept, and the given percentage of the rest"
  }
}

run "email_is_off_by_default_and_changes_nothing" {
  command = apply

  assert {
    condition = (
      length(aws_sesv2_configuration_set.main) == 0 && length(aws_sesv2_configuration_set_event_destination.feedback) == 0
      && length(aws_cloudwatch_event_rule.email_feedback) == 0 && length(aws_cloudwatch_event_target.email_feedback) == 0
      && length(aws_sqs_queue.email_feedback) == 0 && length(aws_sqs_queue.email_feedback_dead_letter) == 0
      && length(aws_sqs_queue_policy.email_feedback) == 0 && length(aws_iam_role_policy.core_email) == 0
      && length(aws_cloudwatch_metric_alarm.email_feedback_dlq) == 0
      && !contains(keys(aws_sqs_queue.consumer), "email") && !contains(keys(awscc_eventsv2_subscriber.consumer), "email")
    )
    error_message = "with email_enabled false there is no configuration set, feedback route, email consumer or SES permission"
  }
  assert {
    condition = !anytrue([
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name == "MANDATE_QUEUE_EMAIL" || startswith(e.name, "MANDATE_EMAIL_")
    ])
    error_message = "no email env on the core while email is off"
  }
}

run "the_core_sends_only_as_the_domain_through_its_configuration_set" {
  command = apply
  variables {
    email_enabled = true
  }

  assert {
    condition = (
      keys(aws_sqs_queue.consumer) == ["agent-resume", "email", "member-request-notify", "posthog"]
      && jsondecode(awscc_eventsv2_subscriber.consumer["email"].filter_configuration.filters[0].pattern) == { "aws:DetailType" = ["approval.requested.v1"] }
      && jsondecode(aws_sqs_queue.consumer["email"].redrive_policy).maxReceiveCount == 20
      && keys(aws_cloudwatch_metric_alarm.dlq) == ["agent-resume", "email", "member-request-notify", "posthog"]
    )
    error_message = "the email consumer takes approval.requested.v1, rides out about 20 minutes of SES outage, and its DLQ alarms"
  }
  assert {
    condition = (
      keys(aws_cloudwatch_metric_alarm.consumer_stuck) == ["agent-resume", "email", "email-feedback", "member-request-notify"]
      && aws_cloudwatch_metric_alarm.consumer_stuck["email"].threshold == 20 * 60 + 300
      && aws_cloudwatch_metric_alarm.consumer_stuck["email"].dimensions == tomap({ QueueName = "mandate-dev-email.fifo" })
      && aws_cloudwatch_metric_alarm.consumer_stuck["email-feedback"].threshold == 900
      && aws_cloudwatch_metric_alarm.consumer_stuck["email-feedback"].dimensions == tomap({ QueueName = "mandate-dev-email-feedback" })
    )
    error_message = "the email queue alarms once its 20 retries (20 minutes) plus 5 are over, and the feedback queue after 15 minutes"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value
      if e.name == "MANDATE_QUEUE_EMAIL" || startswith(e.name, "MANDATE_EMAIL_")
      } == {
      MANDATE_QUEUE_EMAIL             = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-email.fifo"
      MANDATE_EMAIL_CONFIGURATION_SET = "mandate-dev"
      MANDATE_EMAIL_FEEDBACK_QUEUE    = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-email-feedback"
    }
    error_message = "the core gets the email queue, the configuration set and the feedback queue"
  }
  assert {
    condition = (
      aws_sesv2_configuration_set.main[0].configuration_set_name == "mandate-dev"
      && aws_sesv2_configuration_set.main[0].delivery_options[0].tls_policy == "REQUIRE"
      && aws_sesv2_configuration_set.main[0].reputation_options[0].reputation_metrics_enabled
      && aws_sesv2_configuration_set.main[0].sending_options[0].sending_enabled
    )
    error_message = "the configuration set requires TLS, tracks reputation and sends"
  }
  assert {
    condition     = aws_sesv2_configuration_set.main[0].vdm_options[0].dashboard_options[0].engagement_metrics == "DISABLED"
    error_message = "no open or click tracking on our email, whatever the account's VDM setting"
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.core_email[0].policy).Statement == [
      {
        Effect   = "Allow"
        Action   = "ses:SendEmail"
        Resource = ["arn:aws:ses:ap-south-1:000000000000:identity/example.test", "arn:aws:ses:ap-south-1:000000000000:configuration-set/mandate-dev"]
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
        Resource = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email-feedback"
      },
    ]
    error_message = "the core sends as the domain identity through its configuration set only, and reads the feedback queue"
  }
  assert {
    condition     = contains(one([for st in jsondecode(aws_iam_role_policy.core_events.policy).Statement : st.Resource if contains(flatten([st.Action]), "sqs:ReceiveMessage")]), "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email.fifo")
    error_message = "the core reads the email consumer queue like every other consumer"
  }
  assert {
    condition = (
      aws_sesv2_configuration_set_event_destination.feedback[0].configuration_set_name == "mandate-dev"
      && aws_sesv2_configuration_set_event_destination.feedback[0].event_destination[0].enabled
      && aws_sesv2_configuration_set_event_destination.feedback[0].event_destination[0].matching_event_types == toset(["BOUNCE", "COMPLAINT"])
      && aws_sesv2_configuration_set_event_destination.feedback[0].event_destination[0].event_bridge_destination[0].event_bus_arn == "arn:aws:events:ap-south-1:000000000000:event-bus/default"
    )
    error_message = "bounces and complaints go to the default bus, the only one SES publishes to"
  }
  assert {
    condition = (
      aws_cloudwatch_event_rule.email_feedback[0].event_bus_name == "default"
      && jsondecode(aws_cloudwatch_event_rule.email_feedback[0].event_pattern) == {
        source        = ["aws.ses"]
        "detail-type" = ["Email Bounced", "Email Complaint Received"]
        detail        = { mail = { tags = { "ses:configuration-set" = ["mandate-dev"] } } }
      }
      && aws_cloudwatch_event_target.email_feedback[0].rule == aws_cloudwatch_event_rule.email_feedback[0].name
      && aws_cloudwatch_event_target.email_feedback[0].arn == "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email-feedback"
    )
    error_message = "the rule takes this configuration set's bounces and complaints to the feedback queue"
  }
  assert {
    condition = (
      aws_sqs_queue_policy.email_feedback[0].queue_url == aws_sqs_queue.email_feedback[0].id
      && jsondecode(aws_sqs_queue_policy.email_feedback[0].policy).Statement == [{
        Effect    = "Allow"
        Principal = { Service = "events.amazonaws.com" }
        Action    = "sqs:SendMessage"
        Resource  = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email-feedback"
        Condition = { ArnEquals = { "aws:SourceArn" = "arn:aws:events:ap-south-1:000000000000:rule/mandate-dev-email-feedback" } }
      }]
    )
    error_message = "only the feedback rule may send to the feedback queue"
  }
  assert {
    condition = (
      !endswith(aws_sqs_queue.email_feedback[0].name, ".fifo") && aws_sqs_queue.email_feedback[0].sqs_managed_sse_enabled
      && aws_sqs_queue.email_feedback[0].visibility_timeout_seconds == 60
      && jsondecode(aws_sqs_queue.email_feedback[0].redrive_policy) == { deadLetterTargetArn = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-email-feedback-dlq", maxReceiveCount = 5 }
      && aws_sqs_queue.email_feedback_dead_letter[0].sqs_managed_sse_enabled && aws_sqs_queue.email_feedback_dead_letter[0].message_retention_seconds == 1209600
      && aws_cloudwatch_metric_alarm.email_feedback_dlq[0].dimensions == tomap({ QueueName = "mandate-dev-email-feedback-dlq" })
    )
    error_message = "an encrypted standard feedback queue with its own two-week dead-letter queue, which alarms"
  }
}

run "channels_are_off_by_default_and_change_nothing" {
  command = apply

  assert {
    condition = (
      length(aws_iam_role_policy.core_channels) == 0
      && length(setintersection(toset(keys(aws_sqs_queue.consumer)), toset(["approval-notify", "card-update", "channel-cleanup"]))) == 0
      && length(setintersection(toset(keys(aws_sqs_queue.dead_letter)), toset(["approval-notify", "card-update", "channel-cleanup"]))) == 0
      && length(setintersection(toset(keys(awscc_eventsv2_subscriber.consumer)), toset(["approval-notify", "card-update", "channel-cleanup"]))) == 0
    )
    error_message = "with channels_enabled false there is no channel consumer, queue or alarm, and no credential-store permission"
  }
  assert {
    condition = !anytrue([for task, td in { core = aws_ecs_task_definition.core, eve = aws_ecs_task_definition.eve } : anytrue([
      for e in concat(jsondecode(td.container_definitions)[0].environment, jsondecode(td.container_definitions)[0].secrets) :
      can(regex("^MANDATE_(SLACK_|TWILIO_|WHATSAPP_|EVE_TWILIO_|DECISION_KEY|CHANNEL_PROXY_KEY|CREDENTIAL_|QUEUE_(APPROVAL_NOTIFY|CARD_UPDATE|CHANNEL_CLEANUP))", e.name))
      # The core's own private origin is the base of channel file URLs; eve's is always set (below).
      || (task == "core" && e.name == "MANDATE_CORE_PRIVATE_URL")
    ])])
    # eve's start check (agents/agent/lib/env.ts) passes without the proxy key and then runs no channel.
    error_message = "no channel env or channel secret on the core or eve while channels are off"
  }
  assert {
    condition = [
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : e.value if e.name == "MANDATE_CORE_PRIVATE_URL"
    ] == ["http://core.mandate-dev.internal:8080"]
    # Without it eve cannot report turns or renew their tokens: a late approval never runs (ORY-89).
    error_message = "eve gets the core's private URL (registry and renewal) with channels off"
  }
  assert {
    condition = !anytrue([for p in ["/private/v1/sessions/report", "/private/v1/assertions/renew", "/private/"] :
    can(regex(cloudflare_zero_trust_tunnel_cloudflared_config.api.config.ingress[0].path, p))])
    error_message = "the tunnel never admits the registry or renewal with channels off"
  }
  assert {
    condition = length(setintersection(toset(flatten([
      for t in ["core", "eve", "migrate"] : [
        for st in jsondecode(aws_iam_role_policy.execution[t].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
      ]
      ])), toset([
      for k in ["core/slack-client-secret", "core/slack-signing-secret", "core/decision-key", "core/twilio-auth-token", "channel-proxy-key", "twilio-resign-key"] :
      aws_secretsmanager_secret.this[k].arn
    ]))) == 0
    error_message = "no execution role can read a channel secret while channels are off, so an empty one never blocks a start"
  }
}

run "channels_add_three_consumers_each_with_a_queue_a_dlq_and_both_alarms" {
  command = apply
  variables {
    channels_enabled = true
    slack_client_id  = "1234567890.1234567890"
  }

  assert {
    condition     = keys(aws_sqs_queue.consumer) == ["agent-resume", "approval-notify", "card-update", "channel-cleanup", "member-request-notify", "posthog"]
    error_message = "channels add exactly approval-notify, card-update and channel-cleanup (docs/channels.md 10.3)"
  }
  assert {
    condition = {
      for k in ["approval-notify", "card-update", "channel-cleanup"] : k => [aws_sqs_queue.consumer[k].name, aws_sqs_queue.dead_letter[k].name]
      } == {
      "approval-notify" = ["mandate-dev-approval-notify.fifo", "mandate-dev-approval-notify-dlq.fifo"]
      "card-update"     = ["mandate-dev-card-update.fifo", "mandate-dev-card-update-dlq.fifo"]
      "channel-cleanup" = ["mandate-dev-channel-cleanup.fifo", "mandate-dev-channel-cleanup-dlq.fifo"]
    }
    error_message = "each channel consumer has mandate-<env>-<name>.fifo and its -dlq.fifo"
  }
  assert {
    condition = alltrue([for k in ["approval-notify", "card-update", "channel-cleanup"] :
      aws_sqs_queue.consumer[k].fifo_queue && aws_sqs_queue.consumer[k].sqs_managed_sse_enabled && !aws_sqs_queue.consumer[k].content_based_deduplication
      && aws_sqs_queue.dead_letter[k].fifo_queue && aws_sqs_queue.dead_letter[k].sqs_managed_sse_enabled
      && jsondecode(aws_sqs_queue.consumer[k].redrive_policy) == { deadLetterTargetArn = aws_sqs_queue.dead_letter[k].arn, maxReceiveCount = 20 }
    ])
    error_message = "encrypted FIFO queues deduplicated by event id, 20 receives (about 20 minutes of a Slack or Twilio outage), then their own dead-letter queue"
  }
  assert {
    condition = {
      for k in ["approval-notify", "card-update", "channel-cleanup"] : k => jsondecode(awscc_eventsv2_subscriber.consumer[k].filter_configuration.filters[0].pattern)
      if awscc_eventsv2_subscriber.consumer[k].filter_configuration.filters[0].scope == "SYSTEM_METADATA" && awscc_eventsv2_subscriber.consumer[k].type == "FIFO"
      } == {
      "approval-notify" = { "aws:DetailType" = ["approval.requested.v1"] }
      "card-update"     = { "aws:DetailType" = ["approval.decided.v1", "approval.expired.v1"] }
      "channel-cleanup" = { "aws:DetailType" = ["channel.removed.v1"] }
    }
    error_message = "each channel consumer takes exactly its types of 10.3, matched on the trusted detail type"
  }
  assert {
    condition = alltrue([for k in ["approval-notify", "card-update", "channel-cleanup"] :
      awscc_eventsv2_subscriber.consumer[k].invoke_configuration.target_arn == aws_sqs_queue.consumer[k].arn
      && awscc_eventsv2_subscriber.consumer[k].on_failure_configuration.arn == aws_sqs_queue.dead_letter[k].arn
    ])
    error_message = "each subscriber delivers to its own queue and fails over to its own dead-letter queue"
  }
  assert {
    condition = {
      for k in ["approval-notify", "card-update", "channel-cleanup"] : k => [aws_cloudwatch_metric_alarm.dlq[k].alarm_name, aws_cloudwatch_metric_alarm.dlq[k].dimensions["QueueName"]]
      } == {
      "approval-notify" = ["mandate-dev-approval-notify-dlq-not-empty", "mandate-dev-approval-notify-dlq.fifo"]
      "card-update"     = ["mandate-dev-card-update-dlq-not-empty", "mandate-dev-card-update-dlq.fifo"]
      "channel-cleanup" = ["mandate-dev-channel-cleanup-dlq-not-empty", "mandate-dev-channel-cleanup-dlq.fifo"]
    }
    error_message = "every channel dead-letter queue alarms"
  }
  assert {
    condition = keys(aws_cloudwatch_metric_alarm.consumer_stuck) == ["agent-resume", "approval-notify", "card-update", "channel-cleanup", "member-request-notify"] && {
      for k in ["approval-notify", "card-update", "channel-cleanup"] : k => [aws_cloudwatch_metric_alarm.consumer_stuck[k].alarm_name, aws_cloudwatch_metric_alarm.consumer_stuck[k].threshold]
      } == {
      "approval-notify" = ["mandate-dev-approval-notify-consumer-stuck", 1500]
      "card-update"     = ["mandate-dev-card-update-consumer-stuck", 1500]
      "channel-cleanup" = ["mandate-dev-channel-cleanup-consumer-stuck", 1500]
    } && aws_cloudwatch_metric_alarm.consumer_stuck["agent-resume"].threshold == 900
    error_message = "each channel queue alarms as stuck after its 20 retries plus 5 minutes (1500 s); agent-resume stays at 900 s"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value if startswith(e.name, "MANDATE_QUEUE_")
      } == {
      MANDATE_QUEUE_AGENT_RESUME          = aws_sqs_queue.consumer["agent-resume"].url
      MANDATE_QUEUE_POSTHOG               = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-posthog.fifo"
      MANDATE_QUEUE_MEMBER_REQUEST_NOTIFY = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-member-request-notify.fifo"
      MANDATE_QUEUE_APPROVAL_NOTIFY       = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-approval-notify.fifo"
      MANDATE_QUEUE_CARD_UPDATE           = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-card-update.fifo"
      MANDATE_QUEUE_CHANNEL_CLEANUP       = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-channel-cleanup.fifo"
    }
    error_message = "the core gets MANDATE_QUEUE_<NAME> for each channel consumer"
  }
  assert {
    condition = toset(one([for st in jsondecode(aws_iam_role_policy.core_events.policy).Statement : st.Resource if contains(flatten([st.Action]), "sqs:ReceiveMessage")])) == toset([
      aws_sqs_queue.consumer["agent-resume"].arn,
      "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-posthog.fifo",
      "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-approval-notify.fifo",
      "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-card-update.fifo",
      "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-channel-cleanup.fifo",
      "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-member-request-notify.fifo",
    ])
    error_message = "the core reads the channel consumer queues, and never their dead-letter queues"
  }
  assert {
    condition = toset(jsondecode(aws_iam_role_policy.subscriber.policy).Statement[0].Resource) == toset(concat(
      values(aws_sqs_queue.consumer)[*].arn, values(aws_sqs_queue.dead_letter)[*].arn
    )) && contains(jsondecode(aws_iam_role_policy.subscriber.policy).Statement[0].Resource, "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-card-update-dlq.fifo")
    error_message = "EventBridge may deliver to the channel queues and their dead-letter queues"
  }
}

run "channel_secrets_reach_only_the_tasks_that_read_them" {
  command = apply
  variables {
    channels_enabled = true
    slack_client_id  = "1234567890.1234567890"
  }

  assert {
    condition = {
      for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.name => s.valueFrom
      } == {
      DATABASE_URL                      = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/database-url"
      WORKOS_API_KEY                    = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/workos-api-key"
      WORKOS_CLIENT_ID                  = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/workos-client-id"
      MANDATE_ASSERTION_PRIVATE_KEY_PEM = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/assertion-private-key"
      MANDATE_EVENT_SIGNING_KEY_PEM     = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/event-signing-key"
      MANDATE_EVENT_PUBLIC_KEY_PEM      = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/event-public-key"
      MANDATE_SLACK_CLIENT_SECRET       = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/slack-client-secret"
      MANDATE_SLACK_SIGNING_SECRET      = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/slack-signing-secret"
      MANDATE_DECISION_KEY              = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/decision-key"
      MANDATE_CHANNEL_PROXY_KEY         = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/channel-proxy-key"
    }
    error_message = "the core gets the Slack secrets, the decision key and the proxy key; Twilio's stay off without an account SID"
  }
  assert {
    condition = {
      for s in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].secrets : s.name => s.valueFrom
      } == {
      WORKFLOW_POSTGRES_URL        = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/eve/database-url"
      MANDATE_AI_GATEWAY_KEY       = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/eve/ai-gateway-key"
      MANDATE_ASSERTION_PUBLIC_KEY = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/eve/assertion-public-key"
      MANDATE_CHANNEL_PROXY_KEY    = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/channel-proxy-key"
    }
    error_message = "eve gets the proxy key and no provider secret: no Slack secret, no decision key"
  }
  assert {
    condition = toset(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["eve"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
      ])) == toset(concat([for k, s in aws_secretsmanager_secret.this : s.arn if startswith(k, "eve/")], [
      "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/channel-proxy-key",
    ]))
    error_message = "eve's execution role can read only eve's secrets and the proxy key"
  }
  assert {
    condition = toset(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["core"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
      ])) == toset(concat(values({ for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.name => s.valueFrom }), [
      "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/cloudflared/tunnel-token",
    ]))
    error_message = "the core's execution role reads exactly the secrets its containers take"
  }
  assert {
    condition = toset(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["migrate"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
    ])) == toset([one(aws_db_instance.main.master_user_secret[*].secret_arn)])
    error_message = "the migrate task still reads only the RDS-managed master secret"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value
      if contains(["MANDATE_SLACK_CLIENT_ID", "MANDATE_CREDENTIAL_PREFIX", "MANDATE_CREDENTIAL_KMS_KEY", "MANDATE_EVE_URL"], e.name) || startswith(e.name, "MANDATE_TWILIO_")
      } == {
      MANDATE_SLACK_CLIENT_ID    = "1234567890.1234567890"
      MANDATE_CREDENTIAL_PREFIX  = "mandate-dev/channels/"
      MANDATE_CREDENTIAL_KMS_KEY = "arn:aws:kms:ap-south-1:000000000000:key/mock"
      MANDATE_EVE_URL            = "http://eve.mandate-dev.internal:3000"
    }
    error_message = "the core gets Slack's client id, the credential store's prefix and key, and eve's private URL; no Twilio env"
  }
  assert {
    condition = (
      [for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.value if e.name == "MANDATE_CORE_PRIVATE_URL"] == ["http://core.mandate-dev.internal:8080"]
      && [for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : e.value if e.name == "MANDATE_CORE_PRIVATE_URL"] == ["http://core.mandate-dev.internal:8080"]
      && startswith([for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : e.value if e.name == "MANDATE_CORE_MCP_URL"][0], "http://core.mandate-dev.internal:8080/")
    )
    error_message = "the core gets its own private origin, the one eve reaches it at (as for MCP), as the base of the file and upload URLs it hands eve"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : e.name => e.value
      if startswith(e.name, "MANDATE_CORE_") || startswith(e.name, "MANDATE_TWILIO_") || startswith(e.name, "MANDATE_SLACK_")
      } == {
      MANDATE_CORE_MCP_URL     = "http://core.mandate-dev.internal:8080/mcp"
      MANDATE_CORE_PRIVATE_URL = "http://core.mandate-dev.internal:8080"
    }
    error_message = "eve gets the core's private base URL (for /private/v1/*) and nothing of Slack's"
  }
}

run "twilio_is_wired_only_with_its_account_sid" {
  command = apply
  variables {
    channels_enabled = true
    slack_client_id  = "1234567890.1234567890"
    # Fake sids built at test time, so no committed text looks like a real one.
    twilio_account_sid       = format("AC%032d", 0)
    whatsapp_from            = "whatsapp:+15550000000"
    twilio_approval_template = format("HX%032d", 0)
  }

  assert {
    condition = length([
      for e in concat(jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment, jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].secrets) :
      e if contains(["MANDATE_CORE_PRIVATE_URL", "MANDATE_CHANNEL_PROXY_KEY"], e.name)
    ]) == 2
    error_message = "eve's Twilio channels need the core's private URL and the proxy key (agents/agent/lib/env.ts)"
  }

  assert {
    condition = {
      for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.name => s.valueFrom if startswith(s.name, "MANDATE_TWILIO_")
      } == {
      MANDATE_TWILIO_AUTH_TOKEN = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/twilio-auth-token"
      MANDATE_TWILIO_RESIGN_KEY = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/twilio-resign-key"
    }
    error_message = "the core gets Twilio's auth token and the re-signing key"
  }
  assert {
    condition = {
      for s in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].secrets : s.name => s.valueFrom if startswith(s.name, "MANDATE_TWILIO_")
      } == {
      MANDATE_TWILIO_RESIGN_KEY = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/twilio-resign-key"
    }
    error_message = "eve gets only the re-signing key, never Twilio's auth token"
  }
  assert {
    condition = !contains(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["eve"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
    ]), "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/core/twilio-auth-token")
    error_message = "eve's execution role cannot read Twilio's auth token"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value
      if startswith(e.name, "MANDATE_TWILIO_") || startswith(e.name, "MANDATE_WHATSAPP_") || startswith(e.name, "MANDATE_EVE_TWILIO_")
      } == {
      MANDATE_TWILIO_ACCOUNT_SID       = format("AC%032d", 0)
      MANDATE_WHATSAPP_FROM            = "whatsapp:+15550000000"
      MANDATE_TWILIO_APPROVAL_TEMPLATE = format("HX%032d", 0)
      MANDATE_EVE_TWILIO_WEBHOOK_URL   = "http://eve.mandate-dev.internal:3000/eve/v1/whatsapp/messages"
    }
    error_message = "the core gets the Twilio account, sender, template and the URL it re-signs over"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : e.name => e.value
      if startswith(e.name, "MANDATE_TWILIO_") || startswith(e.name, "MANDATE_WHATSAPP_") || startswith(e.name, "MANDATE_EVE_TWILIO_")
      } == {
      MANDATE_TWILIO_ACCOUNT_SID     = format("AC%032d", 0)
      MANDATE_WHATSAPP_FROM          = "whatsapp:+15550000000"
      MANDATE_EVE_TWILIO_WEBHOOK_URL = "http://eve.mandate-dev.internal:3000/eve/v1/whatsapp/messages"
    }
    error_message = "eve gets the account, sender and webhook URL its Twilio channel verifies against"
  }
}

run "the_core_keeps_provider_tokens_under_its_prefix_and_key_only" {
  command = apply
  variables {
    channels_enabled = true
    slack_client_id  = "1234567890.1234567890"
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.core_channels[0].policy).Statement == [
      {
        Effect    = "Allow"
        Action    = "secretsmanager:CreateSecret"
        Resource  = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/channels/*"
        Condition = { StringEquals = { "secretsmanager:KmsKeyArn" = "arn:aws:kms:ap-south-1:000000000000:key/mock" } }
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:PutSecretValue", "secretsmanager:GetSecretValue", "secretsmanager:DeleteSecret"]
        Resource = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/channels/*"
      },
      {
        Effect   = "Allow"
        Action   = ["kms:GenerateDataKey", "kms:Decrypt"]
        Resource = "arn:aws:kms:ap-south-1:000000000000:key/mock"
        Condition = {
          StringEquals = { "kms:ViaService" = "secretsmanager.ap-south-1.amazonaws.com" }
          StringLike   = { "kms:EncryptionContext:SecretARN" = "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/channels/*" }
        }
      },
    ]
    error_message = "the core creates, writes, reads and deletes secrets under mandate-dev/channels/ only, under the environment's key only"
  }
  assert {
    condition     = aws_iam_role_policy.core_channels[0].role == aws_iam_role.core_task.name
    error_message = "the task role holds it, not an execution role (tokens are read at runtime, per installation)"
  }
  assert {
    condition = !anytrue([for p in [aws_iam_role_policy.core_events, aws_iam_role_policy.core_channels[0]] : anytrue([
      for st in jsondecode(p.policy).Statement : anytrue([for a in flatten([st.Action]) : startswith(a, "secretsmanager:")]) && st.Resource != "arn:aws:secretsmanager:ap-south-1:000000000000:secret:mandate-dev/channels/*"
    ])])
    error_message = "no other task-role statement reaches Secrets Manager: the boot secrets stay execution-role only"
  }
}

run "channels_need_the_slack_client_id" {
  command = plan
  variables {
    channels_enabled = true
  }
  expect_failures = [aws_iam_role_policy.core_channels]
}

# A partial Twilio config would crash-loop the core and eve, so the plan refuses it.
run "twilio_needs_a_whatsapp_sender" {
  command = plan
  variables {
    channels_enabled         = true
    slack_client_id          = "1234567890.1234567890"
    twilio_account_sid       = format("AC%032d", 0)
    twilio_approval_template = format("HX%032d", 0)
  }
  expect_failures = [aws_iam_role_policy.core_channels]
}

run "twilio_needs_the_sender_as_whatsapp_e164" {
  command = plan
  variables {
    channels_enabled         = true
    slack_client_id          = "1234567890.1234567890"
    twilio_account_sid       = format("AC%032d", 0)
    whatsapp_from            = "+15550000000"
    twilio_approval_template = format("HX%032d", 0)
  }
  expect_failures = [aws_iam_role_policy.core_channels]
}

run "twilio_needs_the_approval_template" {
  command = plan
  variables {
    channels_enabled   = true
    slack_client_id    = "1234567890.1234567890"
    twilio_account_sid = format("AC%032d", 0)
    whatsapp_from      = "whatsapp:+15550000000"
  }
  expect_failures = [aws_iam_role_policy.core_channels]
}

run "eve_reaches_the_private_routes_and_the_tunnel_never_does" {
  command = apply
  variables {
    channels_enabled = true
    slack_client_id  = "1234567890.1234567890"
  }

  assert {
    condition = (
      aws_vpc_security_group_egress_rule.eve_to_core.referenced_security_group_id == aws_security_group.core.id
      && aws_vpc_security_group_egress_rule.eve_to_core.from_port == 8080 && aws_vpc_security_group_egress_rule.eve_to_core.to_port == 8080
      && aws_vpc_security_group_ingress_rule.core_from_eve.referenced_security_group_id == aws_security_group.eve.id
      && aws_vpc_security_group_ingress_rule.core_from_eve.from_port == 8080 && aws_vpc_security_group_ingress_rule.core_from_eve.to_port == 8080
      && jsondecode(aws_ecs_task_definition.core.container_definitions)[0].portMappings == [{ containerPort = 8080, protocol = "tcp" }]
    )
    error_message = "eve reaches the core's :8080, where /private/v1/* is served, over the private network"
  }
  assert {
    # cloudflared and tofu's regex() are both Go RE2, so this is the match the tunnel makes.
    condition = alltrue([for p in [
      "/v1/channels/slack/events", "/v1/channels/slack/interactions", "/v1/channels/twilio/messages",
      "/v1/channels/slack/install/callback", "/healthz",
    ] : can(regex(cloudflare_zero_trust_tunnel_cloudflared_config.api.config.ingress[0].path, p))])
    error_message = "the provider webhooks and the web API stay public"
  }
  assert {
    condition = !anytrue([for p in [
      "/private/v1/sessions/report", "/private/v1/assertions/renew", "/private/v1/channels/slack/api/chat.postMessage",
      "/private/v1/channels/slack/files/T1/F1/a.png", "/private/v1/channels/slack/uploads/u1",
      "/private/v1/channels/twilio/api/2010-04-01/Accounts", "/private/", "/private/v1/", "//private/v1/x",
      "/mcp", "/eve/v1/slack", "/mandate/v1/sessions", "/x/v1/y", "/healthz/private/v1/x",
    ] : can(regex(cloudflare_zero_trust_tunnel_cloudflared_config.api.config.ingress[0].path, p))])
    error_message = "the tunnel never admits /private/*, /mcp or eve's routes"
  }
  assert {
    condition = (
      length(cloudflare_zero_trust_tunnel_cloudflared_config.api.config.ingress) == 2
      && cloudflare_zero_trust_tunnel_cloudflared_config.api.config.ingress[1].service == "http_status:404"
      && cloudflare_zero_trust_tunnel_cloudflared_config.api.config.ingress[1].path == null
    )
    error_message = "one forwarding rule; everything else is a 404 at Cloudflare"
  }
}

run "agent_tools_are_off_by_default_and_change_nothing" {
  command = apply

  assert {
    condition = (
      length(aws_bedrockagentcore_memory.main) == 0 && length(aws_iam_role_policy.core_memory) == 0
      && length(aws_iam_role_policy.core_web_search) == 0
      && length(aws_bedrockagentcore_code_interpreter.main) == 0 && length(aws_iam_role_policy.core_code) == 0
      && length(aws_scheduler_schedule_group.main) == 0 && length(aws_iam_role.scheduler) == 0
      && length(aws_iam_role_policy.scheduler) == 0 && length(aws_iam_role_policy.core_schedules) == 0
      && length(aws_sqs_queue.schedule_fire) == 0 && length(aws_sqs_queue.schedule_fire_dead_letter) == 0
      && length(aws_sqs_queue.schedule_deliver_dead_letter) == 0 && length(aws_sqs_queue_policy.schedule_fire) == 0
      && length(aws_cloudwatch_metric_alarm.schedule_dlq) == 0 && !contains(keys(aws_cloudwatch_metric_alarm.consumer_stuck), "schedule-fire")
      && length(setintersection(toset(keys(aws_sqs_queue.consumer)), toset(["memory-purge", "memory-learn", "schedule-sync", "schedule-run", "trigger-run", "helper-run", "agent-thread"]))) == 0
      && length(setintersection(toset(keys(awscc_eventsv2_subscriber.consumer)), toset(["memory-purge", "memory-learn", "schedule-sync", "schedule-run", "trigger-run", "helper-run", "agent-thread"]))) == 0
    )
    error_message = "with memory, web search, the code sandbox and schedules off there is no memory, interpreter, scheduler, fire queue, tool consumer or tool permission"
  }
  assert {
    condition = !anytrue([
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment :
      can(regex("^MANDATE_(MEMORY_|WEB_SEARCH_|CODE_|SCHEDULE_|AI_GATEWAY_|MODEL_|QUEUE_(MEMORY_PURGE|MEMORY_LEARN|SCHEDULE_SYNC|SCHEDULE_RUN)$)", e.name))
    ])
    error_message = "no memory, search, code, schedule or model env on the core while they are off, so the core lists none of their tools"
  }
}

run "member_requests_are_always_wired" {
  command = apply

  assert {
    condition = jsondecode(awscc_eventsv2_subscriber.consumer["member-request-notify"].filter_configuration.filters[0].pattern) == { "aws:DetailType" = [
      "member_request.created.v1", "member_request.delegated.v1", "member_request.held.v1",
      "member_request.answered.v1", "member_request.declined.v1", "member_request.expired.v1",
      "member_request.cancelled.v1",
    ] } && awscc_eventsv2_subscriber.consumer["member-request-notify"].filter_configuration.filters[0].scope == "SYSTEM_METADATA"
    error_message = "member-request-notify takes every member_request type of docs/tools.md 9, matched on the trusted detail type"
  }
  assert {
    condition = (
      aws_sqs_queue.consumer["member-request-notify"].name == "mandate-dev-member-request-notify.fifo"
      && jsondecode(aws_sqs_queue.consumer["member-request-notify"].redrive_policy) == { deadLetterTargetArn = aws_sqs_queue.dead_letter["member-request-notify"].arn, maxReceiveCount = 20 }
      && aws_cloudwatch_metric_alarm.consumer_stuck["member-request-notify"].threshold == 1500
      && aws_cloudwatch_metric_alarm.dlq["member-request-notify"].dimensions["QueueName"] == "mandate-dev-member-request-notify-dlq.fifo"
    )
    error_message = "member-request-notify keeps 20 receives (Slack and SES are outside), alarms stuck after 1500 s, and its DLQ alarms"
  }
}

run "the_screen_guardrail_screens_prompt_attacks_only" {
  command = apply

  assert {
    condition     = [for f in aws_bedrock_guardrail.screen.content_policy_config[0].filters_config : [f.type, f.input_strength, f.output_strength]] == [["PROMPT_ATTACK", "HIGH", "NONE"]]
    error_message = "the injection screen is the PROMPT_ATTACK filter alone, at HIGH on input (docs/tools.md 3.5)"
  }
  assert {
    condition = (
      length(aws_bedrock_guardrail.screen.sensitive_information_policy_config) == 0 && length(aws_bedrock_guardrail.screen.topic_policy_config) == 0
      && aws_bedrock_guardrail.screen.name == "mandate-dev-screen"
    )
    error_message = "the screen is its own guardrail, separate from the output guard"
  }
}

run "memory_is_one_encrypted_resource_only_the_core_reaches" {
  command = apply
  variables {
    memory_enabled = true
  }

  assert {
    condition = (
      aws_bedrockagentcore_memory.main[0].name == "mandate_dev" && aws_bedrockagentcore_memory.main[0].encryption_key_arn == aws_kms_key.main.arn
      && aws_bedrockagentcore_memory.main[0].memory_execution_role_arn == null && length(aws_bedrockagentcore_memory.main[0].indexed_key) == 0
    )
    error_message = "one memory under the environment's key, with no execution role, so no strategy extracts anything the core did not screen"
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.core_memory[0].policy).Statement == [
      {
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:BatchCreateMemoryRecords", "bedrock-agentcore:RetrieveMemoryRecords", "bedrock-agentcore:ListMemoryRecords",
          "bedrock-agentcore:GetMemoryRecord", "bedrock-agentcore:DeleteMemoryRecord",
        ]
        Resource = "arn:aws:bedrock-agentcore:ap-south-1:000000000000:memory/mandate_dev-mock"
      },
      {
        Effect    = "Allow"
        Action    = ["kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
        Resource  = aws_kms_key.main.arn
        Condition = { StringEquals = { "kms:ViaService" = "bedrock-agentcore.ap-south-1.amazonaws.com" } }
      },
    ]
    error_message = "the core reads and writes records of this memory only (no CreateEvent, no control plane), and the key only through AgentCore"
  }
  assert {
    condition     = aws_iam_role_policy.core_memory[0].role == aws_iam_role.core_task.name
    error_message = "memory permissions belong to the core's task role; eve never touches AgentCore Memory"
  }
  assert {
    condition     = jsondecode(awscc_eventsv2_subscriber.consumer["memory-purge"].filter_configuration.filters[0].pattern) == { "aws:DetailType" = ["memory.removed.v1", "member.removed.v1"] }
    error_message = "memory-purge takes memory.removed.v1 and member.removed.v1"
  }
  assert {
    condition = (
      jsondecode(aws_sqs_queue.consumer["memory-purge"].redrive_policy) == { deadLetterTargetArn = aws_sqs_queue.dead_letter["memory-purge"].arn, maxReceiveCount = 20 }
      && aws_cloudwatch_metric_alarm.consumer_stuck["memory-purge"].threshold == 1500 && contains(keys(aws_cloudwatch_metric_alarm.dlq), "memory-purge")
    )
    error_message = "memory-purge keeps 20 receives, alarms stuck after 1500 s, and its DLQ alarms"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value if contains(["MANDATE_MEMORY_ID", "MANDATE_QUEUE_MEMORY_PURGE"], e.name)
      } == {
      MANDATE_MEMORY_ID          = "mandate_dev-mock"
      MANDATE_QUEUE_MEMORY_PURGE = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-memory-purge.fifo"
    }
    error_message = "the core gets the memory id and the memory-purge queue"
  }
  assert {
    condition     = contains(one([for st in jsondecode(aws_iam_role_policy.core_events.policy).Statement : st.Resource if contains(flatten([st.Action]), "sqs:ReceiveMessage")]), "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-memory-purge.fifo")
    error_message = "the core reads the memory-purge queue"
  }
  assert {
    condition = (
      !contains(keys(aws_sqs_queue.consumer), "memory-learn")
      && !anytrue([for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : can(regex("^MANDATE_(AI_GATEWAY_|MODEL_|QUEUE_MEMORY_LEARN$)", e.name))])
      && !contains([for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.name], "MANDATE_AI_GATEWAY_KEY")
    )
    error_message = "memory alone learns nothing: no memory-learn consumer, no model env and no gateway key on the core"
  }
}

run "memory_learning_gives_the_core_a_queue_and_eves_gateway" {
  command = apply
  variables {
    memory_enabled          = true
    memory_learning_enabled = true
  }

  assert {
    condition = (
      jsondecode(awscc_eventsv2_subscriber.consumer["memory-learn"].filter_configuration.filters[0].pattern) == { "aws:DetailType" = ["memory.learn_requested.v1"] }
      && awscc_eventsv2_subscriber.consumer["memory-learn"].filter_configuration.filters[0].scope == "SYSTEM_METADATA"
    )
    error_message = "memory-learn takes memory.learn_requested.v1 alone, matched on the trusted detail type"
  }
  assert {
    condition = (
      jsondecode(aws_sqs_queue.consumer["memory-learn"].redrive_policy) == { deadLetterTargetArn = aws_sqs_queue.dead_letter["memory-learn"].arn, maxReceiveCount = 20 }
      && aws_sqs_queue.consumer["memory-learn"].visibility_timeout_seconds == 180
      && aws_cloudwatch_metric_alarm.consumer_stuck["memory-learn"].threshold == 3900 && contains(keys(aws_cloudwatch_metric_alarm.dlq), "memory-learn")
      && aws_sqs_queue.consumer["memory-purge"].visibility_timeout_seconds == 60
    )
    error_message = "memory-learn keeps 20 receives of 180 s each (a pass outlasts the model's 60 s), alarms stuck after 3900 s, and its DLQ alarms"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value if can(regex("^MANDATE_(AI_GATEWAY_|MODEL_|QUEUE_MEMORY_LEARN$)", e.name))
      } == {
      MANDATE_QUEUE_MEMORY_LEARN = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-memory-learn.fifo"
      MANDATE_AI_GATEWAY_URL     = var.ai_gateway_url
      MANDATE_MODEL_DEFAULT      = var.model_default
      MANDATE_MODEL_FAST         = var.model_tiers.fast
    }
    error_message = "the core gets the memory-learn queue and eve's gateway and models"
  }
  assert {
    condition = [
      for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.valueFrom if s.name == "MANDATE_AI_GATEWAY_KEY"
    ] == [aws_secretsmanager_secret.this["eve/ai-gateway-key"].arn]
    error_message = "the core reads eve's gateway key, the one secret it shares for learning"
  }
  assert {
    condition = contains(flatten([
      for st in jsondecode(aws_iam_role_policy.execution["core"].policy).Statement : st.Resource if contains(flatten([st.Action]), "secretsmanager:GetSecretValue")
    ]), aws_secretsmanager_secret.this["eve/ai-gateway-key"].arn)
    error_message = "the core's execution role may read the gateway key"
  }
  assert {
    condition     = contains(one([for st in jsondecode(aws_iam_role_policy.core_events.policy).Statement : st.Resource if contains(flatten([st.Action]), "sqs:ReceiveMessage")]), "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-memory-learn.fifo")
    error_message = "the core reads the memory-learn queue"
  }
  assert {
    condition = toset([for s in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].secrets : s.valueFrom]) == toset([
      for k, s in aws_secretsmanager_secret.this : s.arn if startswith(k, "eve/")
      ]) && !anytrue([
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : can(regex("^MANDATE_(MEMORY_|QUEUE_)", e.name))
    ])
    error_message = "eve is unchanged: its own secrets, no memory or queue env"
  }
}

run "web_search_reaches_one_tool_in_us_east_1_only" {
  command = apply
  variables {
    web_search_enabled = true
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.core_web_search[0].policy).Statement == [{
      Effect   = "Allow"
      Action   = "bedrock-agentcore:InvokeWebSearch"
      Resource = "arn:aws:bedrock-agentcore:us-east-1:aws:tool/web-search.v1"
    }] && aws_iam_role_policy.core_web_search[0].role == aws_iam_role.core_task.name
    error_message = "the core may invoke the AWS-owned web search tool in us-east-1 and nothing else"
  }
  assert {
    condition = [
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.value if e.name == "MANDATE_WEB_SEARCH_REGION"
    ] == ["us-east-1"]
    error_message = "the core's search client points at us-east-1"
  }
  assert {
    condition     = length(aws_bedrockagentcore_memory.main) == 0 && length(aws_scheduler_schedule_group.main) == 0
    error_message = "web search turns on nothing else"
  }
}

run "the_code_sandbox_has_no_network_and_no_credentials_and_only_the_core_reaches_it" {
  command = apply
  variables {
    code_enabled = true
  }

  assert {
    condition = (
      aws_bedrockagentcore_code_interpreter.main[0].name == "mandate_code_dev"
      && aws_bedrockagentcore_code_interpreter.main[0].network_configuration[0].network_mode == "SANDBOX"
      && length(aws_bedrockagentcore_code_interpreter.main[0].network_configuration[0].vpc_config) == 0
      && aws_bedrockagentcore_code_interpreter.main[0].execution_role_arn == null
      && length(aws_bedrockagentcore_code_interpreter.main[0].certificate) == 0
    )
    error_message = "one interpreter in SANDBOX mode (no internet, no VPC) with no execution role, so code inside holds no AWS credentials"
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.core_code[0].policy).Statement == [{
      Effect = "Allow"
      Action = [
        "bedrock-agentcore:StartCodeInterpreterSession", "bedrock-agentcore:InvokeCodeInterpreter",
        "bedrock-agentcore:GetCodeInterpreterSession", "bedrock-agentcore:StopCodeInterpreterSession",
      ]
      Resource = "arn:aws:bedrock-agentcore:ap-south-1:000000000000:code-interpreter-custom/mandate_code_dev-mock"
    }] && aws_iam_role_policy.core_code[0].role == aws_iam_role.core_task.name
    error_message = "the core runs sessions on this interpreter only (no control plane, no AWS-owned interpreter)"
  }
  assert {
    condition = [
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.value if e.name == "MANDATE_CODE_INTERPRETER_ID"
    ] == ["mandate_code_dev-mock"]
    error_message = "the core gets the interpreter id"
  }
  assert {
    condition = !anytrue([
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : startswith(e.name, "MANDATE_CODE_")
    ]) && aws_ecs_task_definition.eve.task_role_arn == null
    error_message = "eve gets no code env and no AWS role: it runs code only through the core's code.run"
  }
  assert {
    condition = length(aws_bedrockagentcore_memory.main) == 0 && length(aws_iam_role_policy.core_web_search) == 0 && length(aws_scheduler_schedule_group.main) == 0 && !anytrue([
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment :
      can(regex("^MANDATE_(MEMORY_|WEB_SEARCH_|SCHEDULE_|COMPOSIO_|QUEUE_(MEMORY_PURGE|SCHEDULE_SYNC|SCHEDULE_RUN|TRIGGER_RUN)$)", e.name))
    ])
    error_message = "the code sandbox turns on nothing else: no other tool's resources, permission or env"
  }
}

run "composio_wires_only_the_cores_key" {
  command = apply
  variables {
    composio_enabled = true
  }

  assert {
    condition = [
      for s in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].secrets : s.valueFrom if s.name == "MANDATE_COMPOSIO_API_KEY"
    ] == [aws_secretsmanager_secret.this["core/composio-api-key"].arn]
    error_message = "the core gets the Composio key while composio_enabled is on"
  }
  assert {
    condition = !contains([
      for s in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].secrets : s.valueFrom
    ], aws_secretsmanager_secret.this["core/composio-api-key"].arn)
    error_message = "eve never sees the Composio key"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value
      if contains(["MANDATE_COMPOSIO_WEBHOOK_URL", "MANDATE_QUEUE_TRIGGER_RUN"], e.name)
      } == {
      MANDATE_COMPOSIO_WEBHOOK_URL = "https://api.${var.domain}/v1/hooks/composio"
      MANDATE_QUEUE_TRIGGER_RUN    = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-trigger-run.fifo"
    }
    error_message = "the core gets Composio's webhook URL and the trigger-run queue"
  }
  assert {
    condition = jsondecode(awscc_eventsv2_subscriber.consumer["trigger-run"].filter_configuration.filters[0].pattern) == {
      "aws:DetailType" = ["tool_trigger.fired.v1"]
    }
    error_message = "trigger-run takes only tool_trigger.fired.v1"
  }
}

run "helpers_get_their_own_queue" {
  command = apply
  variables {
    helpers_enabled = true
  }

  assert {
    condition = [
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.value if e.name == "MANDATE_QUEUE_HELPER_RUN"
    ] == ["https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-helper-run.fifo"]
    error_message = "the core gets the helper-run queue while helpers_enabled is on"
  }
  assert {
    condition = jsondecode(awscc_eventsv2_subscriber.consumer["helper-run"].filter_configuration.filters[0].pattern) == {
      "aws:DetailType" = ["tool_task.created.v1", "tool_task.updated.v1", "tool_task.completed.v1"]
    }
    error_message = "helper-run takes only the tool task events"
  }
  assert {
    condition = !contains([
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : e.name
    ], "MANDATE_QUEUE_HELPER_RUN")
    error_message = "eve never gets the helper queue"
  }
}

run "agent_threads_get_their_own_queue" {
  command = apply
  variables {
    agent_threads_enabled = true
  }

  assert {
    condition = [
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.value if e.name == "MANDATE_QUEUE_AGENT_THREAD"
    ] == ["https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-agent-thread.fifo"]
    error_message = "the core gets the agent-thread queue while agent_threads_enabled is on"
  }
  assert {
    condition = jsondecode(awscc_eventsv2_subscriber.consumer["agent-thread"].filter_configuration.filters[0].pattern) == {
      "aws:DetailType" = ["agent_message.posted.v1", "agent_message.released.v1", "agent_message.declined.v1", "agent_thread.closed.v1"]
    }
    error_message = "agent-thread takes only the agent-thread message and close events"
  }
  assert {
    condition     = aws_sqs_queue.consumer["agent-thread"].redrive_policy != null && aws_sqs_queue.dead_letter["agent-thread"].fifo_queue
    error_message = "agent-thread has its own dead-letter queue"
  }
  assert {
    condition = !contains([
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment : e.name
    ], "MANDATE_QUEUE_AGENT_THREAD")
    error_message = "eve never gets the agent-thread queue"
  }
}

run "schedules_send_only_through_their_role_to_their_queue" {
  command = apply
  variables {
    schedules_enabled = true
  }

  assert {
    condition     = aws_scheduler_schedule_group.main[0].name == "mandate-dev"
    error_message = "one schedule group, mandate-<env>"
  }
  assert {
    condition = (
      aws_sqs_queue.schedule_fire[0].name == "mandate-dev-schedule-fire.fifo" && aws_sqs_queue.schedule_fire[0].fifo_queue
      && aws_sqs_queue.schedule_fire[0].content_based_deduplication && aws_sqs_queue.schedule_fire[0].sqs_managed_sse_enabled
      && aws_sqs_queue.schedule_fire[0].visibility_timeout_seconds == 60
      && jsondecode(aws_sqs_queue.schedule_fire[0].redrive_policy) == { deadLetterTargetArn = aws_sqs_queue.schedule_fire_dead_letter[0].arn, maxReceiveCount = 5 }
      && aws_sqs_queue.schedule_fire_dead_letter[0].name == "mandate-dev-schedule-fire-dlq.fifo" && aws_sqs_queue.schedule_fire_dead_letter[0].fifo_queue
      && aws_sqs_queue.schedule_deliver_dead_letter[0].name == "mandate-dev-schedule-deliver-dlq" && aws_sqs_queue.schedule_deliver_dead_letter[0].fifo_queue != true
    )
    error_message = "the fire queue is encrypted FIFO with content-based dedupe, 60 s visibility and 5 receives to its own DLQ; the delivery DLQ is standard"
  }
  assert {
    condition = jsondecode(aws_iam_role.scheduler[0].assume_role_policy).Statement == [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = {
        "aws:SourceAccount" = "000000000000"
        "aws:SourceArn"     = "arn:aws:scheduler:ap-south-1:000000000000:schedule-group/mandate-dev"
      } }
    }]
    error_message = "only the Scheduler assumes the scheduler role, for schedules in this account's group"
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.scheduler[0].policy).Statement == [{
      Effect   = "Allow"
      Action   = "sqs:SendMessage"
      Resource = ["arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-fire.fifo", "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-deliver-dlq"]
    }]
    error_message = "the scheduler role may only send to the fire queue and its delivery DLQ"
  }
  assert {
    condition = jsondecode(aws_sqs_queue_policy.schedule_fire[0].policy).Statement == [
      {
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::000000000000:role/mandate-dev-scheduler" }
        Action    = "sqs:SendMessage"
        Resource  = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-fire.fifo"
      },
      {
        Effect    = "Deny"
        Principal = "*"
        Action    = "sqs:SendMessage"
        Resource  = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-fire.fifo"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = "arn:aws:iam::000000000000:role/mandate-dev-scheduler" } }
      },
    ] && aws_sqs_queue_policy.schedule_fire[0].queue_url == aws_sqs_queue.schedule_fire[0].url
    error_message = "the fire queue admits SendMessage from the scheduler role only, and denies every other principal"
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.core_schedules[0].policy).Statement == [
      {
        Effect   = "Allow"
        Action   = ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule", "scheduler:GetSchedule"]
        Resource = "arn:aws:scheduler:ap-south-1:000000000000:schedule/mandate-dev/*"
      },
      {
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = "arn:aws:iam::000000000000:role/mandate-dev-scheduler"
        Condition = { StringEquals = { "iam:PassedToService" = "scheduler.amazonaws.com" } }
      },
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]
        Resource = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-fire.fifo"
      },
    ] && aws_iam_role_policy.core_schedules[0].role == aws_iam_role.core_task.name
    error_message = "the core manages schedules in its group only, passes only the scheduler role and only to the Scheduler, and reads the fire queue"
  }
  assert {
    condition = {
      for k in ["schedule-sync", "schedule-run"] : k => [
        jsondecode(awscc_eventsv2_subscriber.consumer[k].filter_configuration.filters[0].pattern),
        jsondecode(aws_sqs_queue.consumer[k].redrive_policy).maxReceiveCount,
        aws_cloudwatch_metric_alarm.consumer_stuck[k].threshold,
        aws_cloudwatch_metric_alarm.dlq[k].alarm_name,
      ]
      } == {
      "schedule-sync" = [{ "aws:DetailType" = ["schedule.created.v1", "schedule.updated.v1", "schedule.removed.v1"] }, 20, 1500, "mandate-dev-schedule-sync-dlq-not-empty"]
      "schedule-run"  = [{ "aws:DetailType" = ["schedule.fired.v1"] }, 5, 900, "mandate-dev-schedule-run-dlq-not-empty"]
    }
    error_message = "schedule-sync (20 receives, stuck at 1500 s) and schedule-run (5, 900 s) take their types of docs/tools.md 9, each with a DLQ alarm"
  }
  assert {
    condition = (
      { for k, a in aws_cloudwatch_metric_alarm.schedule_dlq : k => a.dimensions["QueueName"] } == {
        "schedule-fire"    = "mandate-dev-schedule-fire-dlq.fifo"
        "schedule-deliver" = "mandate-dev-schedule-deliver-dlq"
      }
      && aws_cloudwatch_metric_alarm.consumer_stuck["schedule-fire"].dimensions["QueueName"] == "mandate-dev-schedule-fire.fifo"
      && aws_cloudwatch_metric_alarm.consumer_stuck["schedule-fire"].threshold == 900
    )
    error_message = "both schedule DLQs alarm when not empty, and the fire queue alarms on a 15-minute-old message"
  }
  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : e.name => e.value
      if startswith(e.name, "MANDATE_SCHEDULE_") || contains(["MANDATE_QUEUE_SCHEDULE_SYNC", "MANDATE_QUEUE_SCHEDULE_RUN"], e.name)
      } == {
      MANDATE_SCHEDULE_GROUP      = "mandate-dev"
      MANDATE_SCHEDULE_TARGET_ARN = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-fire.fifo"
      MANDATE_SCHEDULE_ROLE_ARN   = "arn:aws:iam::000000000000:role/mandate-dev-scheduler"
      MANDATE_SCHEDULE_DLQ_ARN    = "arn:aws:sqs:ap-south-1:000000000000:mandate-dev-schedule-deliver-dlq"
      MANDATE_SCHEDULE_FIRE_QUEUE = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-schedule-fire.fifo"
      MANDATE_QUEUE_SCHEDULE_SYNC = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-schedule-sync.fifo"
      MANDATE_QUEUE_SCHEDULE_RUN  = "https://sqs.ap-south-1.amazonaws.com/000000000000/mandate-dev-schedule-run.fifo"
    }
    error_message = "the core gets the group, the fire queue, the scheduler role, the delivery DLQ and its two consumer queues"
  }
}

run "all_agent_tools_on_add_exactly_the_consumers_of_the_contract" {
  command = apply
  variables {
    memory_enabled     = true
    web_search_enabled = true
    code_enabled       = true
    schedules_enabled  = true
  }

  assert {
    condition     = keys(aws_sqs_queue.consumer) == ["agent-resume", "member-request-notify", "memory-purge", "posthog", "schedule-run", "schedule-sync"]
    error_message = "the agent tools add member-request-notify, memory-purge, schedule-sync and schedule-run, no more (docs/tools.md 9)"
  }
  assert {
    condition     = keys(aws_cloudwatch_metric_alarm.dlq) == keys(aws_sqs_queue.dead_letter) && keys(aws_cloudwatch_metric_alarm.consumer_stuck) == ["agent-resume", "member-request-notify", "memory-purge", "schedule-fire", "schedule-run", "schedule-sync"]
    error_message = "every new queue alarms: DLQ not empty, and stuck"
  }
  assert {
    condition = !anytrue([
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment :
      can(regex("^MANDATE_(MEMORY_|WEB_SEARCH_|CODE_|SCHEDULE_|SCREEN_|QUEUE_)", e.name))
    ]) && aws_ecs_task_definition.eve.task_role_arn == null
    error_message = "eve gets no tool env and no AWS role: it reaches memory, search, code and schedules only through the core"
  }
}

run "model_tiers_are_unset_by_default_and_reach_only_eve_when_set" {
  command = apply

  assert {
    condition = !anytrue([
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment :
      contains(["MANDATE_MODEL_FALLBACK", "MANDATE_MODEL_FAST", "MANDATE_MODEL_FAST_FALLBACK", "MANDATE_MODEL_FIRST_TOKEN_MS"], e.name)
    ])
    error_message = "no tier or fallback model on eve unless set"
  }
}

run "set_model_tiers_reach_eve_and_skip_empty_ones" {
  command = apply

  variables {
    model_tiers = { fallback = "vendor/backup", fast = "vendor/fast", first_token_ms = 6000 }
  }

  assert {
    condition = {
      for e in jsondecode(aws_ecs_task_definition.eve.container_definitions)[0].environment :
      e.name => e.value if startswith(e.name, "MANDATE_MODEL_")
      } == {
      MANDATE_MODEL_DEFAULT        = "model"
      MANDATE_MODEL_FALLBACK       = "vendor/backup"
      MANDATE_MODEL_FAST           = "vendor/fast"
      MANDATE_MODEL_FIRST_TOKEN_MS = "6000"
    }
    error_message = "eve gets each set tier and fallback, and no empty one"
  }
  assert {
    condition = !anytrue([
      for e in jsondecode(aws_ecs_task_definition.core.container_definitions)[0].environment : startswith(e.name, "MANDATE_MODEL_")
    ])
    error_message = "model ids are eve's configuration only"
  }
}

run "a_first_token_deadline_eve_would_ignore_is_refused" {
  command = plan

  variables {
    model_tiers = { first_token_ms = 500 }
  }

  expect_failures = [var.model_tiers]
}
