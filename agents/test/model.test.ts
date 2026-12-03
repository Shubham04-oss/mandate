import assert from "node:assert/strict";
import { test } from "node:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { context, trace } from "@opentelemetry/api";
import { APICallError, generateText, jsonSchema, streamText, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  activeTraceId,
  aigMetadata,
  FIRST_TOKEN_MS,
  type FirstToken,
  firstTokenMs,
  gatewayModel,
  testModel,
  tierModel,
  tierModels,
  withFirstToken,
  withMetadata,
  worthFallback,
} from "../agent/lib/model.ts";
import { StackContextManager } from "./stack-context.ts";

const URL = "https://gateway.example/v1/acct/gw/compat";

function sse(...chunks: object[]): Response {
  const body = [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join(
    "",
  );
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const chunk = (delta: object, finish_reason: string | null = null, usage?: object) => ({
  id: "c1",
  object: "chat.completion.chunk",
  created: 0,
  model: "dynamic/route",
  choices: [{ index: 0, delta, finish_reason }],
  ...(usage && { usage }),
});

test("a streamed turn goes to the gateway's chat completions with only the gateway token", async () => {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)),
    });
    return sse(
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "lookup", arguments: '{"q":"x"}' },
          },
        ],
      }),
      chunk({}, "tool_calls", { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }),
    );
  }) as typeof fetch;

  const result = streamText({
    model: gatewayModel(URL, "cf-token", "dynamic/route", fetchFn),
    prompt: "hi",
    tools: {
      lookup: tool({
        inputSchema: jsonSchema<{ q: string }>({
          type: "object",
          properties: { q: { type: "string" } },
          required: ["q"],
        }),
      }),
    },
  });
  const calls = await result.toolCalls;

  assert.equal(seen.length, 1);
  const [req] = seen;
  assert.equal(req.url, `${URL}/chat/completions`);
  assert.equal(req.headers.get("cf-aig-authorization"), "Bearer cf-token");
  assert.equal(req.headers.get("authorization"), null);
  // Prompts and replies are never stored in the gateway's logs.
  assert.equal(req.headers.get("cf-aig-collect-log-payload"), "false");
  // Never a cached reply from an identical earlier request.
  assert.equal(req.headers.get("cf-aig-skip-cache"), "true");
  assert.equal(req.body.model, "dynamic/route");
  assert.equal(req.body.stream, true);
  assert.deepEqual(req.body.stream_options, { include_usage: true });
  assert.equal((req.body.tools as { function: { name: string } }[])[0].function.name, "lookup");

  assert.deepEqual(
    calls.map((c) => [c.toolName, c.input]),
    [["lookup", { q: "x" }]],
  );
  assert.equal((await result.usage).inputTokens, 5);
});

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const ids = { tenant: "acme", agent: "op-ana", session: "wrun_01JX9Q7Z3K" };

test("cf-aig-metadata carries the ids and the trace id, nothing else", () => {
  assert.deepEqual(JSON.parse(aigMetadata(ids, TRACE) ?? ""), { ...ids, trace_id: TRACE });
  assert.deepEqual(JSON.parse(aigMetadata(ids, undefined) ?? ""), ids);
  const extra = { ...ids, member: "ana" } as typeof ids;
  assert.deepEqual(Object.keys(JSON.parse(aigMetadata(extra, TRACE) ?? "")).sort(), [
    "agent",
    "session",
    "tenant",
    "trace_id",
  ]);
});

test("anything that is not id-shaped is left out", () => {
  for (const bad of ["", "ana@example.com", "two words", "a".repeat(129), "x\ny", '{"a":1}', "ü"]) {
    assert.deepEqual(JSON.parse(aigMetadata({ ...ids, session: bad }, TRACE) ?? ""), {
      tenant: ids.tenant,
      agent: ids.agent,
      trace_id: TRACE,
    });
  }
  for (const bad of ["0".repeat(32), TRACE.toUpperCase(), TRACE.slice(1), `${TRACE}0`]) {
    assert.deepEqual(JSON.parse(aigMetadata(ids, bad) ?? ""), ids);
  }
});

