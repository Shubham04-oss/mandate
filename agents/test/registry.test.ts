import assert from "node:assert/strict";
import type { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { readAssertion } from "../agent/lib/assertion.ts";
import { type Report, report } from "../agent/lib/registry.ts";
import {
  currentGrant,
  freshGrant,
  MIN_LEFT_SECS,
  postCore,
  renewGrant,
  type TurnGrant,
} from "../agent/lib/state.ts";
import {
  annRun,
  CONVERSATION,
  core,
  forger,
  NOW,
  OTHER_RUN,
  PEM,
  RUN,
  runTurn,
  signed,
  THREAD,
  turn,
} from "./tokens.ts";

const BASE = "http://core.internal:8080";
const forward = signed({
  tenant: "acme",
  member: "ann",
  agent: "ann-op",
  thread: THREAD,
  purpose: "forward",
  expires_at: NOW + 300,
});
const speaker = { token: forward, identity: readAssertion(forward, core.publicKey) };
const issued = turn({ conversation: CONVERSATION, expires_at: NOW + 300 });

interface Call {
  url: string;
  auth: string | null;
  body: unknown;
}

function coreAnswering(status: number, body: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

const started: Report = {
  event: "turn.started",
  session_id: "wrun_1",
  channel: "channel:slack",
  continuation_token: "slack:C1:1.0",
  turn_id: "turn_1",
};

test("a started turn is reported with the speaker's token and returns their turn token", async () => {
  const calls: Call[] = [];
  const grant = await report(started, speaker, null, {
    base: BASE,
    key: core.publicKey,
    fetch: coreAnswering(200, { conversation: CONVERSATION, assertion: issued }, calls),
  });
  assert.deepEqual(grant, { token: issued, expires_at: NOW + 300, member: "ann" });
  assert.equal(calls[0]?.url, `${BASE}/private/v1/sessions/report`);
  assert.equal(calls[0]?.auth, `Bearer ${forward}`);
  assert.deepEqual(calls[0]?.body, started);
});

test("a failed report fails the turn", async () => {
  const deps = { base: BASE, key: core.publicKey };
  for (const f of [
    coreAnswering(403, { error: { code: "binding" } }),
    coreAnswering(500, {}),
    (async () => {
      throw new Error("connection refused");
    }) as typeof fetch,
  ]) {
    await assert.rejects(report(started, speaker, null, { ...deps, fetch: f }));
  }
  // No token to report with is a failure too.
  await assert.rejects(
    report(started, { token: null, identity: null }, null, {
      ...deps,
      fetch: coreAnswering(200, { assertion: issued }),
    }),
  );
});

test("a started report is refused unless the core returns a signed turn token for the speaker", async () => {
  for (const assertion of [
    undefined,
    "garbage",
    turn({}, forger.privateKey),
    turn({ purpose: "forward" }),
    turn({ purpose: "answer" }),
    turn({ member: "bob" }),
  ]) {
    await assert.rejects(
      report(started, speaker, null, {
        base: BASE,
        key: core.publicKey,
        fetch: coreAnswering(200, { assertion }),
      }),
      String(assertion),
    );
  }
});

test("a settled turn is reported with the held turn token and returns nothing", async () => {
  const calls: Call[] = [];
  const held = { token: issued, expires_at: NOW + 300, member: "ann" };
  const got = await report({ ...started, event: "turn.settled" }, speaker, held, {
    base: BASE,
    key: core.publicKey,
    fetch: coreAnswering(200, {}, calls),
  });
  assert.equal(got, null);
  assert.equal(calls[0]?.auth, `Bearer ${issued}`);
});

test("a session's end is reported with the held token as it is, however long expired", async () => {
  const calls: Call[] = [];
  // eve ends an idle session days after its last turn; the core accepts the old token for this.
  const old = turn({ conversation: CONVERSATION, expires_at: NOW - 30 * 86_400 });
  const held = { token: old, expires_at: NOW - 30 * 86_400, member: "ann" };
  const ended: Report = {
    event: "session.ended",
    session_id: "wrun_1",
    channel: "channel:slack",
    continuation_token: "slack:C1:1.0",
  };
  const got = await report(ended, { token: null, identity: null }, held, {
    base: BASE,
    key: core.publicKey,
    fetch: coreAnswering(200, {}, calls),
  });
  assert.equal(got, null);
  assert.equal(calls[0]?.auth, `Bearer ${old}`);
  assert.deepEqual(calls[0]?.body, ended);
});

const ann = readAssertion(issued, core.publicKey);
const held: TurnGrant = { token: issued, expires_at: NOW + 300, member: "ann" };
const never = async (): Promise<TurnGrant> => {
  throw new Error("must not renew");
};

test("a fresh held grant is used as it is", async () => {
  assert.equal(await freshGrant(ann, held, NOW, never), held);
});

test("a grant with under 30 s left is renewed first", async () => {
  const renewed = { ...held, expires_at: NOW + 600 };
  const got = await freshGrant(ann, held, NOW + 300 - MIN_LEFT_SECS + 1, async () => renewed);
  assert.equal(got, renewed);
});

test("another member's grant, no grant, or no member caller is refused", async () => {
  const bob = ann && { ...ann, member: "bob" };
  await assert.rejects(freshGrant(bob, held, NOW, never));
  await assert.rejects(freshGrant(ann, null, NOW, never));
  await assert.rejects(freshGrant(null, held, NOW, never));
});

const runForward = signed({ ...annRun, thread: THREAD, purpose: "forward" });
const runSpeaker = { token: runForward, identity: readAssertion(runForward, core.publicKey) };
const runIssued = runTurn();

test("a scheduled run's started turn gets that run's turn token and nothing else", async () => {
  const deps = { base: BASE, key: core.publicKey };
  const grant = await report(started, runSpeaker, null, {
    ...deps,
    fetch: coreAnswering(200, { assertion: runIssued }),
  });
  assert.deepEqual(grant, { token: runIssued, expires_at: NOW + 300, run: RUN });
  // A member's token, or another run's, never becomes this run's grant.
  for (const assertion of [turn(), runTurn({ run: OTHER_RUN })]) {
    await assert.rejects(
      report(started, runSpeaker, null, { ...deps, fetch: coreAnswering(200, { assertion }) }),
    );
  }
});

test("a run's grant serves only that run; a member's only that member", async () => {
  const run = readAssertion(runIssued, core.publicKey);
  const runHeld: TurnGrant = { token: runIssued, expires_at: NOW + 300, run: RUN };
  assert.equal(await freshGrant(run, runHeld, NOW, never), runHeld);
  const otherRun = run && { ...run, run: OTHER_RUN };
  await assert.rejects(freshGrant(otherRun, runHeld, NOW, never));
  // A member speaking in a run's session never uses the run's token, nor the run a member's.
  await assert.rejects(freshGrant(ann, runHeld, NOW, never));
  await assert.rejects(freshGrant(run, held, NOW, never));
  // Renewal keeps the run: the core must answer with the same run's token.
  const next = runTurn({ expires_at: NOW + 600 });
  const renewed = await renewGrant(
    BASE,
    "wrun_1",
    runHeld,
    core.publicKey,
    coreAnswering(200, { assertion: next }),
  );
  assert.deepEqual(renewed, { token: next, expires_at: NOW + 600, run: RUN });
  const wrong = coreAnswering(200, { assertion: turn({ expires_at: NOW + 600 }) });
  await assert.rejects(renewGrant(BASE, "wrun_1", runHeld, core.publicKey, wrong));
});

test("renewal posts the held token and the session, and checks what comes back", async () => {
  const calls: Call[] = [];
  const next = turn({ expires_at: NOW + 600 });
  const got = await renewGrant(
    BASE,
    "wrun_1",
    held,
    core.publicKey,
    coreAnswering(200, { assertion: next, expires_at: NOW + 600 }, calls),
  );
  assert.deepEqual(got, { token: next, expires_at: NOW + 600, member: "ann" });
  assert.equal(calls[0]?.url, `${BASE}/private/v1/assertions/renew`);
  assert.equal(calls[0]?.auth, `Bearer ${issued}`);
  assert.deepEqual(calls[0]?.body, { session_id: "wrun_1" });
  const other = coreAnswering(200, { assertion: turn({ member: "bob" }) });
  await assert.rejects(renewGrant(BASE, "wrun_1", held, core.publicKey, other));
  await assert.rejects(renewGrant(BASE, "wrun_1", held, core.publicKey, coreAnswering(403, {})));
});

test("a core call never follows a redirect with its bearer", async () => {
  let redirect: RequestRedirect | undefined;
  await postCore("http://core/x", "tok", {}, (async (_u: string, init?: RequestInit) => {
    redirect = init?.redirect;
    return new Response("{}");
  }) as typeof fetch);
  assert.equal(redirect, "error");
});

/** Runs `fn` in a bare eve context (the global store eve keeps it in), as eve runs a hook. */
function inEveContext<T>(fn: () => Promise<T>): Promise<T> {
  const values = new Map<string, unknown>();
  const context = {
    ensure(k: { name: string }, init: () => unknown) {
      if (!values.has(k.name)) values.set(k.name, init());
      return values.get(k.name);
    },
    set(k: { name: string }, v: unknown) {
      values.set(k.name, v);
      return v;
    },
  };
  const store = (globalThis as unknown as Record<symbol, AsyncLocalStorage<unknown>>)[
    Symbol.for("eve.context-storage")
  ];
  assert.ok(store, "eve's context store");
  return store.run({ context }, fn);
}

test("with only the core's private URL (channels off) the hook reports and the turn renews", async () => {
  const saved = {
    url: process.env.MANDATE_CORE_PRIVATE_URL,
    key: process.env.MANDATE_CHANNEL_PROXY_KEY,
  };
  const savedFetch = globalThis.fetch;
  process.env.MANDATE_ASSERTION_PUBLIC_KEY ??= PEM;
  process.env.MANDATE_CORE_PRIVATE_URL = `${BASE}/`;
  delete process.env.MANDATE_CHANNEL_PROXY_KEY;
  const calls: Call[] = [];
  const renewed = turn({ conversation: CONVERSATION, expires_at: NOW + 600 });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
    });
    const answer = url.endsWith("/renew")
      ? { assertion: renewed, expires_at: NOW + 600 }
      : { conversation: CONVERSATION, assertion: issued, expires_at: NOW + 300 };
    return new Response(JSON.stringify(answer));
  }) as typeof fetch;
  try {
    const { default: hook } = await import("../agent/hooks/registry.ts");
    const events = hook.events as Record<string, (e: unknown, ctx: unknown) => Promise<void>>;
    // A web turn: eve's HTTP channel, the core's own turn token as the caller.
    const web = turn({ conversation: CONVERSATION, expires_at: NOW + 300 });
    const session = { id: "wrun_1", auth: { current: { attributes: { assertion: web } } } };
    const ctx = { session, channel: { kind: "http" } };
    const grant = await inEveContext(async () => {
      await events["turn.started"]?.({ data: { turnId: "turn_1" } }, ctx);
      // The issued token is long expired by the wall clock (an approval decided late): renewed.
      return currentGrant(session);
    });
    assert.deepEqual(grant, { token: renewed, expires_at: NOW + 600, member: "ann" });
    assert.deepEqual(
      calls.map((c) => [c.url, c.auth]),
      [
        [`${BASE}/private/v1/sessions/report`, `Bearer ${web}`],
        [`${BASE}/private/v1/assertions/renew`, `Bearer ${issued}`],
      ],
    );
    assert.deepEqual(calls[0]?.body, {
      event: "turn.started",
      session_id: "wrun_1",
      channel: "http",
      turn_id: "turn_1",
    });
    assert.deepEqual(calls[1]?.body, { session_id: "wrun_1" });
  } finally {
    globalThis.fetch = savedFetch;
    for (const [name, v] of [
      ["MANDATE_CORE_PRIVATE_URL", saved.url],
      ["MANDATE_CHANNEL_PROXY_KEY", saved.key],
    ] as const) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  }
});

