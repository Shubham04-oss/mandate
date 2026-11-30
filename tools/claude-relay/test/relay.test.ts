import assert from "node:assert/strict";
import { test } from "node:test";
import relay, { pick, signed } from "../src/relay.ts";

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
  assert.equal(pick(added(), env, now), "ORY-123");
  assert.equal(pick(added({ action: "create", updatedFrom: undefined }), env, now), "ORY-123");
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
