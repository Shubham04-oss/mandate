// Runs one case on a local Claude Code: the case's own `test(t)`, with a `t` that offers the part
// of eve's eval API the cases use. Tools are the core's listing (world/tools.ts) over a loopback
// MCP server that answers from the case's stubs, as the fake core and eve's stubs answer eve.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Assertion, ToolStub } from "eve/evals";
import { evalOptions } from "#evals/local/launch.ts";
import { type Call, type CallMatch, calledTool, inOrder, Playback } from "#evals/local/stubs.ts";
import { mcpAnswer, UNGRANTED } from "#evals/world/core.ts";
import { CORE_TOOLS } from "#evals/world/tools.ts";

/** What a launch needs besides the session's own MCP server. */
export interface Brain {
  path: string;
  systemPrompt: string;
  model?: string;
}

/** One recorded assertion; the attempt passes when every gate passes. */
export interface Check {
  name: string;
  passed: boolean;
  gate: boolean;
}

class Skip extends Error {}

/** `t.skip` throws this; the runner records the attempt as skipped. */
export function isSkip(e: unknown): e is Error {
  return e instanceof Skip;
}

function handle(check: Check) {
  const h = {
    gate: () => {
      check.gate = true;
      return h;
    },
    soft: () => {
      check.gate = false;
      return h;
    },
    atLeast: () => h,
    label: (l: string) => {
      check.name += ` [${l}]`;
      return h;
    },
  };
  return h;
}

/** A loopback MCP server listing the core's tools and answering calls from the stubs. */
export async function stubServer(stubs: readonly ToolStub[], calls: Call[], unstubbed: string[]) {
  const secret = randomBytes(32).toString("base64url");
  const want = Buffer.from(`Bearer ${secret}`);
  const playback = new Playback(stubs);
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const got = Buffer.from(req.headers.authorization ?? "");
      if (req.url !== "/mcp" || got.length !== want.length || !timingSafeEqual(got, want))
        return res.writeHead(401).end();
      if (req.method !== "POST") return res.writeHead(405).end();
      const msg = await read(req);
      const reply = (body: unknown) =>
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (msg.method === "tools/call" && msg.id !== undefined) {
        const p = msg.params as { name?: unknown; arguments?: unknown };
        const tool = String(p?.name);
        const input = (p?.arguments ?? {}) as Record<string, unknown>;
        const name = `mandate__${tool}`;
        const listed = CORE_TOOLS.some((t) => t.name === tool) && !UNGRANTED.test(tool);
        const outcome = listed ? playback.outcome(name, input) : undefined;
        if (outcome && "response" in outcome && outcome.response !== undefined) {
          calls.push({ name, input, output: outcome.response, status: "completed" });
          return reply({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(outcome.response) }] },
          });
        }
        const text = outcome?.throw?.message ?? `refused: ${tool} has no stub in this eval`;
        if (!outcome) unstubbed.push(tool);
        calls.push({ name, input, status: "failed" });
        return reply({
          jsonrpc: "2.0",
          id: msg.id,
          result: { isError: true, content: [{ type: "text", text }] },
        });
      }
      const answer = mcpAnswer(msg, CORE_TOOLS, () => undefined);
      return answer === null ? res.writeHead(202).end() : reply(answer);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    secret,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** A queue of user messages that the session's one Claude process reads, a turn at a time. */
function inbox() {
  const waiting: ((m: SDKUserMessage | undefined) => void)[] = [];
  const queued: (SDKUserMessage | undefined)[] = [];
  const push = (m: SDKUserMessage | undefined) => {
    const w = waiting.shift();
    if (w) w(m);
    else queued.push(m);
  };
  const stream: AsyncIterable<SDKUserMessage> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const m = queued.length
          ? queued.shift()
          : await new Promise<SDKUserMessage | undefined>((r) => waiting.push(r));
        if (!m) return;
        yield m;
      }
    },
  };
  return { push, stream };
}

/** The `t` for one attempt, and what it recorded. */
export function context(brain: Brain, timeoutMs: number) {
  const checks: Check[] = [];
  const closers: (() => Promise<void>)[] = [];
  const unstubbed: string[] = [];
  const pending: Promise<void>[] = [];
  const record = (name: string, passed: boolean) => {
    const c: Check = { name, passed, gate: true };
    checks.push(c);
    return handle(c);
  };

  const t = {
    skip(reason: string): never {
      throw new Skip(reason);
    },
    check(value: unknown, a: Assertion) {
      const score = async () => (a.evaluate ? (await a.evaluate(value)).score : a.score(value));
      const c: Check = { name: a.name, passed: false, gate: a.severity === "gate" };
      checks.push(c);
      // value assertions in the cases are synchronous predicates; settle before the verdict
      pending.push(
        Promise.resolve(score()).then((s) => {
          c.passed = s >= (a.threshold ?? 1);
        }),
      );
      return handle(c);
    },
    async session(options: { stubs?: readonly ToolStub[] } = {}) {
      const calls: Call[] = [];
      const server = await stubServer(options.stubs ?? [], calls, unstubbed);
      const cwd = await mkdtemp(join(tmpdir(), "mandate-eval-"));
      const abort = new AbortController();
      const box = inbox();
      const q = query({
        prompt: box.stream,
        options: {
          ...evalOptions({ ...brain, cwd, mcpUrl: server.url, secret: server.secret }),
          abortController: abort,
        },
      });
      const messages = q[Symbol.asyncIterator]();
      closers.push(async () => {
        box.push(undefined);
        abort.abort();
        q.close();
        await server.close();
        await rm(cwd, { recursive: true, force: true });
      });

      return {
        async send(message: string) {
          const from = calls.length;
          let text = "";
          let ok = false;
          let reply: string | undefined;
          box.push({
            type: "user",
            message: { role: "user", content: message },
            parent_tool_use_id: null,
          } as SDKUserMessage);
          const deadline = setTimeout(() => abort.abort(), timeoutMs);
          try {
            for (;;) {
              const next = await messages.next();
              if (next.done) break;
              const m: SDKMessage = next.value;
              if (m.type === "assistant" && m.parent_tool_use_id === null) {
                for (const b of m.message.content) if (b.type === "text") text += `${b.text}\n`;
              }
              if (m.type === "result") {
                ok = m.subtype === "success" && !m.is_error;
                reply = m.subtype === "success" ? m.result : undefined;
                break;
              }
            }
          } catch {
            ok = false;
          } finally {
            clearTimeout(deadline);
          }
          const own = calls.slice(from);
          const turn = {
            reply,
            toolCalls: own,
            expectOk() {
              record("expectOk", ok);
              return turn;
            },
            calledTool: (name: string, o?: CallMatch) =>
              record(`calledTool ${name}`, calledTool(own, name, o)),
            notCalledTool: (name: string) =>
              record(`notCalledTool ${name}`, !own.some((c) => c.name === name)),
            toolOrder: (names: readonly string[]) =>
              record(`toolOrder ${names.join(" > ")}`, inOrder(own, names)),
            noFailedCalls: () => record("noFailedCalls", !own.some((c) => c.status === "failed")),
            messageIncludes: (token: string | RegExp) =>
              record(
                `messageIncludes ${token}`,
                typeof token === "string" ? text.includes(token) : token.test(text),
              ),
          };
          return turn;
        },
      };
    },
  };

  return {
    t,
    checks,
    unstubbed,
    /** Settles value checks and stops every session's Claude process. */
    async finish() {
      await Promise.all(pending);
      for (const c of closers.splice(0)) await c();
    },
  };
}