test("a scheduled run's turn reports and renews through the registry, as the run", async () => {
  const saved = process.env.MANDATE_CORE_PRIVATE_URL;
  const savedFetch = globalThis.fetch;
  process.env.MANDATE_ASSERTION_PUBLIC_KEY ??= PEM;
  process.env.MANDATE_CORE_PRIVATE_URL = BASE;
  const calls: Call[] = [];
  const renewed = runTurn({ expires_at: NOW + 600 });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: new Headers(init?.headers).get("authorization"), body: null });
    const answer = url.endsWith("/renew")
      ? { assertion: renewed, expires_at: NOW + 600 }
      : { conversation: CONVERSATION, assertion: runIssued, expires_at: NOW + 300 };
    return new Response(JSON.stringify(answer));
  }) as typeof fetch;
  try {
    const { default: hook } = await import("../agent/hooks/registry.ts");
    const events = hook.events as Record<string, (e: unknown, ctx: unknown) => Promise<void>>;
    // The run's own turn token is the caller; the registry's issued token is what renews.
    const own = runTurn();
    const session = { id: "wrun_2", auth: { current: { attributes: { assertion: own } } } };
    const ctx = { session, channel: { kind: "http" } };
    const grant = await inEveContext(async () => {
      await events["turn.started"]?.({ data: { turnId: "turn_1" } }, ctx);
      return currentGrant(session);
    });
    assert.deepEqual(grant, { token: renewed, expires_at: NOW + 600, run: RUN });
    assert.deepEqual(
      calls.map((c) => [c.url, c.auth]),
      [
        [`${BASE}/private/v1/sessions/report`, `Bearer ${own}`],
        [`${BASE}/private/v1/assertions/renew`, `Bearer ${runIssued}`],
      ],
    );
    // With no registry grant held, a caller's own token never stands in (the old fallback).
    await inEveContext(async () => {
      for (const t of [own, issued, turn({}, forger.privateKey)]) {
        const s = { id: "wrun_3", auth: { current: { attributes: { assertion: t } } } };
        await assert.rejects(currentGrant(s));
      }
    });
  } finally {
    globalThis.fetch = savedFetch;
    if (saved === undefined) delete process.env.MANDATE_CORE_PRIVATE_URL;
    else process.env.MANDATE_CORE_PRIVATE_URL = saved;
  }
});
