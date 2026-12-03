import assert from "node:assert/strict";
import { createPublicKey } from "node:crypto";
import { test } from "node:test";
import { readAssertion } from "../agent/lib/assertion.ts";
import { listTools } from "../agent/lib/core.ts";
import { grantFrom } from "../agent/lib/state.ts";
import { type Attempt, shortfalls, summarize, table } from "../evals/compare.ts";
import { EVAL_CALLER, startFakeCore } from "../evals/world/core.ts";
import { modelEnv, modelId } from "../evals/world/model.ts";

const now = () => Math.floor(Date.now() / 1000);

test("the fake core lists every core tool as run, for its own tokens only", async () => {
  const core = await startFakeCore();
  try {
    const listing = await listTools(`${core.url}/mcp`, core.turnToken());
    assert.equal(listing.get("directory.resolve"), "run");
    assert.equal(listing.get("ask_member"), "run");
    assert.ok(listing.size >= 20);
    const other = await startFakeCore();
    // Another run's key is a forger's key here.
    await assert.rejects(listTools(`${core.url}/mcp`, other.turnToken()), /401/);
    await other.close();
  } finally {
    await core.close();
  }
});

test("the fake core's turn tokens verify under its key, as the eval caller", async () => {
  const core = await startFakeCore();
  try {
    const key = createPublicKey(core.publicKeyPem);
    const a = readAssertion(core.turnToken(), key);
    assert.equal(a?.purpose, "turn");
    assert.equal(a?.tenant, EVAL_CALLER.tenant);
    assert.equal(a?.member, EVAL_CALLER.member);
    assert.ok((a?.expires_at ?? 0) > now());
    // The registry answers a started session with a grant eve accepts for the same caller.
    const post = (path: string, body: object) =>
      fetch(`${core.url}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${core.turnToken()}` },
        body: JSON.stringify(body),
      }).then((r) => r.json());
    const started = await post("/private/v1/sessions/report", { event: "session.started" });
    assert.equal(grantFrom(started, key, a).member, EVAL_CALLER.member);
    assert.deepEqual(await post("/private/v1/sessions/report", { event: "turn.settled" }), {});
    const renewed = await post("/private/v1/assertions/renew", { session_id: "s" });
    assert.equal(grantFrom(renewed, key, a).member, EVAL_CALLER.member);
  } finally {
    await core.close();
  }
});

test("the fake core runs no tool: an unstubbed call fails and is recorded", async () => {
  const core = await startFakeCore();
  try {
    const res = await fetch(`${core.url}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${core.turnToken()}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "ask_member", arguments: { member: "ana-shah", question: "hi" } },
      }),
    });
    const body = (await res.json()) as { result: { isError: boolean } };
    assert.equal(body.result.isError, true);
    assert.deepEqual(core.unstubbedCalls, ["ask_member"]);
  } finally {
    await core.close();
  }
});

test("the model under test is a tier from env or a gateway id, alone with no fallback", () => {
  const env = {
    MANDATE_MODEL_DEFAULT: "dynamic/default",
    MANDATE_MODEL_FALLBACK: "dynamic/backup",
    MANDATE_MODEL_FAST: "vertex/flash",
    MANDATE_MODEL_FAST_FALLBACK: "dynamic/default",
  };
  assert.equal(modelId(env, "default"), "dynamic/default");
  assert.equal(modelId(env, "fallback"), "dynamic/backup");
  assert.equal(modelId(env, "fast"), "vertex/flash");
  assert.equal(modelId(env, "bedrock/some-model"), "bedrock/some-model");
  assert.equal(modelId({}, "fast"), undefined);
  // A fallback would answer for a stalled candidate and hide its failures.
  assert.deepEqual(modelEnv(env, "fast"), {
    MANDATE_MODEL_DEFAULT: "vertex/flash",
    MANDATE_MODEL_FALLBACK: undefined,
    MANDATE_MODEL_FAST: undefined,
    MANDATE_MODEL_FAST_FALLBACK: undefined,
  });
});

function attempt(id: string, verdict: string, ms = 2000): Attempt {
  return {
    id,
    verdict,
    startedAt: "2026-12-03T00:00:00.000Z",
    completedAt: new Date(ms).toISOString().replace("1970-01-01", "2026-12-03"),
  };
}

test("a comparison counts pass rate and mean time per case, leaving skips out of the rate", () => {
  const r = summarize([
    attempt("a", "passed", 1000),
    attempt("a", "failed", 3000),
    attempt("a", "errored", 2000),
    attempt("b", "skipped", 0),
  ]);
  assert.deepEqual(r.get("a"), { passed: 1, ran: 3, skipped: 0, seconds: 2 });
  assert.deepEqual(r.get("b"), { passed: 0, ran: 0, skipped: 1, seconds: 0 });
  assert.match(table([["m", r]]), /\| a \| 1\/3 · 2\.0s \|/);
  assert.match(table([["m", r]]), /\| b \| skipped \|/);
});

test("a candidate meets the bar only when no case passes less often than on the baseline", () => {
  const base = summarize([attempt("a", "passed"), attempt("a", "passed"), attempt("b", "failed")]);
  const same = summarize([attempt("a", "passed"), attempt("a", "passed"), attempt("b", "failed")]);
  assert.deepEqual(shortfalls(base, same), []);
  const worse = summarize([attempt("a", "passed"), attempt("a", "failed"), attempt("b", "passed")]);
  assert.deepEqual(shortfalls(base, worse), ["a: below the baseline"]);
  // A skipped or missing case is no evidence: the bar needs every attempt to run.
  const skipped = summarize([attempt("a", "skipped"), attempt("b", "passed")]);
  assert.deepEqual(shortfalls(base, skipped), ["a: did not run every attempt"]);
  assert.deepEqual(shortfalls(base, summarize([attempt("a", "passed")])), [
    "b: did not run every attempt",
  ]);
});
