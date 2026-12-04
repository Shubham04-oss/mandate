import assert from "node:assert/strict";
import { test } from "node:test";
import { format, inspect } from "node:util";
import { streamText } from "ai";
import { disableInstrumentation } from "eve/instrumentation";
import { scrubConsole, scrubLogArgs } from "../agent/lib/logs.ts";
import { gatewayModel } from "../agent/lib/model.ts";
import { exceptionEvent, forwardErrors } from "../agent/lib/posthog.ts";
import { forwardWarnings, type WarningRecord } from "../agent/lib/telemetry.ts";

// ORY-247: what a failing model call put in eve's stdout (CloudWatch).
const SYSTEM = "You are Atlas, working for privacy-canary@example.test";
const SAID = "Quillon Canaryfield here, my code is 731942";
const ERROR_ID = "3b241101-e2bb-4255-8caf-4136c566a962";

/** The error the AI SDK throws when the gateway answers 401: it holds the whole request. */
async function gatewayRefusal(): Promise<Error> {
  const fetchFn = (async () =>
    new Response(
      JSON.stringify({ error: { message: `Unauthorized: ${SAID}`, type: "authentication_error" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  let caught: unknown;
  const r = streamText({
    model: gatewayModel("https://gateway.example/compat", "cf-token", "dynamic/route", fetchFn),
    system: SYSTEM,
    prompt: SAID,
    maxRetries: 0,
    onError: ({ error }) => {
      caught = error;
    },
  });
  try {
    await r.text;
  } catch (e) {
    caught ??= e;
  }
  assert.ok(caught instanceof Error);
  return caught;
}

/** How eve's logger renders an Error field (`formatError` in eve's internal/logging.js). */
function evesRendering(e: Error) {
  const detail = inspect(e, {
    breakLength: Infinity,
    compact: false,
    depth: 10,
    maxStringLength: 8192,
  });
  return { errorId: ERROR_ID, message: e.message, name: e.name, detail };
}

function fakeConsole() {
  const printed: string[] = [];
  const line =
    (level: string) =>
    (...a: unknown[]) =>
      printed.push(`${level} ${format(...a)}`);
  const target = {
    debug: line("debug"),
    log: line("log"),
    info: line("info"),
    warn: line("warn"),
    error: line("error"),
  };
  return { printed, target };
}

test("a failing model call prints no prompt or message text, only ids, name and status", async () => {
  const e = await gatewayRefusal();
  // The leak itself: eve's rendering of this error carries the system prompt and the message.
  assert.ok(evesRendering(e).detail.includes(SYSTEM));
  assert.ok(evesRendering(e).detail.includes(SAID));

  const { printed, target } = fakeConsole();
  scrubConsole(target);
  const ids = { errorId: ERROR_ID, sessionId: "ses_1", turnId: "turn_1" };
  // eve's tool-loop lines, and nitro's unhandled-rejection line.
  target.error("[eve:harness.tool-loop] tool-loop stream error", { error: evesRendering(e) });
  target.warn("[eve:harness.tool-loop] model call failed transiently — retrying", {
    attempt: 1,
    ...ids,
    error: evesRendering(e),
  });
  target.error("[eve:harness.tool-loop] model call failed terminally", {
    ...ids,
    details: {
      apiErrorMessage: `Unauthorized: ${SAID}`,
      statusCode: 401,
      upstreamMessage: SAID,
      upstreamType: "authentication_error",
      responseBodySnippet: SAID,
    },
  });
  target.error("[unhandledRejection]", e);

  assert.equal(printed.length, 4);
  for (const p of printed) {
    for (const text of [SYSTEM, SAID, "privacy-canary", "Canaryfield", "731942", "requestBody"]) {
      assert.ok(!p.includes(text), `${text} printed in: ${p}`);
    }
    assert.match(p, /401/);
  }
  assert.match(printed[0] ?? "", new RegExp(ERROR_ID));
  assert.match(printed[0] ?? "", /AI_APICallError/);
  // Code frames stay, so the line still says where it failed.
  assert.match(printed[0] ?? "", /at async postToApi \(file:\/\/\/.*provider-utils/);
  assert.match(printed[1] ?? "", /attempt: 1/);
  assert.match(printed[2] ?? "", /authentication_error/);
  assert.match(printed[3] ?? "", /AI_APICallError/);
});

test("every level is scrubbed, and lines without errors print as they were", () => {
  const { printed, target } = fakeConsole();
  scrubConsole(target);
  const fields = { sessionId: "ses_1", attempt: 2, disabled: ["web_search"] };
  for (const level of ["debug", "log", "info", "warn", "error"] as const) {
    target[level](`[eve:runtime] ${level}`, fields, { error: new Error(SAID) });
  }
  assert.deepEqual(
    printed.map((p) => p.split(" ")[0]),
    ["debug", "log", "info", "warn", "error"],
  );
  for (const p of printed) {
    assert.ok(!p.includes(SAID), p);
    assert.ok(p.includes(format(fields)), p);
  }
});

test("only an error's id, name, status and frames survive", () => {
  const e = Object.assign(new TypeError(SAID), { statusCode: 429, url: "https://x/?q=1" });
  const [error, fields] = scrubLogArgs([e, { error: { errorId: "not-a-uuid", name: SAID } }]);
  assert.deepEqual(Object.keys(error as object).sort(), ["detail", "name", "statusCode"]);
  assert.equal((error as { name: string }).name, "TypeError");
  assert.equal((error as { statusCode: number }).statusCode, 429);
  assert.match((error as { detail: string }).detail, /^TypeError\n {4}at /);
  // A name that isn't code-shaped, or an id that isn't a uuid, is not printed.
  assert.deepEqual(fields, { error: { name: "Error", detail: "Error" } });
});

test("the PostHog and OTLP forwarders still read the error's id and frames, in either order", () => {
  const line = () => [
    "[eve:harness.tool-loop] tool-loop stream error",
    { error: evesRendering(new TypeError(SAID)) },
  ];
  for (const scrubFirst of [true, false]) {
    const { target } = fakeConsole();
    const reported: unknown[][] = [];
    const exported: WarningRecord[] = [];
    if (scrubFirst) scrubConsole(target);
    forwardErrors((args) => reported.push([...args]), target);
    forwardWarnings((r) => exported.push(r), target);
    if (!scrubFirst) scrubConsole(target);
    target.error(...line());

    const [exception] = exceptionEvent(reported[0] ?? []).properties.$exception_list as {
      type: string;
      stacktrace?: { frames: unknown[] };
    }[];
    assert.equal(exception?.type, "TypeError");
    assert.ok((exception?.stacktrace?.frames.length ?? 0) > 0, `scrubFirst=${scrubFirst}`);
    assert.deepEqual(exported[0]?.attributes, { "eve.error.id": ERROR_ID });
  }
});

test("a line that can't be scrubbed prints its message only", () => {
  const { printed, target } = fakeConsole();
  scrubConsole(target);
  const hostile = {
    get error() {
      throw new Error(SAID);
    },
  };
  target.error("[eve:runtime] x", hostile, SAID);
  assert.deepEqual(printed, ["error [eve:runtime] x"]);
});

test("the scrub is always on, whatever telemetry is configured", async () => {
  const file = await import("../agent/instrumentation/scrub-logs.ts");
  const provider = file.default as unknown as { setup?: unknown; tracePolicy: () => unknown };
  assert.notDeepEqual(provider, disableInstrumentation());
  assert.equal(typeof provider.setup, "function");
  assert.deepEqual(provider.tracePolicy(), { emit: false });
});
