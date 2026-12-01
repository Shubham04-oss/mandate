# AgentCore Memory (variables.tf memory_enabled; docs/tools.md 3.3): one resource for the
# environment, in the region, under the environment's key. The core writes records itself and never
# sends events, so there is no strategy and no execution role: nothing is extracted unscreened.
resource "aws_bedrockagentcore_memory" "main" {
  count              = var.memory_enabled ? 1 : 0
  name               = "mandate_${var.env}"
  description        = "Mandate member and team-space memory, written only by the core"
  encryption_key_arn = aws_kms_key.main.arn
  # Short-term events are never written; the smallest retention AgentCore takes.
  event_expiry_duration = 7
}

# Records of this one memory, and nothing else in AgentCore.
# ponytail: no namespace condition until spike 1 names its IAM key; the core builds namespaces from ids.
resource "aws_iam_role_policy" "core_memory" {
  count = var.memory_enabled ? 1 : 0
  name  = "memory"
  role  = aws_iam_role.core_task.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "bedrock-agentcore:BatchCreateMemoryRecords", "bedrock-agentcore:RetrieveMemoryRecords", "bedrock-agentcore:ListMemoryRecords",
          "bedrock-agentcore:GetMemoryRecord", "bedrock-agentcore:DeleteMemoryRecord",
        ]
        Resource = aws_bedrockagentcore_memory.main[0].arn
      },
      {
        # The key only through AgentCore, which encrypts records with the caller's rights: it checks
        # the key with DescribeKey first, so without it every write is AccessDenied.
        Effect    = "Allow"
        Action    = ["kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
        Resource  = aws_kms_key.main.arn
        Condition = { StringEquals = { "kms:ViaService" = "bedrock-agentcore.${var.region}.amazonaws.com" } }
      },
    ]
  })
}
