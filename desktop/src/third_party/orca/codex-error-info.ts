// Adapted from Orca (https://github.com/stablyai/orca) at commit 0298197:
// src/main/codex/app-server/codex-structured-thread-facts.ts (readCodexErrorInfo) and
// src/main/codex/structured/session-lifecycle/codex-authentication-failure.ts (the sign-out test).
// Copyright (c) 2026 Lovecast Inc. MIT License, see ./LICENSE in this folder.

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** Codex versions encode error variants as either strings or single-key objects. */
export function readCodexErrorInfo(payload: unknown): { error: string; status?: unknown } | null {
  const info = record(record(payload)?.error)?.codexErrorInfo
  const bare = nonEmptyString(info)
  if (bare) {
    return { error: bare }
  }
  const [variant, fields] = Object.entries(record(info) ?? {})[0] ?? []
  return variant ? { error: variant, status: record(fields)?.httpStatusCode } : null
}

const HTTP_ERROR_KINDS = [
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts'
]

/** Only the protocol's unauthorized variant or an HTTP error carrying 401 proves sign-out. */
export function isCodexAuthenticationFailure(payload: unknown): boolean {
  const info = readCodexErrorInfo(payload)
  return (
    info?.error === 'unauthorized' ||
    (info?.status === 401 && HTTP_ERROR_KINDS.includes(info.error))
  )
}

/** The plan's usage limit is used up. */
export function isCodexUsageLimit(payload: unknown): boolean {
  return readCodexErrorInfo(payload)?.error === 'usageLimitExceeded'
}
