// The model eve talks to: Cloudflare AI Gateway's OpenAI-compatible endpoint, all of it from env.
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import { wrapLanguageModel } from "ai";

/** Test-only (docs/e2e.md): Anthropic directly when the test key is set, else null for the gateway. */
export function testModel(env: NodeJS.ProcessEnv, fetchFn?: typeof fetch) {
  const apiKey = env.MANDATE_TEST_ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  // Explicit base URL: a container's own ANTHROPIC_BASE_URL must never receive this key.
  return createAnthropic({ apiKey, baseURL: "https://api.anthropic.com/v1", fetch: fetchFn })(
    env.MANDATE_TEST_ANTHROPIC_MODEL ?? "claude-sonnet-5-5",
  );
}

/** `model` through the gateway at `url` (its `/compat` base), authenticated with a gateway token. */
export function gatewayModel(url: string, token: string, model: string, fetchFn?: typeof fetch) {
  return createOpenAICompatible({
    name: "gateway",
    baseURL: url,
    // No apiKey, so no Authorization header: the gateway holds the provider keys (BYOK).
    headers: {
      "cf-aig-authorization": `Bearer ${token}`,
      // The gateway logs metadata only, never prompts or replies (customer content; owner's call).
      "cf-aig-collect-log-payload": "false",
    },
    // Streamed usage feeds eve's session limits and compaction.
    includeUsage: true,
    fetch: fetchFn,
  })(model);
}

/** Whose call this is, for the gateway's logs. */
export interface CallIds {
  tenant?: string;
  agent?: string;
  session?: string;
}

// Id-shaped only, so free text (prompts, names, emails) can never reach the gateway's logs.
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TRACE_ID = /^(?!0{32})[0-9a-f]{32}$/;

/** The `cf-aig-metadata` value (Cloudflare keeps at most 5 entries; this has at most 4), or null. */
export function aigMetadata(ids: CallIds, traceId: string | undefined): string | null {
  const out: Record<string, string> = {};
  for (const key of ["tenant", "agent", "session"] as const) {
    const v = ids[key];
    if (v !== undefined && ID.test(v)) out[key] = v;
  }
  if (traceId !== undefined && TRACE_ID.test(traceId)) out.trace_id = traceId;
  return Object.keys(out).length > 0 ? JSON.stringify(out) : null;
}

/** The active span's trace id; none while tracing is off. */
export function activeTraceId(): string | undefined {
  const ctx = trace.getActiveSpan()?.spanContext();
  return ctx && isSpanContextValid(ctx) ? ctx.traceId : undefined;
}

/** `fetchFn` with `cf-aig-metadata` on every request; the trace id is read per request. */
export function withMetadata(
  fetchFn: typeof fetch,
  ids: CallIds,
  traceId: () => string | undefined = activeTraceId,
): typeof fetch {
  return (input, init) => {
    const value = aigMetadata(ids, traceId());
    if (value === null) return fetchFn(input, init);
    // ponytail: assumes the AI SDK's (url, init) calls; a Request input's own headers would be lost.
    const headers = new Headers(init?.headers);
    headers.set("cf-aig-metadata", value);
    return fetchFn(input, { ...init, headers });
  };
}

/** Which model a job runs on (ORY-235): the core's choice; eve maps it to an id from env. */
export type Tier = "default" | "fast";

const MODEL_ENV: Record<Tier, { model: string; fallback: string }> = {
  default: { model: "MANDATE_MODEL_DEFAULT", fallback: "MANDATE_MODEL_FALLBACK" },
  fast: { model: "MANDATE_MODEL_FAST", fallback: "MANDATE_MODEL_FAST_FALLBACK" },
};

/** The tier's model and fallback ids; an unset fast tier is the default tier. */
export function tierModels(
  env: NodeJS.ProcessEnv,
  tier: Tier,
): { model: string; fallback: string | undefined } {
  const t = tier === "fast" && env[MODEL_ENV.fast.model] ? MODEL_ENV.fast : MODEL_ENV.default;
  return { model: env[t.model] ?? "", fallback: env[t.fallback] || undefined };
}

export const FIRST_TOKEN_MS = 8_000;

