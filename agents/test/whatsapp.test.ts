import assert from "node:assert/strict";
import { test } from "node:test";
import type { RouteHandlerArgs } from "eve/channels";
import { bodyHash } from "../agent/lib/assertion.ts";
import { PROXY_KEY_HEADER } from "../agent/lib/forward.ts";
import { ann, PEM, signed, THREAD } from "./tokens.ts";

const EVE_URL = "http://eve.internal:3000/eve/v1/whatsapp/messages";
process.env.MANDATE_ASSERTION_PUBLIC_KEY = PEM;
process.env.MANDATE_CORE_PRIVATE_URL = "http://core.internal:8080";
process.env.MANDATE_CHANNEL_PROXY_KEY = "test-proxy-key";
process.env.MANDATE_TWILIO_ACCOUNT_SID = `AC${"0123456789abcdef".repeat(2)}`;
process.env.MANDATE_TWILIO_RESIGN_KEY = "resign-key";
process.env.MANDATE_WHATSAPP_FROM = "whatsapp:+15550001111";
process.env.MANDATE_EVE_TWILIO_WEBHOOK_URL = EVE_URL;
const { default: whatsapp, underProxy } = await import("../agent/channels/whatsapp.ts");
const { default: sms } = await import("../agent/channels/sms.ts");
const { startSession } = await import("../agent/channels/mandate.ts");

// The exact input `core/src/channels/twilio.rs` signs in `the_resignature_matches_eves_algorithm`,
// and the signature it pins there: the core's re-signature is the one eve's verifier computes.
const PARAMS = [
  ["To", "whatsapp:+15550001111"],
  ["From", "whatsapp:+15552223333"],
  ["Body", "hi & bye"],
  ["MediaUrl0", "x"],
  ["A", "2"],
  ["A", "1"],
  ["A", "1"],
];
const CORE_SIGNATURE = "d7ABywTXJEQKuVn6XFaoZGe2K3Q=";
const BODY = new URLSearchParams(PARAMS).toString();
const LIVE = Math.floor(Date.now() / 1000) + 300;

function forward(body: string, over: object = {}): string {
  return signed({
    ...ann,
    thread: THREAD,
    space: "sp-0123456789abcdef0123456789abcdef",
    purpose: "forward",
    body: bodyHash(body),
    expires_at: LIVE,
    ...over,
  });
}

