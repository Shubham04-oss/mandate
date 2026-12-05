/**
 * Claude Code as a local source: find it, check it without sending a prompt, and run one turn on
 * it with Mandate's MCP as its only tools. Runs the person's installed `claude` through the Agent
 * SDK, so Claude uses its own sign-in; the Mac app never reads, copies or sends that login.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import {
	type AccountInfo,
	type Options,
	query,
	type SDKMessage,
	type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
	CLAUDE_HOOKS_OFF,
	isEnterpriseRefusal,
} from "../third_party/orca/claude-background-run-isolation.ts";
import {
	labelFromModelId,
	withoutClaudeVendor,
} from "../third_party/orca/model-id-label.ts";
import {
	type Check,
	type FallbackReason,
	type Model,
	parseVersion,
} from "./source.ts";

/** CLIs before 2.0.43 have no `dontAsk` permission mode (Orca's TOOL_POLICY_REFUSAL range). */
export const MINIMUM_VERSION = "2.0.43";
/** No first token by then and the turn goes to Mandate's model (eve's default deadline). */
export const FIRST_TOKEN_MS = 8_000;
const CHECK_MS = 20_000;

/** Where `claude` lives: PATH first, then the installers' usual places (a Mac app has a short PATH). */
export function candidates(env: NodeJS.ProcessEnv, home: string): string[] {
	const fromPath = (env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => join(dir, "claude"));
	return [
		...fromPath,
		join(home, ".local", "bin", "claude"),
		join(home, ".claude", "local", "claude"),
		"/opt/homebrew/bin/claude",
		"/usr/local/bin/claude",
	].filter((p, i, all) => all.indexOf(p) === i);
}

export async function find(paths: string[]): Promise<string | undefined> {
	for (const p of paths) {
		if (
			await access(p, constants.X_OK).then(
				() => true,
				() => false,
			)
		)
			return p;
	}
	return undefined;
}

export async function version(path: string): Promise<string | undefined> {
	const { stdout } = await promisify(execFile)(path, ["--version"], {
		timeout: 5_000,
	}).catch(() => ({ stdout: "" }));
	return parseVersion(stdout);
}

/** A model row for the picker: Claude Code's display name, else a label from its id. */
export function modelRow(m: { value: string; displayName?: string }): Model {
	return {
		id: m.value,
		label:
			m.displayName?.trim() || withoutClaudeVendor(labelFromModelId(m.value)),
	};
}

/** A prompt stream that sends nothing until closed, so a check costs no turn. */
function idle(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
	return {
		async *[Symbol.asyncIterator]() {
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
		},
	};
}

/**
 * Signed in: a login token or an API key Claude Code would use, or a cloud provider's own auth.
 * Signed out still reports a subscription type ("Claude API"), so that proves nothing.
 */
export function signedIn(a: AccountInfo): boolean {
	if (a.apiProvider !== undefined && a.apiProvider !== "firstParty")
		return true;
	const set = (v: string | undefined) =>
		v !== undefined && v !== "" && v !== "none";
	return set(a.tokenSource) || set(a.apiKeySource);
}

/** Options shared by checks and turns: no settings, hooks, skills or tools of the person's own. */
function locked(path: string, cwd: string): Options {
	return {
		pathToClaudeCodeExecutable: path,
		cwd,
		settingSources: [],
		settings: CLAUDE_HOOKS_OFF,
		tools: [],
		strictMcpConfig: true,
		persistSession: false,
	};
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), "mandate-turn-"));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function timeout<T>(p: Promise<T>, ms: number): Promise<T> {
	return Promise.race([
		p,
		new Promise<T>((_, reject) =>
			setTimeout(() => reject(new Error("timed out")), ms),
		),
	]);
}

/** Checks Claude Code: installed, version, sign-in and models, through one idle session. */
export async function check(
	home: string,
	limitedUntil: string | undefined,
): Promise<Check & { path?: string }> {
	const path = await find(candidates(process.env, home));
	if (!path)
		return {
			installed: false,
			minimumVersion: MINIMUM_VERSION,
			auth: "unknown",
		};
	const v = await version(path);
	const base = {
		installed: true,
		path,
		minimumVersion: MINIMUM_VERSION,
		version: v,
	};
	if (!v) return { ...base, auth: "unknown" };
	return withTempDir(async (cwd) => {
		const abort = new AbortController();
		const q = query({
			prompt: idle(abort.signal),
			options: { ...locked(path, cwd), abortController: abort },
		});
		try {
			const [account, models] = await timeout(
				Promise.all([q.accountInfo(), q.supportedModels()]),
				CHECK_MS,
			);
			const auth = signedIn(account) ? "signed_in" : "signed_out";
			return {
				...base,
				auth,
				models: models.map(modelRow),
				...(limitedUntil ? { limitedUntil } : {}),
			};
		} catch {
			return { ...base, auth: "unknown" as const };
		} finally {
			abort.abort();
			q.close();
		}
	});
}

