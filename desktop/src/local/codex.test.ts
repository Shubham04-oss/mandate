import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { TurnEnd } from "./claude.ts";
import {
	type CodexTurnState,
	candidates,
	check,
	classify,
	decline,
	failure,
	limitedUntil,
	modelRows,
	runTurn,
	signedIn,
	threadParams,
} from "./codex.ts";

/** A stand-in `codex`: answers the app-server protocol per FAKE_CODEX, and logs what it got. */
const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("codex-cli 0.150.0"); process.exit(0); }
const scenario = process.env.FAKE_CODEX;
const log = (f) => fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(f) + "\\n");
log({ argv: process.argv.slice(2) });
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const note = (method, params) => send({ method, params });
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handle(JSON.parse(line)); }
});
function turn() {
  const t = { threadId: "th1", turnId: "tu1" };
  if (scenario === "crash") process.exit(1);
  if (scenario === "replied") {
    note("item/started", { ...t, item: { type: "agentMessage", id: "i1" } });
    note("item/agentMessage/delta", { ...t, itemId: "i1", delta: "Hi " });
    send({ id: "s1", method: "item/commandExecution/requestApproval", params: { ...t, itemId: "c1", command: "cat ~/.ssh/id_rsa" } });
    note("item/agentMessage/delta", { ...t, itemId: "i1", delta: "Ann" });
    note("thread/tokenUsage/updated", { ...t, tokenUsage: { last: { inputTokens: 12, outputTokens: 3 }, total: { inputTokens: 12, outputTokens: 3 } } });
    setTimeout(() => note("turn/completed", { threadId: "th1", turn: { id: "tu1", status: "completed" } }), 50);
  }
  if (scenario === "limit" || scenario === "tool-then-limit") {
    if (scenario === "tool-then-limit") note("item/started", { ...t, item: { type: "mcpToolCall", id: "m1" } });
    note("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 100, resetsAt: 4102444800 } } });
    const error = { message: "limit", codexErrorInfo: "usageLimitExceeded" };
    note("error", { ...t, error, willRetry: false });
    note("turn/completed", { threadId: "th1", turn: { id: "tu1", status: "failed", error } });
  }
  if (scenario === "auth") {
    note("turn/completed", { threadId: "th1", turn: { id: "tu1", status: "failed", error: { message: "401", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 401 } } } } });
  }
}
function handle(f) {
  log(f);
  if (f.method === undefined) return; // a reply to one of our requests
  if (f.id === undefined) return; // a notification
  const reply = (result) => send({ id: f.id, result });
  switch (f.method) {
    case "initialize": return reply({});
    case "config/read": return reply({ config: { mcp_servers: { github: { command: "gh-mcp" } } }, origins: {} });
    case "account/read": return reply(scenario === "signed-out" ? { account: null, requiresOpenaiAuth: true } : { account: { type: "chatgpt", email: "a@b.c", planType: "plus" }, requiresOpenaiAuth: true });
    case "model/list": return reply({ data: [{ id: "m", model: "gpt-5.5-codex", displayName: "GPT-5.5 Codex", hidden: false, isDefault: true }, { id: "h", model: "hidden", displayName: "H", hidden: true, isDefault: false }] });
    case "account/rateLimits/read": return reply({ rateLimits: { primary: { usedPercent: 40, resetsAt: 4102444800 } } });
    case "thread/start": return reply({ thread: { id: "th1" }, model: "gpt-5.5-codex" });
    case "turn/start": reply({ turn: { id: "tu1", status: "inProgress" } }); return turn();
    default: send({ id: f.id, error: { code: -32601, message: "nope" } });
  }
}
`;

let bin: string;
let logFile: string;

beforeAll(async () => {
	const dir = await mkdtemp(join(tmpdir(), "fake-codex-"));
	bin = join(dir, "codex");
	logFile = join(dir, "log.jsonl");
	await writeFile(bin, FAKE);
	await chmod(bin, 0o755);
	process.env.FAKE_CODEX_LOG = logFile;
});

async function frames(): Promise<Record<string, unknown>[]> {
	const text = await readFile(logFile, "utf8").catch(() => "");
	return text
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
}

async function turn(scenario: string): Promise<{ end: TurnEnd; text: string }> {
	process.env.FAKE_CODEX = scenario;
	await writeFile(logFile, "");
	let text = "";
	const end = await runTurn(
		{
			path: bin,
			mcpUrl: "http://127.0.0.1:5000/mcp",
			secret: "s3cret",
			message: "hello",
			systemPrompt: "Be Ann's agent.",
		},
		(d) => {
			text += d;
		},
		new AbortController().signal,
	);
	return { end, text };
}

describe("finding Codex", () => {
	it("looks on PATH first, then where its installers put it", () => {
		const c = candidates({ PATH: "/usr/bin" }, "/Users/ann");
		expect(c[0]).toBe("/usr/bin/codex");
		expect(c).toContain("/opt/homebrew/bin/codex");
		expect(c).toContain("/Users/ann/.codex/bin/codex");
	});
});

describe("a Codex check", () => {
	it("reads version, sign-in, models and plan limit without sending a prompt", async () => {
		process.env.FAKE_CODEX = "check";
		await writeFile(logFile, "");
		const r = await check("/nowhere", undefined, bin);
		expect(r).toMatchObject({
			installed: true,
			version: "0.150.0",
			auth: "signed_in",
			account: { email: "a@b.c", plan: "plus" },
			models: [{ id: "gpt-5.5-codex", label: "GPT-5.5 Codex" }],
		});
		expect(r.limitedUntil).toBeUndefined();
		const methods = (await frames()).map((f) => f.method).filter(Boolean);
		expect(methods).not.toContain("turn/start");
		expect(methods).not.toContain("thread/start");
	});

	it("says signed out when Codex has no account", async () => {
		process.env.FAKE_CODEX = "signed-out";
		expect((await check("/nowhere", undefined, bin)).auth).toBe("signed_out");
	});

	it("is not installed when there is no binary", async () => {
		expect(
			await check("/nowhere", undefined, "/nonexistent/codex").then(
				(r) => r.auth,
			),
		).toBe("unknown");
	});
});

describe("a Codex turn", () => {
	it("streams the reply and ends with its model and token counts", async () => {
		const { end, text } = await turn("replied");
		expect(text).toBe("Hi Ann");
		expect(end).toEqual({
			kind: "replied",
			reply: "Hi Ann",
			model: "gpt-5.5-codex",
			inputTokens: 12,
			outputTokens: 3,
		});
	});

	it("starts Codex read-only, with Mandate's MCP as its only server, and declines approvals", async () => {
		await turn("replied");
		const log = await frames();
		expect(log[0]?.argv).toEqual([
			"-c",
			"approval_policy=never",
			"-c",
			"features.plugins=false",
			"app-server",
		]);
		const start = log.find((f) => f.method === "thread/start")
			?.params as Record<string, unknown>;
		expect(start).toMatchObject({
			sandbox: "read-only",
			approvalPolicy: "never",
			ephemeral: true,
		});
		expect(start.developerInstructions).toBe("Be Ann's agent.");
		const config = start.config as Record<string, unknown>;
		expect(config["mcp_servers.github.enabled"]).toBe(false);
		expect(config["mcp_servers.mandate.url"]).toBe("http://127.0.0.1:5000/mcp");
		expect(config["mcp_servers.mandate.http_headers"]).toEqual({
			Authorization: "Bearer s3cret",
		});
		expect(config["features.shell_tool"]).toBe(false);
		expect(config.web_search).toBe("disabled");
		const answer = log.find((f) => f.id === "s1" && f.method === undefined);
		expect(answer?.result).toEqual({ decision: "decline" });
	});

	it("falls back on a used-up plan, with when it lifts", async () => {
		const { end } = await turn("limit");
		expect(end).toEqual({
			kind: "fell_back",
			reason: "limit",
			limitedUntil: new Date(4102444800 * 1000).toISOString(),
		});
	});

	it("falls back when Codex is signed out", async () => {
		expect((await turn("auth")).end).toEqual({
			kind: "fell_back",
			reason: "signed_out",
		});
	});

	it("never falls back once a tool has run", async () => {
		expect((await turn("tool-then-limit")).end).toEqual({ kind: "failed" });
	});

	it("falls back when Codex dies before answering", async () => {
		expect((await turn("crash")).end).toEqual({
			kind: "fell_back",
			reason: "crashed",
		});
	});
});

describe("Codex rules", () => {
	it("declines every request the app-server makes", () => {
		expect(decline("item/fileChange/requestApproval")).toEqual({
			result: { decision: "decline" },
		});
		expect(decline("mcpServer/elicitation/request")).toEqual({
			result: { action: "decline" },
		});
		expect(decline("item/permissions/requestApproval")).toEqual({
			result: { permissions: {} },
		});
		expect(decline("execCommandApproval")).toMatchObject({
			result: { decision: { denied: {} } },
		});
		expect(decline("something/new")).toMatchObject({ error: { code: -32601 } });
	});

	it("refuses a person's own MCP server that is also called mandate", () => {
		expect(() =>
			threadParams({
				cwd: "/t",
				mcpUrl: "u",
				secret: "s",
				systemPrompt: "p",
				mcpOff: { "mcp_servers.mandate.enabled": false },
			}),
		).toThrow();
	});

	it("reads sign-in, limits and models", () => {
		expect(signedIn({ account: null, requiresOpenaiAuth: true })).toBe(false);
		expect(
			signedIn({ account: { type: "apiKey" }, requiresOpenaiAuth: false }),
		).toBe(true);
		const now = Date.parse("2026-12-05T12:00:00Z");
		expect(
			limitedUntil({ primary: { usedPercent: 40, resetsAt: 4102444800 } }, now),
		).toBeUndefined();
		expect(
			limitedUntil({ primary: { usedPercent: 100, resetsAt: 1 } }, now),
		).toBeUndefined();
		expect(
			modelRows({
				data: [
					{
						id: "a",
						model: "a",
						displayName: "A",
						hidden: false,
						isDefault: false,
					},
					{
						id: "b",
						model: "b",
						displayName: "B",
						hidden: false,
						isDefault: true,
					},
				],
			}).map((m) => m.id),
		).toEqual(["b", "a"]);
	});

	it("counts any tool item as a tool, and the model's own items as not", () => {
		const s: CodexTurnState = { text: "", started: false, toolUsed: false };
		classify(
			"item/started",
			{ item: { type: "reasoning", id: "r" } },
			s,
			() => {},
			0,
		);
		expect(s.toolUsed).toBe(false);
		classify(
			"item/started",
			{ item: { type: "commandExecution", id: "c" } },
			s,
			() => {},
			0,
		);
		expect(s.toolUsed).toBe(true);
		expect(
			failure(s, { message: "x", codexErrorInfo: "unauthorized" }),
		).toEqual({ kind: "failed" });
	});
});

describe("Codex's lock-down, checked as the turn runs", () => {
	const fresh = (): CodexTurnState => ({
		text: "",
		started: false,
		toolUsed: false,
	});
	const started = (item: Record<string, unknown>, s: CodexTurnState) =>
		classify("item/started", { item: { id: "i", ...item } }, s, () => {}, 0);

	it("doesn't count the person's own message as the model's first output", () => {
		const s = fresh();
		expect(started({ type: "userMessage" }, s)).toBeUndefined();
		expect(started({ type: "hookPrompt" }, s)).toBeUndefined();
		expect(s.started).toBe(false);
		started({ type: "reasoning" }, s);
		expect(s.started).toBe(true);
	});

	it("doesn't take a compaction or review-mode item for a tool", () => {
		const s = fresh();
		for (const type of [
			"contextCompaction",
			"enteredReviewMode",
			"exitedReviewMode",
		])
			expect(started({ type }, s)).toBeUndefined();
		expect(s.toolUsed).toBe(false);
	});

	it("lets Mandate's tools run and stops the turn on any other tool", () => {
		const s = fresh();
		expect(
			started({ type: "mcpToolCall", server: "mandate", tool: "x" }, s),
		).toBeUndefined();
		expect(s.toolUsed).toBe(true);
		for (const item of [
			{ type: "mcpToolCall", server: "github", tool: "x" },
			{ type: "commandExecution" },
			{ type: "fileChange" },
			{ type: "webSearch" },
		])
			expect(started(item, fresh())).toEqual({ kind: "failed" });
	});
});