function request(path: string, headers: Record<string, string>, body = BODY): Request {
  return new Request(`http://eve${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body,
  });
}

interface Sent {
  address: string;
  auth: { principalId: string; attributes: Record<string, unknown> };
}

/** The route's handler with a fake runtime; what it dispatched, once eve's background work ends. */
async function run(channel: typeof whatsapp, path: string, req: Request) {
  const route = channel.routes.find((r) => "path" in r && r.path === path && r.method === "POST");
  assert.ok(route && route.transport !== "websocket", path);
  const sent: Sent[] = [];
  const pending: Promise<unknown>[] = [];
  const args = {
    from: (address: string) => ({
      send: async (_message: unknown, options: { auth: Sent["auth"] }) => {
        sent.push({ address, auth: options.auth });
        return {};
      },
    }),
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  } as unknown as RouteHandlerArgs<unknown>;
  const res = await route.handler(req, args);
  await Promise.all(pending);
  return { status: res.status, sent };
}

test("a Twilio request without the core's forward token is 401 before eve's handler runs", async () => {
  for (const [channel, path] of [
    [whatsapp, "/eve/v1/whatsapp/messages"],
    [sms, "/eve/v1/sms/messages"],
  ] as const) {
    const cases: Record<string, string>[] = [
      // Twilio's own signature is not enough: eve never trusts Twilio directly.
      { "x-twilio-signature": CORE_SIGNATURE },
      { "x-twilio-signature": CORE_SIGNATURE, authorization: `Bearer ${forward(`${BODY}&x=1`)}` },
      {
        "x-twilio-signature": CORE_SIGNATURE,
        authorization: `Bearer ${forward(BODY, { purpose: "turn" })}`,
      },
    ];
    for (const headers of cases) {
      const { status, sent } = await run(channel, path, request(path, headers));
      assert.equal(status, 401, JSON.stringify(headers));
      assert.equal(sent.length, 0);
    }
  }
});

test("the core's forward with its re-signature runs as the member it names", async () => {
  const path = "/eve/v1/whatsapp/messages";
  const headers = {
    "x-twilio-signature": CORE_SIGNATURE,
    authorization: `Bearer ${forward(BODY)}`,
  };
  const { status, sent } = await run(whatsapp, path, request(path, headers));
  assert.equal(status, 200);
  assert.equal(sent.length, 1);
  // eve's continuation address is `<from>:<to>`, which the core binds as the thread.
  assert.equal(sent[0]?.address, "whatsapp:+15552223333:whatsapp:+15550001111");
  assert.equal(sent[0]?.auth.attributes.member, "ann");
  assert.equal(sent[0]?.auth.attributes.channel, "whatsapp");
  assert.equal(sent[0]?.auth.attributes.purpose, "forward");
  // A forward token but a signature made with any other key (Twilio's own token included).
  const bad = { ...headers, "x-twilio-signature": "AAAAAAAAAAAAAAAAAAAAAAAAAAA=" };
  const refused = await run(whatsapp, path, request(path, bad));
  assert.equal(refused.status, 401);
  assert.equal(refused.sent.length, 0);
});

test("API calls go to the core's proxy with the proxy key, and nowhere else", async () => {
  const seen: { url: string; key: string | null; redirect?: RequestRedirect }[] = [];
  const fake: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    seen.push({
      url,
      key: new Headers(init?.headers).get(PROXY_KEY_HEADER),
      redirect: init?.redirect,
    });
    return new Response("{}");
  };
  const { withProxyKey } = await import("../agent/lib/forward.ts");
  const f = withProxyKey(underProxy(fake, "http://core.internal:8080"));
  // eve resolves `/2010-04-01/...` against the base, dropping its path; media URLs are already whole.
  await f(new URL("http://core.internal:8080/2010-04-01/Accounts/AC1/Messages.json"), {});
  const media =
    "http://core.internal:8080/private/v1/channels/twilio/api/2010-04-01/Accounts/AC1/Messages/MM1/Media/ME1";
  await f(media, {});
  await f("https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json", {});
  assert.deepEqual(
    seen.map((s) => s.url),
    [
      "http://core.internal:8080/private/v1/channels/twilio/api/2010-04-01/Accounts/AC1/Messages.json",
      media,
      "https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json",
    ],
  );
  assert.deepEqual(
    seen.map((s) => s.key),
    ["test-proxy-key", "test-proxy-key", null],
  );
  assert.equal(seen[0]?.redirect, "error");
});

test("the core can start a WhatsApp or SMS session on a member's number", async () => {
  for (const [kind, address] of [
    ["whatsapp", "whatsapp:+15552223333"],
    ["sms", "+15552223333"],
  ] as const) {
    const body = JSON.stringify({
      target: { kind, phoneNumber: "+15552223333" },
      message: "Picking up where we left off.",
      history: [{ role: "user", text: "earlier" }],
      idempotencyKey: "k1",
    });
    const req = new Request("http://eve/mandate/v1/sessions", {
      method: "POST",
      headers: { authorization: `Bearer ${forward(body)}` },
      body,
    });
    const seen: { channel?: unknown; target?: unknown; auth?: Sent["auth"] } = {};
    const args = {
      to: (channel: unknown, target: unknown) => ({
        send: async (_m: string, options: { auth: Sent["auth"] }) => {
          Object.assign(seen, { channel, target, auth: options.auth });
          return { sessionId: "wrun_1" };
        },
      }),
    } as unknown as Pick<RouteHandlerArgs, "from" | "to">;
    const res = await startSession(req, args);
    assert.equal(res.status, 202);
    assert.equal(seen.channel, kind === "whatsapp" ? whatsapp : sms);
    assert.deepEqual(seen.target, { phoneNumber: address });
    assert.equal(seen.auth?.attributes.channel, kind);
  }
  // A number that is not E.164 is refused.
  const body = JSON.stringify({
    target: { kind: "sms", phoneNumber: "5552223333" },
    message: "x",
    history: [],
    idempotencyKey: "k2",
  });
  const req = new Request("http://eve/mandate/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${forward(body)}` },
    body,
  });
  assert.equal((await startSession(req, {} as Pick<RouteHandlerArgs, "from" | "to">)).status, 400);
});
