// Adapted from Orca (https://github.com/stablyai/orca) at commit 0298197:
// src/main/acp/acp-dialects/antigravity-quota-notice.ts (the notice test as is; the quota failure
// reduced to when the limit lifts).
// Copyright (c) 2026 Lovecast Inc. MIT License, see ./LICENSE in this folder.

import { ANTIGRAVITY_QUOTA_WORDS } from './antigravity-quota-words.ts'
import { providerResetWaitMs } from './provider-reset-wait.ts'

// agy's notice lines, e.g. "<warning sign> Individual quota reached. Please upgrade your
// subscription to increase your limits. Resets in 2h30m0s." The bundle must stay ASCII, so the
// sign is escaped. Only these leads are agy's: other warning prose naming quota is the model's.
const QUOTA_NOTICE_LEAD =
  /^⚠ (?:Individual quota reached|You have exhausted your (?:quota|capacity) on this model)\b/
// agy's lines are far shorter; a longer chunk is the model's reply.
const MAX_NOTICE_LENGTH = 2_048

/** A reply chunk that is wholly agy's notice that the account or model ran out of quota. */
export function isAntigravityQuotaNotice(text: string): boolean {
  if (text.length > MAX_NOTICE_LENGTH) {
    return false
  }
  const line = text.trim()
  return !line.includes('\n') && QUOTA_NOTICE_LEAD.test(line)
}

/** A quota failure: when it lifts (ms since epoch), its relative reset made absolute against
 *  `at`, when it was observed. Undefined for words that name no quota. */
export function antigravityQuotaFailure(
  words: string,
  at: number
): { resetsAt?: number } | undefined {
  if (!ANTIGRAVITY_QUOTA_WORDS.test(words)) {
    return undefined
  }
  const wait = providerResetWaitMs(words)
  return wait === undefined ? {} : { resetsAt: Math.round(at + wait) }
}