test("with no ids and no trace there is no header", async () => {
  assert.equal(aigMetadata({}, undefined), null);
  let headers: Headers | undefined;
  const fetchFn = (async (_url: string, init: RequestInit) => {
    headers = new Headers(init.headers);
    return new Response("{}");
  }) as typeof fetch;
  await withMetadata(
    fetchFn,
    {},
    () => undefined,
  )("https://gw.example", {
    headers: { "cf-aig-authorization": "Bearer t" },
  });
  assert.equal(headers?.has("cf-aig-metadata"), false);
  assert.equal(headers?.get("cf-aig-authorization"), "Bearer t");
});

test("the trace id is the active span's, read per request", () => {
  context.setGlobalContextManager(new StackContextManager());
  try {
    assert.equal(activeTraceId(), undefined);
    const span = trace.wrapSpanContext({
      traceId: TRACE,
      spanId: "00f067aa0ba902b7",
      traceFlags: 1,
    });
    const inSpan = context.with(trace.setSpan(context.active(), span), activeTraceId);
    assert.equal(inSpan, TRACE);
    assert.equal(activeTraceId(), undefined);
  } finally {
    context.disable();
  }
});

test("every model request through the gateway carries the metadata", async () => {
  const seen: Headers[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    seen.push(new Headers(init.headers));
    return sse(chunk({ role: "assistant", content: "ok" }, "stop"));
  }) as typeof fetch;
  const model = gatewayModel(
    URL,
    "cf-token",
    "dynamic/route",
    withMetadata(fetchFn, ids, () => TRACE),
  );
  await streamText({ model, prompt: "hi" }).text;

  assert.equal(seen.length, 1);
  assert.equal(seen[0].get("cf-aig-authorization"), "Bearer cf-token");
  assert.deepEqual(JSON.parse(seen[0].get("cf-aig-metadata") ?? ""), { ...ids, trace_id: TRACE });
});

test("the test-only switch is off without its key, so production stays on the gateway", () => {
  assert.equal(testModel({}), null);
  assert.equal(testModel({ MANDATE_TEST_ANTHROPIC_API_KEY: "" }), null);
  assert.equal(testModel({ MANDATE_TEST_ANTHROPIC_MODEL: "claude-x" }), null);
});

test("with the test key, turns go straight to api.anthropic.com with that key", async () => {
  const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return Response.json({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }) as typeof fetch;
  const key = "sk-test-not-real";
  const before = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = "http://elsewhere.invalid";
  try {
    for (const [env, want] of [
      [{ MANDATE_TEST_ANTHROPIC_API_KEY: key }, "claude-sonnet-5-5"],
      [
        { MANDATE_TEST_ANTHROPIC_API_KEY: key, MANDATE_TEST_ANTHROPIC_MODEL: "claude-x" },
        "claude-x",
      ],
    ] as const) {
      seen.length = 0;
      const model = testModel(env, fetchFn);
      assert.ok(model);
      const { text } = await generateText({
        model,
        prompt: "hi",
        tools: { t: tool({ inputSchema: jsonSchema({ type: "object" }) }) },
      });
      assert.equal(text, "ok");
      assert.equal(seen.length, 1);
      // Never the container's ANTHROPIC_BASE_URL.
      assert.equal(seen[0].url, "https://api.anthropic.com/v1/messages");
      assert.equal(seen[0].headers.get("x-api-key"), key);
      assert.equal(seen[0].body.model, want);
      // Sonnet 5.5 rejects sampling overrides, forced tool choice and disabled thinking.
      for (const k of ["temperature", "top_p", "top_k", "thinking"]) {
        assert.equal(k in seen[0].body, false, k);
      }
      const choice = seen[0].body.tool_choice as { type: string } | undefined;
      assert.ok(choice === undefined || choice.type === "auto");
    }
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = before;
  }
});

