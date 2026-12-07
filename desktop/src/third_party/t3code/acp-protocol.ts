// Adapted from T3 Code (https://github.com/pingdotgg/t3code) at commit 4215e0d:
// packages/effect-acp/src/_generated/schema-v1.gen.ts and meta.gen.ts
// Copyright (c) 2026 T3 Tools Inc. MIT License, see ./LICENSE in this folder.
// Ported as plain TypeScript types: only the ACP v1 messages a Mandate turn uses, trimmed to the
// fields it reads or sends. No runtime is copied.

type Meta = { readonly [x: string]: unknown } | null

export const AGENT_METHODS = {
  initialize: 'initialize',
  session_new: 'session/new',
  session_set_config_option: 'session/set_config_option',
  session_prompt: 'session/prompt',
  session_cancel: 'session/cancel'
} as const

export const CLIENT_METHODS = {
  session_request_permission: 'session/request_permission',
  session_update: 'session/update'
} as const

export type InitializeRequest = {
  readonly protocolVersion: number
  readonly clientCapabilities?: {
    readonly fs?: { readonly readTextFile?: boolean; readonly writeTextFile?: boolean }
    readonly terminal?: boolean
  }
  readonly clientInfo?: { readonly name: string; readonly title?: string | null; readonly version: string } | null
}

export type InitializeResponse = {
  readonly protocolVersion: number
  readonly agentCapabilities?: { readonly _meta?: Meta } | null
  readonly agentInfo?: { readonly name: string; readonly version: string } | null
}

export type McpServerHttp = {
  readonly type: 'http'
  readonly name: string
  readonly url: string
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export type NewSessionRequest = {
  readonly cwd: string
  readonly mcpServers: ReadonlyArray<McpServerHttp>
  readonly _meta?: Meta
}

export type SessionConfigSelectOption = { readonly value: string; readonly name: string }

export type SessionConfigSelectGroup = {
  readonly group: string
  readonly name: string
  readonly options: ReadonlyArray<SessionConfigSelectOption>
}

export type SessionConfigOption =
  | {
      readonly id: string
      readonly name: string
      readonly category?: string | null
      readonly type: 'select'
      readonly currentValue: string
      readonly options:
        | ReadonlyArray<SessionConfigSelectOption>
        | ReadonlyArray<SessionConfigSelectGroup>
    }
  | {
      readonly id: string
      readonly name: string
      readonly category?: string | null
      readonly type: 'boolean'
      readonly currentValue: boolean
    }

export type NewSessionResponse = {
  readonly sessionId: string
  readonly configOptions?: ReadonlyArray<SessionConfigOption> | null
}

export type ContentBlock = { readonly type: 'text'; readonly text: string } | { readonly type: string }

export type PromptRequest = {
  readonly sessionId: string
  readonly prompt: ReadonlyArray<ContentBlock>
}

export type StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'

export type PromptResponse = { readonly stopReason: StopReason }

export type SessionUpdate =
  | { readonly sessionUpdate: 'agent_message_chunk'; readonly content: ContentBlock }
  | { readonly sessionUpdate: 'agent_thought_chunk'; readonly content: ContentBlock }
  | { readonly sessionUpdate: 'tool_call'; readonly toolCallId: string }
  | { readonly sessionUpdate: 'tool_call_update'; readonly toolCallId: string }
  | { readonly sessionUpdate: string }

export type SessionNotification = { readonly sessionId: string; readonly update: SessionUpdate }

export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'

export type PermissionOption = {
  readonly optionId: string
  readonly name: string
  readonly kind: PermissionOptionKind
  readonly _meta?: Meta
}

export type RequestPermissionRequest = {
  readonly sessionId: string
  readonly toolCall: { readonly toolCallId: string; readonly title?: string | null }
  readonly options: ReadonlyArray<PermissionOption>
}

export type RequestPermissionOutcome =
  | { readonly outcome: 'cancelled' }
  | { readonly outcome: 'selected'; readonly optionId: string }

export type RequestPermissionResponse = { readonly outcome: RequestPermissionOutcome }
