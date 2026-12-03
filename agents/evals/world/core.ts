// A stand-in for the core, for `eve eval` only: it signs the eval caller's turn tokens with a key
// made per run, lists the core's tools over MCP, and runs none of them. Every tool an eval relies
// on is a stub (eve answers it before the MCP call), so a call that reaches here fails loudly.
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CORE_TOOLS } from "#evals/world/tools.ts";
import { type Assertion, verifyAssertion } from "#lib/assertion.ts";

/** One tool as the core's `tools/list` shows it, with its effect for no arguments. */
export interface CoreTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  effect: string;
}

/** The person every eval speaks as: a member of a made-up tenant, talking to their operator. */
export const EVAL_CALLER = {
  tenant: "evals",
  principal: "member",
  member: "asker",
  agent: "operator",
};

const TOKEN_SECS = 300;

export interface FakeCore {
  /** The core's public key, as eve reads it from MANDATE_ASSERTION_PUBLIC_KEY. */
  publicKeyPem: string;
  /** Base URL: `${url}/mcp` is the MCP server, the rest the private routes eve calls. */
  url: string;
  /** A fresh `turn` token for the eval caller. */
  turnToken(): string;
  /** Tool names a call reached the core for: an eval that forgot a stub. */
  unstubbedCalls: string[];
  close(): Promise<void>;
}

/** A token signed as `core/src/assertion.rs` signs one. */
export function signAssertion(claims: object, key: KeyObject): string {
  const json = Buffer.from(JSON.stringify(claims));
  return `${json.toString("base64url")}.${sign(null, json, key).toString("base64url")}`;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** One JSON-RPC request to the MCP server; null for a notification (no reply). */
export function mcpAnswer(
  msg: Record<string, unknown>,
  tools: readonly CoreTool[],
  onCall: (name: string) => void,
): unknown {
  const { id, method, params } = msg;
  if (id === undefined) return null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: (params as { protocolVersion?: string })?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mandate-evals", version: "0.0.0" },
      });
    case "ping":
      return ok({});
    case "tools/list":
      // Everything runs: an eval that wants an approval stubs the core's `needs_approval` answer.
      return ok({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          _meta: { "mandate/decision": "run" },
        })),
      });
    case "tools/call": {
      const name = String((params as { name?: unknown })?.name);
      onCall(name);
      return ok({
        isError: true,
        content: [{ type: "text", text: `refused: ${name} has no stub in this eval` }],
      });
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } };
  }
}

/** Starts the fake core on a free local port. */
export async function startFakeCore(
  // ponytail: CORE_TOOLS is a hand copy of the core's listing; it drifts until the core exports it.
  tools: readonly CoreTool[] = CORE_TOOLS,
): Promise<FakeCore> {
  const keys = generateKeyPairSync("ed25519");
  const now = () => Math.floor(Date.now() / 1000);
  const turnFor = (who: Pick<Assertion, "tenant" | "principal" | "member" | "agent">) => {
    const expires_at = now() + TOKEN_SECS;
    const claims = {
      tenant: who.tenant,
      principal: who.principal,
      member: who.member,
      agent: who.agent,
      purpose: "turn",
      expires_at,
    };
    return { assertion: signAssertion(claims, keys.privateKey), expires_at };
  };
  const unstubbedCalls: string[] = [];

  const server: Server = createServer(async (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    // As the core does: nothing without a token this key signed and that has not expired.
    const caller = verifyAssertion(token, keys.publicKey, now());
    if (!caller) return json(res, 401, { error: "unauthenticated" });
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    const body = await readJson(req);
    if (!body) return json(res, 400, { error: "bad json" });
    switch (req.url) {
      case "/mcp": {
        const answer = mcpAnswer(body, tools, (n) => unstubbedCalls.push(n));
        return answer === null ? res.writeHead(202).end() : json(res, 200, answer);
      }
      // The registry answers a started session or turn with the speaker's turn token.
      case "/private/v1/sessions/report":
        return json(res, 200, String(body.event).endsWith(".started") ? turnFor(caller) : {});
      case "/private/v1/assertions/renew":
        return json(res, 200, turnFor(caller));
      case "/private/v1/conversations/title":
        return res.writeHead(204).end();
      default:
        return json(res, 404, { error: "not found" });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    url: `http://127.0.0.1:${port}`,
    turnToken: () =>
      signAssertion(
        { ...EVAL_CALLER, purpose: "turn", expires_at: now() + TOKEN_SECS },
        keys.privateKey,
      ),
    unstubbedCalls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