test("a tier's model and fallback come from env; an unset fast tier is the default", () => {
  const env = { MANDATE_MODEL_DEFAULT: "dynamic/main", MANDATE_MODEL_FALLBACK: "" };
  assert.deepEqual(tierModels(env, "default"), { model: "dynamic/main", fallback: undefined });
  assert.deepEqual(tierModels(env, "fast"), { model: "dynamic/main", fallback: undefined });
  const both = { ...env, MANDATE_MODEL_FAST: "v/fast", MANDATE_MODEL_FAST_FALLBACK: "v/fast-2" };
  assert.deepEqual(tierModels(both, "fast"), { model: "v/fast", fallback: "v/fast-2" });
  assert.deepEqual(tierModels({ ...both, MANDATE_MODEL_FALLBACK: "v/b" }, "default"), {
    model: "dynamic/main",
    fallback: "v/b",
  });
});

test("the first-token deadline is 1 to 60 s, else the default", () => {
  assert.equal(firstTokenMs({}), FIRST_TOKEN_MS);
  assert.equal(firstTokenMs({ MANDATE_MODEL_FIRST_TOKEN_MS: "5000" }), 5000);
  for (const bad of ["999", "60001", "abc", "2.5", ""]) {
    assert.equal(firstTokenMs({ MANDATE_MODEL_FIRST_TOKEN_MS: bad }), FIRST_TOKEN_MS, bad);
  }
});

type Part = LanguageModelV4StreamPart;

const ANSWER: Part[] = [
  { type: "stream-start", warnings: [] },
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: "hi" },
  { type: "text-end", id: "t" },
  {
    type: "finish",
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  },
];

function answering(name: string, parts: Part[] = ANSWER) {
  const calls: (AbortSignal | undefined)[] = [];
  const model = new MockLanguageModelV4({
    modelId: name,
    doStream: async (o) => {
      calls.push(o.abortSignal);
      return {
        stream: new ReadableStream<Part>({
          start(c) {
            for (const p of parts) c.enqueue(p);
            c.close();
          },
        }),
      };
    },
  });
  return { model, calls };
}

/** Opens its stream, then says nothing until aborted. */
function stalling() {
  const calls: (AbortSignal | undefined)[] = [];
  const model = new MockLanguageModelV4({
    modelId: "slow",
    doStream: async (o) => {
      calls.push(o.abortSignal);
      return {
        stream: new ReadableStream<Part>({
          start: (c) => c.enqueue({ type: "stream-start", warnings: [] }),
        }),
      };
    },
  });
  return { model, calls };
}

async function textOf(model: Parameters<typeof streamText>[0]["model"], abortSignal?: AbortSignal) {
  const r = streamText({ model, prompt: "hello", abortSignal });
  return await r.text;
}

test("a primary that answers in time serves the call, timed, and the fallback is never called", async () => {
  const primary = answering("main");
  const fallback = answering("backup");
  const seen: FirstToken[] = [];
  const model = withFirstToken(primary.model, fallback.model, 1_000, (t) => seen.push(t));
  assert.equal(await textOf(model), "hi");
  assert.equal(fallback.calls.length, 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.fallback, false);
  assert.ok((seen[0]?.ms ?? -1) >= 0);
});

test("a primary silent past the deadline is cancelled and the fallback answers", async () => {
  const primary = stalling();
  const fallback = answering("backup");
  const seen: FirstToken[] = [];
  const model = withFirstToken(primary.model, fallback.model, 50, (t) => seen.push(t));
  assert.equal(await textOf(model), "hi");
  assert.equal(primary.calls[0]?.aborted, true);
  assert.equal(fallback.calls.length, 1);
  assert.equal(seen[0]?.fallback, true);
});

test("a primary that fails to start, or starts with an error, goes to the fallback", async () => {
  const fallback = answering("backup");
  const throwing = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error("502");
    },
  });
  assert.equal(await textOf(withFirstToken(throwing, fallback.model, 1_000)), "hi");
  const erroring = answering("main", [
    { type: "stream-start", warnings: [] },
    { type: "error", error: "overloaded" },
  ]);
  assert.equal(await textOf(withFirstToken(erroring.model, fallback.model, 1_000)), "hi");
  assert.equal(fallback.calls.length, 2);
});

