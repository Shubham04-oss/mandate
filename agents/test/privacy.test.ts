import assert from "node:assert/strict";
import { test } from "node:test";
import type { InstrumentationEvent } from "eve/instrumentation";
import { scrubLogArgs } from "../agent/lib/logs.ts";
import {
  exceptionEvent,
  generationEvent,
  type PosthogEvent,
  PosthogSink,
} from "../agent/lib/posthog.ts";
import { scrubAttribute, warningRecord } from "../agent/lib/telemetry.ts";

// ORY-118: the canaries of the core's privacy test (core/tests/telemetry_privacy.rs), through
// every builder eve's telemetry leaves by: errors, model calls, warning records, stdout lines, span
// URLs and the posts to PostHog.
const EMAIL = "privacy-canary@example.test";
const NAME = "Quillon Canaryfield";
const CODE = "731942";
const TOKEN = "mnd_live_7Kq2Vx9Lz4Rt8Wm3Hp6Ys1Bd";
const SAID = `I'm ${NAME}, ${EMAIL}. My code is ${CODE}; authorization: Bearer ${TOKEN}`;

/** The canaries in `value`, matched as the core's test matches them: the code as a whole token. */
function leaks(value: unknown): string[] {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const lower = text.toLowerCase();
  const found: string[] = [];
  if (lower.includes("privacy-canary")) found.push("email");
  if (lower.includes("canaryfield")) found.push("name");
  if (new RegExp(`(?<![A-Za-z0-9])${CODE}(?![A-Za-z0-9])`).test(text)) found.push("code");
  if (lower.includes(TOKEN.toLowerCase())) found.push("token");
  return found;
}

test("the scan finds every canary however it is written", () => {
  assert.deepEqual(leaks(SAID), ["email", "name", "code", "token"]);
  assert.deepEqual(leaks({ q: `?email=${encodeURIComponent(EMAIL)}` }), ["email"]);
  assert.deepEqual(leaks("at 2026-11-30T11:44:05.731942Z trace 0a7319420b"), []);
});

const SCOPE = { runId: "run_1", attempt: 0, rootSessionId: "ses_1", sessionId: "ses_1" };
const CALLER = { tenant: "acme", agent: "ann-op", member: "m-ann" };
const START = { at: 1_000, model: "model-1", provider: "gateway.chat" };

test("no canary reaches eve's telemetry", async () => {
  const detail = `Error: ${SAID}\n    at handle (file:///app/.output/server/a.mjs:3:9)`;
  const events: PosthogEvent[] = [
    exceptionEvent([`[eve:runtime] Tool failed: ${SAID}`, new TypeError(SAID)]),
    exceptionEvent(["[eve:runtime] x", { error: { errorId: TOKEN, message: SAID, detail } }]),
    exceptionEvent([SAID]),
    generationEvent(
      {
        type: "model.call.settled",
        outcome: "completed",
        idempotencyKey: "k1",
        scope: SCOPE,
        usage: { inputTokens: 42, outputTokens: 7 },
        content: [{ type: "text", text: SAID }],
        input: { messages: [SAID] },
        providerMetadata: { note: SAID },
        responseModelId: "vendor/model-1",
        finishReason: "stop",
      } as unknown as InstrumentationEvent<"model.call.settled">,
      START,
      CALLER,
      2_000,
    ),
    generationEvent(
      {
        type: "model.call.settled",
        outcome: "failed",
        idempotencyKey: "k2",
        scope: SCOPE,
        error: new Error(SAID),
      } as unknown as InstrumentationEvent<"model.call.settled">,
      START,
      CALLER,
      2_000,
    ),
  ];
  const query = `?email=${encodeURIComponent(EMAIL)}&code=${CODE}&token=${TOKEN}`;
  const sinks: [string, unknown][] = [
    ["PostHog events", events],
    [
      "warn+ logs",
      [
        warningRecord("warn", [
          `[eve:runtime] ${SAID}`,
          { error: { errorId: TOKEN, message: SAID } },
        ]),
        warningRecord("error", [new Error(SAID)]),
      ],
    ],
    [
      "stdout lines",
      scrubLogArgs([
        "[eve:harness.tool-loop] tool-loop stream error",
        {
          error: { errorId: TOKEN, message: SAID, name: SAID, detail },
          details: { apiErrorMessage: SAID, upstreamMessage: SAID, responseBodySnippet: SAID },
        },
        new Error(SAID),
      ]),
    ],
    [
      "span attributes",
      [
        scrubAttribute({ key: "url.full", value: `https://gw.example/v1/x${query}` }),
        scrubAttribute({ key: "http.url", value: `http://core:8080/mcp${query}` }),
        scrubAttribute({ key: "url.query", value: query }),
      ],
    ],
  ];

  const posts: string[] = [];
  const sink = new PosthogSink(
    { apiKey: "phc_test", batchUrl: "https://eu.i.posthog.com/batch/" },
    {
      fetch: (async (_: string, init: RequestInit) => {
        posts.push(String(init.body));
        return new Response("{}");
      }) as typeof fetch,
    },
  );
  for (const e of events) sink.capture(e);
  await sink.flush();
  assert.equal(posts.length, 1);
  sinks.push(["posts to PostHog", posts]);

  for (const [name, value] of sinks) assert.deepEqual(leaks(value), [], name);
});
