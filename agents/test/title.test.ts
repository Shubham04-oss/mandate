import assert from "node:assert/strict";
import { test } from "node:test";
import { readAssertion } from "../agent/lib/assertion.ts";
import { CoreRefused } from "../agent/lib/core.ts";
import { gatewayModel } from "../agent/lib/model.ts";
import type { TurnGrant } from "../agent/lib/state.ts";
import {
  cleanTitle,
  sendTitle,
  suggestTitle,
  TITLE_ROUTE,
  titleGrant,
  titlePrompt,
} from "../agent/lib/title.ts";
import { CONVERSATION, core, NOW, runTurn, turn } from "./tokens.ts";

test("a model's answer becomes a short title", () => {
  assert.equal(cleanTitle("Trip to Goa"), "Trip to Goa");
  assert.equal(cleanTitle('  "trip to Goa."  '), "Trip to Goa");
  assert.equal(cleanTitle("Title: “Summing up example.com”!"), "Summing up example.com");
  assert.equal(cleanTitle("**Quarterly plan**\nHere is why I chose it"), "Quarterly plan");
  // Six words at most, 80 characters at most, one line.
  assert.equal(
    cleanTitle("one two three four five six seven eight"),
    "One two three four five six",
  );
  assert.equal([...(cleanTitle("é".repeat(200)) ?? "")].length, 80);
  assert.equal(cleanTitle("tab\there"), "Tab here");
  for (const nothing of ["", "   ", '""', "...", "Title:"]) assert.equal(cleanTitle(nothing), null);
});

test("the model reads only the start of the exchange", () => {
  const p = titlePrompt("x".repeat(5000), "z".repeat(5000));
  assert.equal(p.match(/x/g)?.length, 2000);
  assert.equal(p.match(/z/g)?.length, 2000);
});

const annTurn = turn({ conversation: CONVERSATION, expires_at: NOW + 300 });
const ann = readAssertion(annTurn, core.publicKey);
const held: TurnGrant = { token: annTurn, expires_at: NOW + 300, member: "ann" };

test("only a member's live web turn sends a title", () => {
  assert.equal(titleGrant(ann, "web", held, NOW), held);
  // Another channel's chat, no channel, no caller, no token: nothing is sent.
  assert.equal(titleGrant(ann, "slack", held, NOW), null);
  assert.equal(titleGrant(ann, undefined, held, NOW), null);
  assert.equal(titleGrant(null, "web", held, NOW), null);
  assert.equal(titleGrant(ann, "web", null, NOW), null);
  // A scheduled run's chat keeps the core's title.
  const run = readAssertion(runTurn(), core.publicKey);
  assert.equal(titleGrant(run, "web", { ...held, member: undefined, run: "r" }, NOW), null);
  // Another member's token, or an expired one, never stands in.
  assert.equal(titleGrant(ann, "web", { ...held, member: "bob" }, NOW), null);
  assert.equal(titleGrant(ann, "web", held, NOW + 300), null);
});

test("the title goes to the core with the turn token only, and never follows a redirect", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  await sendTitle("http://core.internal:8080", "tok", "Trip to Goa", fetchFn);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, `http://core.internal:8080${TITLE_ROUTE}`);
  assert.equal(new Headers(seen[0].init.headers).get("authorization"), "Bearer tok");
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { title: "Trip to Goa" });
  assert.equal(seen[0].init.redirect, "error");

  const refused = (async () => new Response(null, { status: 401 })) as typeof fetch;
  await assert.rejects(sendTitle("http://core", "tok", "x", refused), CoreRefused);
  const broken = (async () => new Response(null, { status: 500 })) as typeof fetch;
  await assert.rejects(sendTitle("http://core", "tok", "x", broken), /500/);
});

test("the title comes from one short model call through the gateway", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({
      id: "c1",
      object: "chat.completion",
      created: 0,
      model: "dynamic/route",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: '"Weekend trip to Goa."' },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }) as typeof fetch;
  const model = gatewayModel("https://gateway.example/compat", "gw", "dynamic/route", fetchFn);
  const title = await suggestTitle(model, "plan a weekend in goa", "Here is a plan…");
  assert.equal(title, "Weekend trip to Goa");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].max_tokens, 32);
  assert.match(JSON.stringify(bodies[0].messages), /plan a weekend in goa/);
});