test("without a fallback the primary is only timed: no deadline, its errors pass through", async () => {
  const seen: FirstToken[] = [];
  const primary = answering("main");
  assert.equal(
    await textOf(withFirstToken(primary.model, undefined, 1, (t) => seen.push(t))),
    "hi",
  );
  assert.equal(seen[0]?.fallback, false);
  const throwing = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error("502");
    },
  });
  const r = streamText({ model: withFirstToken(throwing, undefined, 1), prompt: "x" });
  await assert.rejects(Promise.resolve(r.text));
});

test("a call the turn already cancelled never reaches the fallback", async () => {
  const primary = stalling();
  const fallback = answering("backup");
  const ctrl = new AbortController();
  const model = withFirstToken(primary.model, fallback.model, 5_000);
  const pending = textOf(model, ctrl.signal);
  setTimeout(() => ctrl.abort(), 20);
  await assert.rejects(pending);
  assert.equal(fallback.calls.length, 0);
});

test("tierModel sends the tier's model, then its fallback, to the gateway", async () => {
  const models: string[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    models.push(body.model);
    if (body.model === "v/fast") return new Response("busy", { status: 503 });
    return sse(chunk({ role: "assistant", content: "ok" }), chunk({}, "stop"));
  }) as typeof fetch;
  const env = {
    MANDATE_AI_GATEWAY_URL: URL,
    MANDATE_AI_GATEWAY_KEY: "k",
    MANDATE_MODEL_DEFAULT: "dynamic/main",
    MANDATE_MODEL_FAST: "v/fast",
    MANDATE_MODEL_FAST_FALLBACK: "v/fast-2",
  };
  const r = streamText({ model: tierModel(env, "fast", fetchFn), prompt: "x", maxRetries: 0 });
  assert.equal(await r.text, "ok");
  assert.deepEqual(models, ["v/fast", "v/fast-2"]);
});

const apiError = (statusCode: number) =>
  new APICallError({ message: "m", url: "u", requestBodyValues: {}, statusCode });

test("only a timeout, dropped connection, 408, 429 or 5xx is worth the fallback", () => {
  for (const code of [408, 429, 500, 503])
    assert.equal(worthFallback(apiError(code)), true, `${code}`);
  for (const code of [400, 401, 403, 413])
    assert.equal(worthFallback(apiError(code)), false, `${code}`);
  assert.equal(worthFallback(new TypeError("fetch failed")), true);
});

test("a request the primary refused goes back to eve as it is, not to the fallback", async () => {
  const fallback = answering("backup");
  const refusing = new MockLanguageModelV4({
    doStream: async () => {
      throw apiError(400);
    },
  });
  const r = streamText({ model: withFirstToken(refusing, fallback.model, 1_000), prompt: "x" });
  await assert.rejects(Promise.resolve(r.text));
  assert.equal(fallback.calls.length, 0);
});

test("a call that starts with an error is not timed", async () => {
  const seen: FirstToken[] = [];
  const erroring = answering("main", [
    { type: "stream-start", warnings: [] },
    { type: "error", error: "overloaded" },
  ]);
  const r = streamText({
    model: withFirstToken(erroring.model, undefined, 1_000, (t) => seen.push(t)),
    prompt: "x",
    onError: () => {},
  });
  await Promise.resolve(r.text).catch(() => {});
  assert.equal(seen.length, 0);
});

test("a generated (unstreamed) call falls back too, as chat titles make", async () => {
  const models: string[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    models.push(body.model);
    if (body.model === "v/fast") return new Response("busy", { status: 503 });
    return Response.json({
      id: "c1",
      object: "chat.completion",
      created: 0,
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
  }) as typeof fetch;
  const env = {
    MANDATE_AI_GATEWAY_URL: URL,
    MANDATE_AI_GATEWAY_KEY: "k",
    MANDATE_MODEL_DEFAULT: "dynamic/main",
    MANDATE_MODEL_FAST: "v/fast",
    MANDATE_MODEL_FAST_FALLBACK: "v/fast-2",
  };
  const r = await generateText({
    model: tierModel(env, "fast", fetchFn),
    prompt: "x",
    maxRetries: 0,
  });
  assert.equal(r.text, "ok");
  assert.deepEqual(models, ["v/fast", "v/fast-2"]);
});
