// Adapted from T3 Code (https://github.com/pingdotgg/t3code) at commit 4215e0d:
// packages/effect-codex-app-server/src/_generated/schema.gen.ts and meta.gen.ts
// Copyright (c) 2026 T3 Tools Inc. MIT License, see ./LICENSE in this folder.
// Ported as plain TypeScript types: only the `codex app-server` messages a Mandate turn uses,
// trimmed to the fields it reads. No runtime is copied.

export type ThreadStartParams = {
  readonly approvalPolicy?: 'untrusted' | 'on-failure' | 'on-request' | 'never' | null
  readonly baseInstructions?: string | null
  readonly config?: { readonly [x: string]: unknown } | null
  readonly cwd?: string | null
  readonly developerInstructions?: string | null
  readonly ephemeral?: boolean | null
  readonly model?: string | null
  readonly sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access' | null
}

export type ThreadStartResponse = {
  readonly model: string
  readonly thread: { readonly id: string }
}

export type UserInput = { readonly type: 'text'; readonly text: string }

export type TurnStartParams = {
  readonly threadId: string
  readonly input: ReadonlyArray<UserInput>
}

export type CodexErrorInfo =
  | string
  | { readonly [variant: string]: { readonly httpStatusCode?: number | null } }

export type TurnError = {
  readonly message: string
  readonly additionalDetails?: string | null
  readonly codexErrorInfo?: CodexErrorInfo | null
}

export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress'

export type TurnCompletedNotification = {
  readonly threadId: string
  readonly turn: { readonly id: string; readonly status: TurnStatus; readonly error?: TurnError | null }
}

export type ErrorNotification = {
  readonly error: TurnError
  readonly threadId: string
  readonly turnId: string
  readonly willRetry: boolean
}

export type AgentMessageDeltaNotification = {
  readonly delta: string
  readonly itemId: string
  readonly threadId: string
  readonly turnId: string
}

/** Item types a turn shows; every other type is a tool the model ran. */
export type ThreadItem = { readonly type: string; readonly id: string; readonly text?: string }

export type ItemNotification = {
  readonly item: ThreadItem
  readonly threadId: string
  readonly turnId: string
}

export type TokenUsageBreakdown = {
  readonly inputTokens: number
  readonly outputTokens: number
}

export type ThreadTokenUsageUpdatedNotification = {
  readonly threadId: string
  readonly turnId: string
  readonly tokenUsage: { readonly last: TokenUsageBreakdown; readonly total: TokenUsageBreakdown }
}

export type RateLimitWindow = {
  readonly resetsAt?: number | null
  readonly usedPercent: number
  readonly windowDurationMins?: number | null
}

export type RateLimitSnapshot = {
  readonly limitId?: string | null
  readonly primary?: RateLimitWindow | null
  readonly secondary?: RateLimitWindow | null
  readonly rateLimitReachedType?: string | null
}

export type GetAccountRateLimitsResponse = { readonly rateLimits: RateLimitSnapshot }

export type AccountRateLimitsUpdatedNotification = { readonly rateLimits: RateLimitSnapshot }

export type Account =
  | { readonly type: 'apiKey' }
  | { readonly type: 'chatgpt'; readonly email: string | null; readonly planType: string }
  | { readonly type: 'amazonBedrock' }
  | { readonly type: 'gcp' }

export type GetAccountResponse = {
  readonly account?: Account | null
  readonly requiresOpenaiAuth: boolean
}

export type ModelListResponse = {
  readonly data: ReadonlyArray<{
    readonly id: string
    readonly model: string
    readonly displayName: string
    readonly hidden: boolean
    readonly isDefault: boolean
  }>
  readonly nextCursor?: string | null
}

/** Requests the app-server sends the client; a Mandate turn declines every one. */
export const SERVER_REQUESTS = {
  commandApproval: 'item/commandExecution/requestApproval',
  fileChangeApproval: 'item/fileChange/requestApproval',
  userInput: 'item/tool/requestUserInput',
  mcpElicitation: 'mcpServer/elicitation/request',
  permissionsApproval: 'item/permissions/requestApproval',
  legacyApplyPatchApproval: 'applyPatchApproval',
  legacyExecCommandApproval: 'execCommandApproval'
} as const
