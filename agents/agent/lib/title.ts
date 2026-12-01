// A chat's title after its first reply (ORY-177). eve only suggests it: the core decides whether it
// lands (the web chat this turn's token names, still titled by its first message), guards it and
// stores it. Nothing here chooses the conversation or the tenant.
import { generateText, type LanguageModel } from "ai";
import type { Assertion } from "./assertion.ts";
import { checkCoreAnswer } from "./core.ts";
import type { TurnGrant } from "./state.ts";

export const TITLE_ROUTE = "/private/v1/conversations/title";

const MAX_WORDS = 6;
const MAX_CHARS = 80;
/** The start of each side is enough to say what a chat is about, and bounds the call's cost. */
const EXCERPT_CHARS = 2000;

const SYSTEM =
  "You name chats. Answer with a title of at most six words, in sentence case, that says what " +
  "the chat is about. Answer with the title only: no quotes, no ending punctuation.";

const EDGES = /^["'`*#\s“”‘’]+|["'`*\s“”‘’.!?:;,]+$/g;

/**
 * The model's answer as a title: its first line, without a `Title:` label, quotes or an end stop,
 * at most six words and 80 characters, first letter capitalized; null when nothing is left.
 */
export function cleanTitle(raw: string): string | null {
  const line = raw.trim().split(/\r?\n/, 1)[0] ?? "";
  const words = line
    .replace(/^title\s*:\s*/i, "")
    .replace(/\p{Cc}/gu, " ")
    .replace(EDGES, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
  const title = [...words.join(" ")].slice(0, MAX_CHARS).join("").replace(EDGES, "");
  return title ? title[0].toUpperCase() + title.slice(1) : null;
}

/**
 * The held turn token to send a title with: only a member's turn on the web channel, with that
 * member's token still live. A scheduled run's chat and a channel's chat keep their titles, and
 * the core checks all of it again.
 */
export function titleGrant(
  caller: Assertion | null,
  channel: unknown,
  held: TurnGrant | null,
  nowSecs: number,
): TurnGrant | null {
  if (channel !== "web" || caller?.member === undefined) return null;
  if (!held || held.member !== caller.member || held.expires_at <= nowSecs) return null;
  return held;
}

/** What the model reads: the start of the first message and of the reply. */
export function titlePrompt(ask: string, answer: string): string {
  return `First message:\n${ask.slice(0, EXCERPT_CHARS)}\n\nReply:\n${answer.slice(0, EXCERPT_CHARS)}`;
}

/** A title for the exchange from `model`; null when it gives nothing usable. */
export async function suggestTitle(
  model: LanguageModel,
  ask: string,
  answer: string,
  abortSignal?: AbortSignal,
): Promise<string | null> {
  const { text } = await generateText({
    model,
    system: SYSTEM,
    prompt: titlePrompt(ask, answer),
    maxOutputTokens: 32,
    maxRetries: 0,
    abortSignal,
  });
  return cleanTitle(text);
}

/** Sends the title with this turn's token; the core answers 204 whether or not it takes it. */
export async function sendTitle(
  base: string,
  token: string,
  title: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const res = await fetchFn(`${base}${TITLE_ROUTE}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ title }),
    // The bearer never follows a redirect anywhere.
    redirect: "error",
  });
  checkCoreAnswer(res, "core title");
}
