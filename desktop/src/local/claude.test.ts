import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import {
	candidates,
	childPath,
	classify,
	mcpConfig,
	modelRow,
	runTurn,
	signedIn,
	type TurnState,
	textDelta,
	turnOptions,
} from "./claude.ts";

const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;
const assistant = (extra: Record<string, unknown>, content: unknown[] = []) =>
	msg({
		type: "assistant",
		parent_tool_use_id: null,
		message: { model: "claude-test", content },
		...extra,
	});

describe("finding Claude Code", () => {
	it("looks on PATH first, then where its installers put it", () => {
		const c = candidates({ PATH: "/usr/bin:/opt/homebrew/bin" }, "/Users/ann");
		expect(c[0]).toBe("/usr/bin/claude");
		expect(c).toContain("/Users/ann/.local/bin/claude");
		expect(c).toContain("/Users/ann/.claude/local/claude");
		expect(c.filter((p) => p === "/opt/homebrew/bin/claude")).toHaveLength(1);
	});
});

describe("model rows", () => {
	it("use Claude Code's own name, else a label from the id", () => {
		expect(modelRow({ value: "opus", displayName: "Opus" })).toEqual({
			id: "opus",
			label: "Opus",
		});
		expect(modelRow({ value: "claude-sonnet-5-5" }).label).toBe("Sonnet 5.5");
	});
});

describe("a turn's options", () => {
	const o = turnOptions({
		path: "/opt/homebrew/bin/claude",
		cwd: "/tmp/mandate-turn-x",
		mcpConfigPath: "/tmp/mandate-turn-y/mcp.json",
		systemPrompt: "You are Ann's agent.",
	});

	it("give Claude Mandate's MCP as its only server, and its tools as the only ones allowed", () => {
		expect(o.strictMcpConfig).toBe(true);
		expect(o.extraArgs).toEqual({
			"mcp-config": "/tmp/mandate-turn-y/mcp.json",
		});
		expect(o.mcpServers).toBeUndefined();
		expect(o.tools).toEqual([]);
		expect(o.allowedTools).toEqual(["mcp__mandate__*"]);
		expect(o.permissionMode).toBe("dontAsk");
	});

	it("keep the proxy's secret off the command line, in the config file", () => {
		expect(JSON.stringify(o)).not.toContain("s3cret");
		expect(
			JSON.parse(mcpConfig("http://127.0.0.1:5000/mcp", "s3cret")),
		).toEqual({
			mcpServers: {
				mandate: {
					type: "http",
					url: "http://127.0.0.1:5000/mcp",
					headers: { Authorization: "Bearer s3cret" },
				},
			},
		});
	});

	it("load none of the person's settings, hooks or saved sessions", () => {
		expect(o.settingSources).toEqual([]);
		expect(o.settings).toEqual({ disableAllHooks: true });
		expect(o.persistSession).toBe(false);
		expect(o.cwd).toBe("/tmp/mandate-turn-x");
		expect(o.systemPrompt).toBe("You are Ann's agent.");
	});

	it("find node next to an npm-installed claude, even from Finder's short PATH", () => {
		const path = childPath("/opt/homebrew/bin/claude", {
			PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
		}).split(":");
		expect(path[0]).toBe("/opt/homebrew/bin");
		expect(path).toContain("/usr/local/bin");
		expect(path).toContain("/usr/bin");
		expect(new Set(path).size).toBe(path.length);
		expect(o.env?.PATH?.split(":")[0]).toBe("/opt/homebrew/bin");
	});
});

describe("a stopped turn", () => {
	it("never starts Claude Code once Stop was pressed", async () => {
		const abort = new AbortController();
		abort.abort();
		const end = await runTurn(
			{
				path: "/nonexistent/claude",
				mcpUrl: "http://127.0.0.1:1/mcp",
				secret: "s",
				message: "hi",
				systemPrompt: "x",
			},
			() => undefined,
			abort.signal,
		);
		expect(end).toEqual({ kind: "failed" });
	});
});

describe("reading a turn", () => {
	it("streams top-level reply text, not a subagent's", () => {
		const delta = (parent: string | null) =>
			textDelta(
				msg({
					type: "stream_event",
					parent_tool_use_id: parent,
					event: {
						type: "content_block_delta",
						delta: { type: "text_delta", text: "Hi" },
					},
				}),
			);
		expect(delta(null)).toBe("Hi");
		expect(delta("tool_1")).toBeUndefined();
	});

	it("ends with the reply, its model and token counts", () => {
		const state: TurnState = { text: "" };
		classify(assistant({}), state);
		expect(
			classify(
				msg({
					type: "result",
					subtype: "success",
					is_error: false,
					result: "Hi Ann",
					usage: { input_tokens: 12, output_tokens: 3 },
				}),
				state,
			),
		).toEqual({
			kind: "replied",
			reply: "Hi Ann",
			model: "claude-test",
			inputTokens: 12,
			outputTokens: 3,
		});
	});

	it("falls back on a plan limit, with when it lifts, or on a lost sign-in", () => {
		const state: TurnState = { text: "" };
		classify(
			msg({
				type: "rate_limit_event",
				rate_limit_info: { status: "rejected", resetsAt: 1_796_500_000 },
			}),
			state,
		);
		expect(classify(assistant({ error: "rate_limit" }), state)).toEqual({
			kind: "fell_back",
			reason: "limit",
			limitedUntil: new Date(1_796_500_000_000).toISOString(),
		});
		expect(
			classify(assistant({ error: "authentication_failed" }), { text: "" }),
		).toEqual({ kind: "fell_back", reason: "signed_out" });
	});

	it("never falls back once text reached the page, so eve's reply can't follow a partial one", () => {
		expect(
			classify(assistant({ error: "rate_limit" }), { text: "Half a rep" }),
		).toEqual({ kind: "failed" });
	});

	it("never falls back once a tool has run, so Mandate's model can't run it again", () => {
		const state: TurnState = { text: "" };
		classify(assistant({}, [{ type: "tool_use", id: "t1" }]), state);
		expect(classify(assistant({ error: "rate_limit" }), state)).toEqual({
			kind: "failed",
		});
		expect(
			classify(
				msg({
					type: "result",
					subtype: "error_during_execution",
					is_error: true,
				}),
				state,
			),
		).toEqual({ kind: "failed" });
	});

	it("falls back when Claude stops before saying anything", () => {
		expect(
			classify(
				msg({
					type: "result",
					subtype: "error_during_execution",
					is_error: true,
				}),
				{
					text: "",
				},
			),
		).toEqual({ kind: "fell_back", reason: "crashed" });
	});
});

describe("signed in", () => {
	it("needs a login token, an API key or a cloud provider, not just a plan name", () => {
		// what Claude Code 2.1 reports with nobody signed in
		expect(
			signedIn({ subscriptionType: "Claude API", apiProvider: "firstParty" }),
		).toBe(false);
		expect(signedIn({ tokenSource: "none", apiProvider: "firstParty" })).toBe(
			false,
		);
		expect(
			signedIn({ tokenSource: "claude.ai", subscriptionType: "max" }),
		).toBe(true);
		expect(signedIn({ apiKeySource: "ANTHROPIC_API_KEY" })).toBe(true);
		expect(signedIn({ apiProvider: "bedrock" })).toBe(true);
	});
});
