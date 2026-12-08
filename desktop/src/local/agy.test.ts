import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type AgyTurnState,
	answer,
	candidates,
	check,
	classify,
	decline,
	failure,
	modelRows,
	runTurn,
	sessionParams,
} from "./agy.ts";
import type { TurnEnd } from "./claude.ts";

/** A stand-in `agy`: answers ACP per FAKE_AGY, and logs what it got. Never the real one. */
const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("agy 1.6.0"); process.exit(0); }
const scenario = process.env.FAKE_AGY;
const log = (f) => fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(f) + "\\n");
log({ argv: process.argv.slice(2), autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });
const send = (f) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...f }) + "\\n");
const update = (u) => send({ method: "session/update", params: { sessionId: "s1", update: u } });
const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handle(JSON.parse(line)); }
});
function prompt(id) {
  const done = (stopReason) => send({ id, result: { stopReason } });
  if (scenario === "crash") process.exit(1);
  if (scenario === "replied") {
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    chunk("Hi ");
    send({ id: "p1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "t1", title: "Run rm -rf ~" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_always", _meta: { "agy.security.warning": { message: "Broad" } } }, { optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
    send({ id: "p2", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "interaction_1", title: "Proceed?" }, options: [{ optionId: "ok", name: "OK", kind: "allow_once" }] } });
    send({ id: "f1", method: "fs/read_text_file", params: { sessionId: "s1", path: "/etc/passwd" } });
    send({ id: "f2", method: "fs/write_text_file", params: { sessionId: "s1", path: "/tmp/x", content: "x" } });
    send({ id: "c1", method: "terminal/create", params: { sessionId: "s1", command: "sh" } });
    chunk("Ann");
    return setTimeout(() => done("end_turn"), 50);
  }
  if (scenario === "limit") {
    chunk("\\u26a0 Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h0m0s.");
    return done("end_turn");
  }
  if (scenario === "limit-error") return send({ id, error: { code: -32603, message: "429 RESOURCE_EXHAUSTED: exceeded your current quota" } });
  if (scenario === "tool-then-limit") {
    update({ sessionUpdate: "tool_call", toolCallId: "m1", title: "mandate/send_email", status: "pending" });
    return send({ id, error: { code: -32603, message: "RESOURCE_EXHAUSTED" } });
  }
  if (scenario === "silent") return; // never answers: the first-token deadline ends it
  if (scenario === "builtin-tool" || scenario === "mcp-tool" || scenario === "mcp-tool-quick") {
    update({ sessionUpdate: "tool_call", toolCallId: "x1", title: "tool", kind: scenario === "builtin-tool" ? "read" : "other", status: "pending" });
    chunk("Done");
    return setTimeout(() => done("end_turn"), scenario === "mcp-tool-quick" ? 0 : 300);
  }
}
function handle(f) {
  log(f);
  if (f.method === undefined) return; // a reply to one of our requests
  if (f.id === undefined) return; // a notification
  const reply = (result) => send({ id: f.id, result });
  switch (f.method) {
    case "initialize": return reply({ protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version: "1.6.0" }, agentCapabilities: scenario === "no-meta" ? {} : { _meta: { antigravity: { systemPrompt: { append: true } } } } });
    case "session/new":
      if (scenario === "signed-out" || scenario === "auth") return send({ id: f.id, error: { code: -32000, message: "Authentication required" } });
      return reply({ sessionId: "s1", configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3-pro", options: [{ group: "g", name: "Gemini", options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }, { value: "gemini-3-flash", name: "Gemini 3 Flash" }] }] }] });
    case "session/set_config_option": return reply({ configOptions: [] });
    case "session/prompt": return prompt(f.id);
    default: send({ id: f.id, error: { code: -32601, message: "nope" } });
  }
}
`;

let bin: string;
let logFile: string;

beforeAll(async () => {
	const dir = await mkdtemp(join(tmpdir(), "fake-agy-"));
	bin = join(dir, "agy");
	logFile = join(dir, "log.jsonl");
	await writeFile(bin, FAKE);
	await chmod(bin, 0o755);
	process.env.FAKE_AGY_LOG = logFile;
});

async function frames(): Promise<Record<string, unknown>[]> {
	const text = await readFile(logFile, "utf8").catch(() => "");
	return text
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
}

async function turn(
	scenario: string,
	model?: string,
	toolCalls?: () => number,
): Promise<{ end: TurnEnd; text: string }> {
	process.env.FAKE_AGY = scenario;
	await writeFile(logFile, "");
	let text = "";
	const end = await runTurn(
		{
			path: bin,
			mcpUrl: "http://127.0.0.1:5000/mcp",
			secret: "s3cret",
			message: "hello",
			systemPrompt: "Be Ann's agent.",
			...(model ? { model } : {}),
			...(toolCalls ? { toolCalls } : {}),
			callWaitMs: 100,
		},
		(d) => {
			text += d;
		},
		new AbortController().signal,
	);
	return { end, text };
}

describe("finding agy", () => {
	it("looks on PATH first, then where its installer puts it", () => {
		const c = candidates({ PATH: "/usr/bin" }, "/Users/ann");
		expect(c[0]).toBe("/usr/bin/agy");
		expect(c).toContain("/Users/ann/.local/bin/agy");
		expect(c).toContain("/opt/homebrew/bin/agy");
	});

	it("never opens, reads or copies Antigravity's login or token files", async () => {
		const src = await readFile(new URL("./agy.ts", import.meta.url), "utf8");
		const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
		for (const banned of [
			/\.gemini/i,
			/oauth/i,
			/credential/i,
			/google_accounts/i,
			/keychain|find-generic-password/i,
			/\btoken[s]?\.json/i,
			/\b(readFile|readFileSync|createReadStream|copyFile|cp|readdir|open)\b\s*\(/,
			/\bfrom "node:fs"/,
		])
			expect(code).not.toMatch(banned);
		// the only file calls are the empty temp folder's
		expect(src).toMatch(/import \{ mkdtemp, rm \} from "node:fs\/promises";/);
	});
});

describe("an agy check", () => {
	it("reads version, sign-in and models by opening a session, with no prompt", async () => {
		process.env.FAKE_AGY = "check";
		await writeFile(logFile, "");
		const r = await check("/nowhere", undefined, bin);
		expect(r).toMatchObject({
			installed: true,
			version: "1.6.0",
			auth: "signed_in",
			models: [
				{ id: "gemini-3-pro", label: "Gemini 3 Pro" },
				{ id: "gemini-3-flash", label: "Gemini 3 Flash" },
			],
		});
		const log = await frames();
		const methods = log.map((f) => f.method).filter(Boolean);
		expect(methods).not.toContain("session/prompt");
		const newSession = log.find((f) => f.method === "session/new")
			?.params as Record<string, unknown>;
		expect(newSession.mcpServers).toEqual([]);
	});

	it("says signed out when agy refuses a session with ACP's auth error", async () => {
		process.env.FAKE_AGY = "signed-out";
		expect((await check("/nowhere", undefined, bin)).auth).toBe("signed_out");
	});

	it("is not installed when there is no binary", async () => {
		const r = await check("/nowhere", undefined, "/nonexistent/agy");
		expect(r.auth).toBe("unknown");
		expect(r.version).toBeUndefined();
	});
});

describe("an agy turn", () => {
	it("streams the reply and ends with its model", async () => {
		const { end, text } = await turn("replied");
		expect(text).toBe("Hi Ann");
		expect(end).toEqual({
			kind: "replied",
			reply: "Hi Ann",
			model: "gemini-3-pro",
		});
	});

	it("runs `agy acp` unmodified, with Mandate's MCP as its only server and the agent prompt", async () => {
		await turn("replied");
		const log = await frames();
		expect(log[0]).toEqual({ argv: ["acp"], autoUpdate: "true" });
		const init = log.find((f) => f.method === "initialize");
		expect(init?.jsonrpc).toBe("2.0");
		expect(init?.params).toMatchObject({
			protocolVersion: 1,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
		});
		const session = log.find((f) => f.method === "session/new")
			?.params as Record<string, unknown>;
		expect(session.cwd).toMatch(/mandate-turn-/);
		expect(session.mcpServers).toEqual([
			{
				type: "http",
				name: "mandate",
				url: "http://127.0.0.1:5000/mcp",
				headers: [{ name: "Authorization", value: "Bearer s3cret" }],
			},
		]);
		expect(session._meta).toEqual({
			antigravity: { systemPrompt: { append: "Be Ann's agent." } },
		});
		const prompt = log.find((f) => f.method === "session/prompt")
			?.params as Record<string, unknown>;
		expect(prompt.prompt).toEqual([{ type: "text", text: "hello" }]);
	});

	it("declines every permission agy asks for, warned or a question", async () => {
		await turn("replied");
		const log = await frames();
		const reply = (id: string) =>
			log.find((f) => f.id === id && f.method === undefined);
		expect(reply("p1")?.result).toEqual({
			outcome: { outcome: "selected", optionId: "no" },
		});
		expect(reply("p2")?.result).toEqual({ outcome: { outcome: "cancelled" } });
	});

	it("refuses file and terminal requests", async () => {
		await turn("replied");
		const log = await frames();
		for (const id of ["f1", "f2", "c1"]) {
			const r = log.find((f) => f.id === id && f.method === undefined);
			expect(r?.error).toMatchObject({ code: -32601 });
			expect(r?.result).toBeUndefined();
		}
	});

	it("switches the model when the picker chose another", async () => {
		const { end } = await turn("replied", "gemini-3-flash");
		expect(end).toMatchObject({ kind: "replied", model: "gemini-3-flash" });
		const set = (await frames()).find(
			(f) => f.method === "session/set_config_option",
		);
		expect(set?.params).toEqual({
			sessionId: "s1",
			configId: "model",
			value: "gemini-3-flash",
		});
	});

	it("falls back on a used-up quota, with when it lifts, and shows no notice as a reply", async () => {
		const before = Date.now();
		const { end, text } = await turn("limit");
		expect(text).toBe("");
		expect(end).toMatchObject({ kind: "fell_back", reason: "limit" });
		const until = Date.parse(
			(end as { limitedUntil?: string }).limitedUntil ?? "",
		);
		expect(until - before).toBeGreaterThanOrEqual(2 * 3_600_000 - 1_000);
		expect(until - before).toBeLessThan(2 * 3_600_000 + 60_000);
	});

	it("falls back on a quota error from the prompt", async () => {
		expect((await turn("limit-error")).end).toEqual({
			kind: "fell_back",
			reason: "limit",
		});
	});

	it("falls back when agy is signed out", async () => {
		expect((await turn("auth")).end).toEqual({
			kind: "fell_back",
			reason: "signed_out",
		});
	});

	it("never falls back once a tool has run", async () => {
		expect((await turn("tool-then-limit")).end).toEqual({ kind: "failed" });
	});

	it("stops the turn when agy runs one of its own file, shell or web tools", async () => {
		expect((await turn("builtin-tool", undefined, () => 1)).end).toEqual({
			kind: "failed",
		});
	});

	it("stops the turn when a tool call never reaches Mandate's proxy", async () => {
		expect((await turn("mcp-tool", undefined, () => 0)).end).toEqual({
			kind: "failed",
		});
	});

	it("refuses a reply that comes before an unproxied tool call is checked", async () => {
		expect((await turn("mcp-tool-quick", undefined, () => 0)).end).toEqual({
			kind: "failed",
		});
	});

	it("lets a tool call that reached Mandate's proxy run", async () => {
		const { end } = await turn("mcp-tool", undefined, () => 1);
		expect(end).toMatchObject({ kind: "replied", reply: "Done" });
	});

	it("falls back when agy dies before answering", async () => {
		expect((await turn("crash")).end).toEqual({
			kind: "fell_back",
			reason: "crashed",
		});
	});

	it("falls back without prompting when agy can't take the agent's instructions", async () => {
		expect((await turn("no-meta")).end).toEqual({
			kind: "fell_back",
			reason: "crashed",
		});
		const methods = (await frames()).map((f) => f.method);
		expect(methods).not.toContain("session/new");
		expect(methods).not.toContain("session/prompt");
	});

	it("falls back when nothing comes before the first-token deadline", async () => {
		expect((await turn("silent")).end).toEqual({
			kind: "fell_back",
			reason: "no_first_token",
		});
	}, 15_000);
});

describe("agy rules", () => {
	it("declines with a reject option, else cancels", () => {
		expect(
			decline({
				options: [
					{ optionId: "a", name: "A", kind: "allow_once" },
					{ optionId: "r", name: "R", kind: "reject_always" },
				],
			}),
		).toEqual({ outcome: { outcome: "selected", optionId: "r" } });
		expect(decline({})).toEqual({ outcome: { outcome: "cancelled" } });
		expect(decline(undefined)).toEqual({ outcome: { outcome: "cancelled" } });
	});

	it("refuses every client method but permissions", () => {
		for (const m of [
			"fs/read_text_file",
			"fs/write_text_file",
			"terminal/create",
			"terminal/output",
			"something/new",
		])
			expect(answer(m, {})).toMatchObject({ error: { code: -32601 } });
		expect(answer("session/request_permission", {})).toEqual({
			result: { outcome: { outcome: "cancelled" } },
		});
	});

	it("counts a tool call as a tool, and thinking as output but not a tool", () => {
		const s: AgyTurnState = { text: "", started: false, toolUsed: false };
		classify(
			{ update: { sessionUpdate: "agent_thought_chunk", content: {} } },
			s,
			() => {},
		);
		expect(s).toMatchObject({ started: true, toolUsed: false, text: "" });
		classify(
			{ update: { sessionUpdate: "tool_call", toolCallId: "t" } },
			s,
			() => {},
		);
		expect(s.toolUsed).toBe(true);
		expect(failure(s, new Error("RESOURCE_EXHAUSTED"), 0)).toEqual({
			kind: "failed",
		});
	});

	it("reads models from flat or grouped selectors, and none without one", () => {
		expect(
			modelRows({
				sessionId: "s",
				configOptions: [
					{
						id: "m",
						name: "Model",
						category: "model",
						type: "select",
						currentValue: "a",
						options: [{ value: "a", name: "A" }],
					},
				],
			}),
		).toEqual([{ id: "a", label: "A" }]);
		expect(modelRows({ sessionId: "s" })).toEqual([]);
	});

	it("gives agy one MCP server, Mandate's proxy", () => {
		const p = sessionParams({
			cwd: "/t",
			mcpUrl: "u",
			secret: "s",
			systemPrompt: "p",
		});
		expect(p.mcpServers).toHaveLength(1);
		expect(p.mcpServers[0]?.name).toBe("mandate");
	});
});