/** How long a primary model gets to start answering before the fallback takes over. */
export function firstTokenMs(env: NodeJS.ProcessEnv): number {
  const n = Number(env.MANDATE_MODEL_FIRST_TOKEN_MS);
  return Number.isInteger(n) && n >= 1_000 && n <= 60_000 ? n : FIRST_TOKEN_MS;
}

/** One model call's start: how long until its first token, and whether the fallback served it. */
export interface FirstToken {
  ms: number;
  fallback: boolean;
}

type Part = LanguageModelV4StreamPart;

// Parts a stream opens with before the model has produced anything.
const PREAMBLE = new Set<Part["type"]>(["stream-start", "response-metadata"]);

/** Reads until the model's first real part (or the end); everything read so far, in order. */
async function firstParts(reader: ReadableStreamDefaultReader<Part>): Promise<Part[]> {
  const parts: Part[] = [];
  for (;;) {
    const r = await reader.read();
    if (r.done) return parts;
    parts.push(r.value);
    if (!PREAMBLE.has(r.value.type)) return parts;
  }
}

/** `parts`, then the rest of `reader`, as one stream. */
function replay(parts: Part[], reader: ReadableStreamDefaultReader<Part>): ReadableStream<Part> {
  return new ReadableStream<Part>({
    start(c) {
      for (const p of parts) c.enqueue(p);
    },
    async pull(c) {
      const r = await reader.read();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/**
 * `primary`, timed to its first token. With a `fallback`, a primary that fails or says nothing
 * within `deadlineMs` is cancelled and the same call goes to the fallback directly, instead of
 * waiting out the gateway's own slower fallback (ORY-166).
 */
export function withFirstToken(
  primary: LanguageModelV4,
  fallback: LanguageModelV4 | undefined,
  deadlineMs: number,
  report: (t: FirstToken) => void = () => {},
): LanguageModelV4 {
  return wrapLanguageModel({
    model: primary,
    middleware: {
      specificationVersion: "v4",
      async wrapStream({ params }) {
        const start = Date.now();
        const outer = params.abortSignal;
        const own = new AbortController();
        const forward = () => own.abort(outer?.reason);
        if (outer?.aborted) forward();
        else outer?.addEventListener("abort", forward, { once: true });
        const attempt = (async () => {
          const res = await primary.doStream({ ...params, abortSignal: own.signal });
          const reader = res.stream.getReader();
          return { res, reader, parts: await firstParts(reader) };
        })();
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<null>((resolve) => {
          timer = fallback === undefined ? undefined : setTimeout(() => resolve(null), deadlineMs);
        });
        let won: Awaited<typeof attempt> | null;
        try {
          won = await Promise.race([attempt, late]);
          // An error part first is a failed start, like a thrown one.
          if (fallback !== undefined && won?.parts.at(-1)?.type === "error") won = null;
        } catch (e) {
          if (fallback === undefined || outer?.aborted) throw e;
          won = null;
        } finally {
          clearTimeout(timer);
        }
        if (won === null && fallback !== undefined) {
          own.abort();
          attempt.catch(() => {});
          outer?.removeEventListener("abort", forward);
          const res = await fallback.doStream(params);
          const reader = res.stream.getReader();
          const parts = await firstParts(reader);
          report({ ms: Date.now() - start, fallback: true });
          return { ...res, stream: replay(parts, reader) };
        }
        // ponytail: without a fallback `won` is never null; the primary's own errors pass through.
        const { res, reader, parts } = won as Awaited<typeof attempt>;
        report({ ms: Date.now() - start, fallback: false });
        return { ...res, stream: replay(parts, reader) };
      },
    },
  }) as LanguageModelV4;
}

/** The tier's model through the gateway, with its fallback and first-token timing. */
export function tierModel(
  env: NodeJS.ProcessEnv,
  tier: Tier,
  fetchFn: typeof fetch,
  report?: (t: FirstToken) => void,
): LanguageModelV4 {
  const url = env.MANDATE_AI_GATEWAY_URL ?? "";
  const key = env.MANDATE_AI_GATEWAY_KEY ?? "";
  const ids = tierModels(env, tier);
  const fallback = ids.fallback && gatewayModel(url, key, ids.fallback, fetchFn);
  return withFirstToken(
    gatewayModel(url, key, ids.model, fetchFn),
    fallback || undefined,
    firstTokenMs(env),
    report,
  );
}