/** The options for one turn: Mandate's MCP as the only server and its tools the only ones allowed. */
export function turnOptions(t: {
	path: string;
	cwd: string;
	mcpUrl: string;
	secret: string;
	systemPrompt: string;
	model?: string;
	strictMcp: boolean;
}): Options {
	return {
		...locked(t.path, t.cwd),
		strictMcpConfig: t.strictMcp,
		mcpServers: {
			mandate: {
				type: "http",
				url: t.mcpUrl,
				headers: { Authorization: `Bearer ${t.secret}` },
			},
		},
		allowedTools: ["mcp__mandate__*"],
		permissionMode: "dontAsk",
		systemPrompt: t.systemPrompt,
		includePartialMessages: true,
		maxTurns: 40,
		...(t.model ? { model: t.model } : {}),
	};
}

export type TurnEnd =
	| {
			kind: "replied";
			reply: string;
			model?: string;
			inputTokens?: number;
			outputTokens?: number;
	  }
	| { kind: "fell_back"; reason: FallbackReason; limitedUntil?: string }
	| { kind: "failed" };

/** Reads one message of a turn; returns the turn's end once it is known. */
export interface TurnState {
	text: string;
	model?: string;
	limitedUntil?: string;
	/** A tool ran: the turn can no longer go to eve, which would run it again. */
	toolUsed?: boolean;
}

export function classify(m: SDKMessage, state: TurnState): TurnEnd | undefined {
	switch (m.type) {
		case "rate_limit_event":
			if (m.rate_limit_info.status === "rejected" && m.rate_limit_info.resetsAt)
				state.limitedUntil = new Date(
					m.rate_limit_info.resetsAt * 1000,
				).toISOString();
			return undefined;
		case "assistant":
			if (m.parent_tool_use_id === null && m.message.model)
				state.model = m.message.model;
			if (m.message.content.some((b) => b.type === "tool_use"))
				state.toolUsed = true;
			if (m.error && state.toolUsed) return { kind: "failed" };
			if (m.error === "rate_limit" || m.error === "billing_error")
				return {
					kind: "fell_back",
					reason: "limit",
					...(state.limitedUntil ? { limitedUntil: state.limitedUntil } : {}),
				};
			if (
				m.error === "authentication_failed" ||
				m.error === "oauth_org_not_allowed" ||
				m.error === "account_on_hold"
			)
				return { kind: "fell_back", reason: "signed_out" };
			return undefined;
		case "result":
			if (m.subtype === "success" && !m.is_error)
				return {
					kind: "replied",
					reply: m.result,
					...(state.model ? { model: state.model } : {}),
					inputTokens: m.usage.input_tokens,
					outputTokens: m.usage.output_tokens,
				};
			return state.text || state.toolUsed
				? { kind: "failed" }
				: { kind: "fell_back", reason: "crashed" };
		default:
			return undefined;
	}
}

/** The text a stream event adds to the reply, if any (top-level text only, never thinking). */
export function textDelta(m: SDKMessage): string | undefined {
	if (m.type !== "stream_event" || m.parent_tool_use_id !== null)
		return undefined;
	const e = m.event;
	return e.type === "content_block_delta" && e.delta.type === "text_delta"
		? e.delta.text
		: undefined;
}

/**
 * Runs one turn. `onText` streams the reply; with no first token by FIRST_TOKEN_MS, or a process
 * that dies before replying, the turn falls back. Retries once without strict MCP when an
 * enterprise MCP config refuses it (Orca's rule).
 */
export async function runTurn(
	t: {
		path: string;
		mcpUrl: string;
		secret: string;
		message: string;
		systemPrompt: string;
		model?: string;
	},
	onText: (delta: string) => void,
	signal: AbortSignal,
): Promise<TurnEnd> {
	return withTempDir(async (cwd) => {
		for (const strictMcp of [true, false]) {
			let stderr = "";
			const abort = new AbortController();
			const stop = () => abort.abort();
			signal.addEventListener("abort", stop, { once: true });
			const state: TurnState = { text: "" };
			let started = false;
			const deadline = setTimeout(() => {
				if (!started) abort.abort();
			}, FIRST_TOKEN_MS);
			const q = query({
				prompt: t.message,
				options: {
					...turnOptions({ ...t, cwd, strictMcp }),
					abortController: abort,
					stderr: (d) => {
						stderr = (stderr + d).slice(-4_000);
					},
				},
			});
			try {
				for await (const m of q) {
					// any output from the model meets the first-token deadline, a tool call too
					if (m.type === "stream_event" || m.type === "assistant")
						started = true;
					const delta = textDelta(m);
					if (delta) {
						state.text += delta;
						onText(delta);
					}
					const end = classify(m, state);
					if (end) return end;
				}
				if (!started && strictMcp && isEnterpriseRefusal(stderr)) continue;
				return started || state.toolUsed
					? { kind: "failed" }
					: { kind: "fell_back", reason: "crashed" };
			} catch {
				if (signal.aborted) return { kind: "failed" };
				if (!started && strictMcp && isEnterpriseRefusal(stderr)) continue;
				if (!started && !state.toolUsed)
					return {
						kind: "fell_back",
						reason: abort.signal.aborted ? "no_first_token" : "crashed",
					};
				return { kind: "failed" };
			} finally {
				clearTimeout(deadline);
				signal.removeEventListener("abort", stop);
				q.close();
			}
		}
		return { kind: "fell_back", reason: "crashed" };
	});
}
