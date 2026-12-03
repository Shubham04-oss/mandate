import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { bodyHash, readAssertion, verifyAssertion } from "../agent/lib/assertion.ts";
import { CONVERSATION, RUN, THREAD } from "./tokens.ts";

// Keys are generated per run: no key material lives in the repo.
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519");

function token(body: object, key = privateKey): string {
  const json = Buffer.from(JSON.stringify(body));
  return `${json.toString("base64url")}.${sign(null, json, key).toString("base64url")}`;
}

const good = { tenant: "acme", member: "ann", agent: "ann-op", expires_at: 1000 };

test("a core assertion verifies; absent principal and purpose mean member and turn", () => {
  assert.deepEqual(verifyAssertion(token(good), publicKey, 999), {
    ...good,
    principal: "member",
    purpose: "turn",
  });
});

test("the core's tier for the session parses; a missing or unknown tier is left out", () => {
  assert.equal(verifyAssertion(token({ ...good, tier: "fast" }), publicKey, 0)?.tier, "fast");
  assert.equal(verifyAssertion(token({ ...good, tier: "default" }), publicKey, 0)?.tier, "default");
  // A tier this eve doesn't know is the default tier, not a refused turn (ORY-235).
  for (const tier of ["turbo", "", 1, null]) {
    const a = verifyAssertion(token({ ...good, tier }), publicKey, 0);
    assert.equal(a?.member, "ann");
    assert.equal(a && "tier" in a, false);
  }
  assert.equal(verifyAssertion(token(good), publicKey, 0)?.tier, undefined);
});

test("the channel fields parse", () => {
  const body = bodyHash("{}");
  const fwd = {
    ...good,
    space: "sp-9c1e",
    conversation: CONVERSATION,
    thread: THREAD,
    body,
    purpose: "forward",
  };
  assert.deepEqual(verifyAssertion(token(fwd), publicKey, 0), { ...fwd, principal: "member" });
  const { member: _, ...agent } = good;
  assert.deepEqual(
    verifyAssertion(token({ ...agent, principal: "agent", run: RUN }), publicKey, 0),
    {
      ...agent,
      principal: "agent",
      run: RUN,
      purpose: "turn",
    },
  );
});

test("expired, forged, tampered or malformed assertions are refused", () => {
  const t = token(good);
  const [p, s] = t.split(".") as [string, string];
  const flipped = Buffer.from(p, "base64url");
  flipped[2] = (flipped[2] ?? 0) ^ 1;
  for (const bad of [
    t, // at expiry
    token(good, other.privateKey),
    `${flipped.toString("base64url")}.${s}`,
    "garbage",
    `${p}.${s}.x`,
    "a".repeat(5000),
  ]) {
    assert.equal(verifyAssertion(bad, publicKey, 1000), null, bad.slice(0, 40));
  }
});

test("readAssertion checks the signature and ignores expiry", () => {
  assert.equal(readAssertion(token(good), publicKey)?.member, "ann");
  assert.equal(readAssertion(token(good, other.privateKey), publicKey), null);
});

test("invalid fields inside a valid signature are refused", () => {
  const { member: _, ...noMember } = good;
  for (const body of [
    { ...good, tenant: "BAD ID" },
    { ...good, member: "" },
    { ...good, agent: 7 },
    { ...good, expires_at: "1000" },
    { ...good, purpose: "admin" },
    { ...good, principal: "root" },
    // A member principal names a member and no run; an agent principal its run and no member.
    noMember,
    { ...good, principal: "agent" },
    { ...good, principal: "agent", run: RUN },
    { ...noMember, principal: "agent" },
    { ...noMember, principal: "agent", run: "not-a-uuid" },
    { ...noMember, principal: "agent", run: 7 },
    { ...good, run: RUN },
    { ...good, principal: "member", run: RUN },
    { ...good, conversation: "not-a-uuid" },
    { ...good, thread: "x" },
    { ...good, body: "short" },
    { ...good, space: "Sp 1" },
  ]) {
    assert.equal(verifyAssertion(token(body), publicKey, 0), null, JSON.stringify(body));
  }
});
