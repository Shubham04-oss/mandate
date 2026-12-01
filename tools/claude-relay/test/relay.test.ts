import assert from "node:assert/strict";
import { test } from "node:test";
import relay, { pick, signed, targets } from "../src/relay.ts";

const PROJECT = "proj-mandate";
const env = { PROJECT_ID: PROJECT, LINEAR_WEBHOOK_SECRET: "s3cret", ROUTINE_ID: "trig_x", ROUTINE_TOKEN: "tok" };
const label = { id: "lbl-auto", name: "claude-auto" };
const now = 1_000_000_000;
const added = (over = {}) => ({
  type: "Issue",
  action: "update",
  webhookTimestamp: now,
  data: { identifier: "ORY-123", projectId: PROJECT, labels: [label] },
  updatedFrom: { labelIds: [] },
  ...over,
});

async function sign(body: string, secret = env.LINEAR_WEBHOOK_SECRET) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

test("the label just added to a project issue fires for that issue", () => {
  assert.deepEqual(pick(added(), env, now), { issue: "ORY-123", core: false });
  assert.deepEqual(pick(added({ action: "create", updatedFrom: undefined }), env, now), { issue: "ORY-123", core: false });
  const both = { identifier: "ORY-123", projectId: PROJECT, labels: [label, { id: "lbl-core", name: "claude-core" }] };
  assert.deepEqual(pick(added({ data: both }), env, now), { issue: "ORY-123", core: true });
});

test("anything else fires nothing", () => {
  // already labelled before this change: a later edit doesn't re-fire
  assert.equal(pick(added({ updatedFrom: { labelIds: ["lbl-auto"] } }), env, now), null);
  // an update that didn't touch labels
  assert.equal(pick(added({ updatedFrom: { title: "x" } }), env, now), null);
  assert.equal(pick(added({ data: { identifier: "ORY-123", projectId: "other", labels: [label] } }), env, now), null);
  assert.equal(pick(added({ data: { identifier: "ORY-123", projectId: PROJECT, labels: [] } }), env, now), null);
  assert.equal(pick(added({ data: { identifier: "ORY-1; rm -rf", projectId: PROJECT, labels: [label] } }), env, now), null);
  assert.equal(pick(added({ type: "Comment" }), env, now), null);
  assert.equal(pick(added({ action: "remove" }), env, now), null);
  // stale or replayed delivery
  assert.equal(pick(added({ webhookTimestamp: now - 120_000 }), env, now), null);
  assert.equal(pick(added({ webhookTimestamp: undefined }), env, now), null);
});

test("only Linear's signature over the exact body is accepted", async () => {
  const body = JSON.stringify(added());
  assert.equal(await signed(body, await sign(body), env.LINEAR_WEBHOOK_SECRET), true);
  assert.equal(await signed(`${body} `, await sign(body), env.LINEAR_WEBHOOK_SECRET), false);
  assert.equal(await signed(body, await sign(body, "wrong"), env.LINEAR_WEBHOOK_SECRET), false);
  assert.equal(await signed(body, null, env.LINEAR_WEBHOOK_SECRET), false);
  assert.equal(await signed(body, await sign(body), ""), false);
});

test("a signed, matching webhook fires the routine with the issue id only", async (t) => {
  const calls: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(null, { status: 200 });
  });
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "log", () => {});
  const body = JSON.stringify(added());
  const req = new Request("https://relay/", { method: "POST", body, headers: { "linear-signature": await sign(body) } });
  const res = await relay.fetch(req, env);
  assert.equal(res.status, 202);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/claude_code/routines/trig_x/fire");
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), "Bearer tok");
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { text: "ORY-123" });
});

test("unsigned requests are refused and never fire", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 200 }));
  const body = JSON.stringify(added());
  const unsigned = await relay.fetch(new Request("https://relay/", { method: "POST", body }), env);
  assert.equal(unsigned.status, 401);
  const get = await relay.fetch(new Request("https://relay/"), env);
  assert.equal(get.status, 405);
  assert.equal(fetchMock.mock.callCount(), 0);
});

const four = {
  ...env,
  WORKERS: "1,2,3,4",
  CORE_WORKER: "1",
  W1_ID: "trig_1", W1_TOKEN: "t1",
  W2_ID: "trig_2", W2_TOKEN: "t2",
  W3_ID: "trig_3", W3_TOKEN: "t3",
  W4_ID: "trig_4", W4_TOKEN: "t4",
};
const workers = (issue: string, core = false, e: Record<string, string | undefined> = four) =>
  targets({ issue, core }, e as typeof four).map((t) => t.worker);

test("an issue's home worker is its number mod the worker count, then the rest in order", () => {
  assert.deepEqual(workers("ORY-156"), ["1", "2", "3", "4"]);
  assert.deepEqual(workers("ORY-157"), ["2", "3", "4", "1"]);
  assert.deepEqual(workers("ORY-159"), ["4", "1", "2", "3"]);
  assert.deepEqual(targets({ issue: "ORY-157", core: false }, four)[0], { worker: "2", id: "trig_2", token: "t2" });
});

test("core issues go only to the core worker", () => {
  assert.deepEqual(workers("ORY-158", true), ["1"]);
  // without a core worker set, core issues spread like any other
  assert.deepEqual(workers("ORY-158", true, { ...four, CORE_WORKER: undefined }), ["3", "4", "1", "2"]);
  // a core worker that isn't in WORKERS fires nothing rather than racing on migrations
  assert.deepEqual(workers("ORY-158", true, { ...four, CORE_WORKER: "9" }), []);
});

test("workers without both secrets are skipped; no WORKERS falls back to the single routine", () => {
  assert.deepEqual(workers("ORY-157", false, { ...four, W2_TOKEN: undefined }), ["3", "4", "1"]);
  assert.deepEqual(workers("ORY-157", false, { ...four, WORKERS: "1, 2,bad-name" }), ["2", "1"]);
  assert.deepEqual(targets({ issue: "ORY-1", core: false }, env), [{ worker: "default", id: "trig_x", token: "tok" }]);
  // worker 1 reuses the original routine's secrets when it has no W1_* of its own
  const legacy = { ...four, W1_ID: undefined, W1_TOKEN: undefined };
  assert.deepEqual(targets({ issue: "ORY-156", core: false }, legacy)[0], { worker: "1", id: "trig_x", token: "tok" });
  assert.deepEqual(targets({ issue: "ORY-1", core: false }, { ...env, ROUTINE_TOKEN: undefined } as typeof env), []);
});

test("a failed fire fails over to the next worker; all failing returns 502 so Linear retries", async (t) => {
  const urls: string[] = [];
  let ok = "trig_4";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    if (url.includes("trig_3")) throw new Error("network");
    return new Response(null, { status: url.includes(ok) ? 200 : 429 });
  });
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "log", () => {});
  const send = async (issue: string) => {
    const body = JSON.stringify(added({ data: { identifier: issue, projectId: PROJECT, labels: [label] } }));
    return relay.fetch(new Request("https://relay/", { method: "POST", body, headers: { "linear-signature": await sign(body) } }), four);
  };
  // ORY-157: home is 2 (429), then 3 (network error), then 4 fires
  assert.equal((await send("ORY-157")).status, 202);
  assert.deepEqual(urls.map((u) => u.split("/")[6]), ["trig_2", "trig_3", "trig_4"]);
  urls.length = 0;
  ok = "none";
  assert.equal((await send("ORY-157")).status, 502);
  assert.equal(urls.length, 4);
});
