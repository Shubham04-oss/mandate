/**
 * Antigravity (beta) as a local source: find `agy`, check it without sending a prompt, and run one
 * turn on it over `agy acp` (the Agent Client Protocol, JSON-RPC on stdio) with Mandate's MCP as its
 * only server. agy runs unmodified on its own home and sign-in; the Mac app never opens, reads or
 * copies its login or token files, and a check proves sign-in only by asking agy for a session.
 */
// ponytail: re-check antigravity.google/docs/faq before release. Only the unmodified harness, driven
// over ACP, is allowed here; never agy's OAuth token or any file it keeps its login in.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	antigravityQuotaFailure,
	isAntigravityQuotaNotice,
} from "../third_party/orca/antigravity-quota-notice.ts";
import {
	AGENT_METHODS,
	CLIENT_METHODS,
	type InitializeRequest,
	type InitializeResponse,
	type NewSessionRequest,
	type NewSessionResponse,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionConfigOption,
	type SessionNotification,
} from "../third_party/t3code/acp-protocol.ts";
import { FIRST_TOKEN_MS, find, type TurnEnd, version } from "./claude.ts";
import { CodexRpc, type Handlers, RpcError } from "./codex-rpc.ts";
import type { Check, Model } from "./source.ts";

/** Orca's oldest agy that runs a chat over ACP and takes an appended system prompt. */
export const MINIMUM_VERSION = "1.5.5";
const CHECK_MS = 20_000;
/** ACP's "authentication required" error: agy is signed out. */
export const AUTH_REQUIRED = -32000;
const SERVER = "mandate";
const ARGS = ["acp"] as const;
// agy updating itself mid-turn would end the turn; the person's own agy updates it.
const ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };

/** Where `agy` lives: PATH first, then its installer's usual places (a Mac app has a short PATH). */
export function candidates(env: NodeJS.ProcessEnv, home: string): string[] {
	const fromPath = (env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => join(dir, "agy"));
	return [
		...fromPath,
		join(home, ".local", "bin", "agy"),
		"/opt/homebrew/bin/agy",
		"/usr/local/bin/agy",
	].filter((p, i, all) => all.indexOf(p) === i);
}

/**
 * Every permission agy asks for is declined: Mandate issues none over ACP, and every tool that
 * matters goes through the core's gate on the MCP proxy. Picks a reject option, else cancels.
 */
export function decline(params: unknown): RequestPermissionResponse {
	const options = (params as Partial<RequestPermissionRequest> | undefined)
		?.options;
	const reject = Array.isArray(options)
		? (options.find((o) => o.kind === "reject_once") ??
			options.find((o) => o.kind === "reject_always"))
		: undefined;
	return {
		outcome: reject
			? { outcome: "selected", optionId: reject.optionId }
			: { outcome: "cancelled" },
	};
}

/** Answers agy's requests: permissions declined, file and terminal methods refused. */
export function answer(
	method: string,
	params: unknown,
): ReturnType<Handlers["request"]> {
	if (method === CLIENT_METHODS.session_request_permission)
		return { result: decline(params) };
	// fs/* and terminal/* too: the client said it has neither, and a turn touches no file or shell
	return { error: { code: -32601, message: "Not supported by Mandate." } };
}

/** The client side of `initialize`: no file system, no terminal. */
export const INITIALIZE: InitializeRequest = {
	protocolVersion: 1,
	clientCapabilities: {
		fs: { readTextFile: false, writeTextFile: false },
		terminal: false,
	},
	clientInfo: { name: "mandate_desktop", title: "Mandate", version: "0.1.0" },
};

/** Whether agy appends `_meta.antigravity.systemPrompt.append` to its system prompt (Orca's test). */
export function takesSystemPrompt(r: InitializeResponse): boolean {
	const meta = r.agentCapabilities?._meta as
		| { antigravity?: { systemPrompt?: { append?: unknown } } }
		| null
		| undefined;
	return meta?.antigravity?.systemPrompt?.append === true;
}

/** The session for one turn: Mandate's proxy as the one MCP server, the agent's instructions. */
export function sessionParams(t: {
	cwd: string;
	mcpUrl: string;
	secret: string;
	systemPrompt: string;
}): NewSessionRequest {
	return {
		cwd: t.cwd,
		mcpServers: [
			{
				type: "http",
				name: SERVER,
				url: t.mcpUrl,
				headers: [{ name: "Authorization", value: `Bearer ${t.secret}` }],
			},
		],
		_meta: { antigravity: { systemPrompt: { append: t.systemPrompt } } },
	};
}

/** agy's model selector, if its session has one. */
function modelOption(
	r: NewSessionResponse,
): Extract<SessionConfigOption, { type: "select" }> | undefined {
	return r.configOptions?.find(
		(o): o is Extract<SessionConfigOption, { type: "select" }> =>
			o.type === "select" && o.category === "model",
	);
}

/** Models for the picker, from the session's model selector (grouped or flat). */
export function modelRows(r: NewSessionResponse): Model[] {
	const option = modelOption(r);
	if (!option) return [];
	return option.options
		.flatMap((o) => ("options" in o ? o.options : [o]))
		.map((o) => ({ id: o.value, label: o.name || o.value }));
}

export interface AgyTurnState {
	text: string;
	started: boolean;
	toolUsed: boolean;
	/** agy's own notice that the quota ran out, held back from the reply. */
	quota?: string;
	/** Tool calls agy announced, by id: each must reach Mandate's proxy. */
	calls?: Set<string>;
	/** agy ran (or tried) a tool that isn't Mandate's: the turn stops. */
	violation?: boolean;
}

/** Tool kinds an MCP tool call may carry; agy's own file, shell and web tools carry others. */
const MCP_KINDS = new Set([undefined, null, "other"]);

/** How long a tool call agy announces may take to reach the proxy before the turn stops. */
export const CALL_WAIT_MS = 5_000;

/** Reads one `session/update`; text streams to onText, tool calls mark the turn. */
export function classify(
	params: unknown,
	state: AgyTurnState,
	onText: (delta: string) => void,
): void {
	const update = (params as SessionNotification | undefined)?.update;
	switch (update?.sessionUpdate) {
		case "agent_message_chunk": {
			const content = (
				update as { content?: { type?: string; text?: unknown } }
			).content;
			if (content?.type !== "text" || typeof content.text !== "string") return;
			if (isAntigravityQuotaNotice(content.text)) {
				state.quota = content.text;
				return;
			}
			state.started = true;
			state.text += content.text;
			onText(content.text);
			return;
		}
		case "agent_thought_chunk":
		case "plan":
			state.started = true;
			return;
		case "tool_call":
		case "tool_call_update": {
			// counted even if declined: once a tool may have run, the turn never goes to eve
			state.started = true;
			state.toolUsed = true;
			const call = update as { toolCallId?: unknown; kind?: unknown };
			if (!MCP_KINDS.has(call.kind as string | undefined))
				state.violation = true;
			if (
				update.sessionUpdate === "tool_call" &&
				typeof call.toolCallId === "string"
			) {
				state.calls ??= new Set();
				state.calls.add(call.toolCallId);
			}
			return;
		}
		default:
			return;
	}
}

/** How a turn that did not reply ends: never a fallback once a tool ran or text streamed. */
export function failure(
	state: AgyTurnState,
	error: unknown,
	now: number,
): TurnEnd {
	if (state.toolUsed || state.text) return { kind: "failed" };
	const words = [state.quota, error instanceof Error ? error.message : ""]
		.filter(Boolean)
		.join("\n");
	const quota = antigravityQuotaFailure(words, now);
	if (quota)
		return {
			kind: "fell_back",
			reason: "limit",
			...(quota.resetsAt !== undefined
				? { limitedUntil: new Date(quota.resetsAt).toISOString() }
				: {}),
		};
	if (error instanceof RpcError && error.code === AUTH_REQUIRED)
		return { kind: "fell_back", reason: "signed_out" };
	return { kind: "fell_back", reason: "crashed" };
}

/** How a turn ends once `session/prompt` answers. */
export function ended(
	r: PromptResponse,
	state: AgyTurnState,
	model: string | undefined,
	now: number,
): TurnEnd {
	if (r.stopReason === "refusal" || r.stopReason === "cancelled")
		return failure(state, undefined, now);
	// a turn that only says the quota ran out is a limit, not a reply
	if (!state.text && !state.toolUsed && state.quota)
		return failure(state, undefined, now);
	return {
		kind: "replied",
		reply: state.text,
		...(model ? { model } : {}),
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

function spawnAgy(
	path: string,
	cwd: string,
	handlers: Omit<Handlers, "request">,
): CodexRpc {
	return new CodexRpc(
		path,
		ARGS,
		cwd,
		{ ...handlers, request: answer },
		{ env: ENV, jsonrpc: true },
	);
}

/**
 * Checks agy: installed, version, sign-in and models. Sign-in is proved by opening a session in an
 * empty folder (agy refuses one with ACP's auth error when signed out); no prompt is sent.
 */
export async function check(
	home: string,
	seenLimit: string | undefined,
	path?: string,
): Promise<Check & { path?: string }> {
	const bin = path ?? (await find(candidates(process.env, home)));
	if (!bin)
		return {
			installed: false,
			minimumVersion: MINIMUM_VERSION,
			auth: "unknown",
		};
	const v = await version(bin);
	const base = {
		installed: true,
		path: bin,
		minimumVersion: MINIMUM_VERSION,
		version: v,
	};
	if (!v) return { ...base, auth: "unknown" };
	return withTempDir(async (cwd) => {
		const rpc = spawnAgy(bin, cwd, {
			notification: () => undefined,
			exit: () => undefined,
		});
		try {
			await rpc.request(AGENT_METHODS.initialize, INITIALIZE, CHECK_MS);
			const session = (await rpc.request(
				AGENT_METHODS.session_new,
				{ cwd, mcpServers: [] } satisfies NewSessionRequest,
				CHECK_MS,
			)) as NewSessionResponse;
			return {
				...base,
				auth: "signed_in" as const,
				models: modelRows(session),
				// agy has no limit to read without a turn; one a turn ran into stands until it lifts
				...(seenLimit ? { limitedUntil: seenLimit } : {}),
			};
		} catch (e) {
			const signedOut = e instanceof RpcError && e.code === AUTH_REQUIRED;
			return { ...base, auth: signedOut ? "signed_out" : "unknown" };
		} finally {
			rpc.close();
		}
	});
}

/**
 * Runs one turn on agy: a fresh session in an empty temp folder with Mandate's MCP as its only
 * server and the agent's instructions appended to agy's system prompt. Every permission is
 * declined and file and terminal requests refused. Same endings and fallbacks as Claude's.
 */
export async function runTurn(
	t: {
		path: string;
		mcpUrl: string;
		secret: string;
		/** `tools/call` requests through Mandate's proxy so far. */
		toolCalls?: () => number;
		/** For tests: how long an announced tool call may take to reach the proxy. */
		callWaitMs?: number;
		message: string;
		systemPrompt: string;
		model?: string;
	},
	onText: (delta: string) => void,
	signal: AbortSignal,
): Promise<TurnEnd> {
	if (signal.aborted) return { kind: "failed" };
	// with no proxy count to compare, no tool call can be shown to be Mandate's
	const toolCalls = t.toolCalls ?? (() => 0);
	return withTempDir(
		(cwd) =>
			new Promise<TurnEnd>((resolve) => {
				const state: AgyTurnState = {
					text: "",
					started: false,
					toolUsed: false,
				};
				let done = false;
				const checks: ReturnType<typeof setTimeout>[] = [];
				const finish = (end: TurnEnd) => {
					if (done) return;
					done = true;
					clearTimeout(deadline);
					for (const c of checks) clearTimeout(c);
					signal.removeEventListener("abort", stop);
					rpc.close();
					resolve(end);
				};
				const rpc = spawnAgy(t.path, cwd, {
					notification: (method, params) => {
						if (done || method !== CLIENT_METHODS.session_update) return;
						const before = state.calls?.size ?? 0;
						classify(params, state, onText);
						if (state.violation) return finish({ kind: "failed" });
						const announced = state.calls?.size ?? 0;
						// agy's own tools and the person's MCP servers never reach the proxy
						if (announced > before)
							checks.push(
								setTimeout(() => {
									if (toolCalls() < announced) finish({ kind: "failed" });
								}, t.callWaitMs ?? CALL_WAIT_MS),
							);
					},
					exit: () => finish(failure(state, undefined, Date.now())),
				});
				const deadline = setTimeout(() => {
					if (!state.started && !state.toolUsed)
						finish({ kind: "fell_back", reason: "no_first_token" });
				}, FIRST_TOKEN_MS);
				// closing agy ends the turn; nothing it started outlives it
				const stop = () => finish({ kind: "failed" });
				signal.addEventListener("abort", stop, { once: true });
				if (signal.aborted) stop();
				void (async () => {
					const init = (await rpc.request(
						AGENT_METHODS.initialize,
						INITIALIZE,
					)) as InitializeResponse;
					// without it the agent's instructions would not reach the model
					if (!takesSystemPrompt(init))
						throw new Error("agy does not take a system prompt");
					const session = (await rpc.request(
						AGENT_METHODS.session_new,
						sessionParams({ ...t, cwd }),
					)) as NewSessionResponse;
					const option = modelOption(session);
					let model = option?.currentValue;
					if (t.model && option && t.model !== model) {
						await rpc.request(AGENT_METHODS.session_set_config_option, {
							sessionId: session.sessionId,
							configId: option.id,
							value: t.model,
						});
						model = t.model;
					}
					const r = (await rpc.request(
						AGENT_METHODS.session_prompt,
						{
							sessionId: session.sessionId,
							prompt: [{ type: "text", text: t.message }],
						},
						// a turn with tool calls runs longer than one request's timeout
						10 * 60_000,
					)) as PromptResponse;
					// a reply can't stand if a tool call it announced never reached the proxy
					if (toolCalls() < (state.calls?.size ?? 0))
						return finish({ kind: "failed" });
					finish(ended(r, state, model, Date.now()));
				})().catch((e) => finish(failure(state, e, Date.now())));
			}),
	);
}

/**
 * Signs agy out through ACP's `logout`, when this agy offers it. agy's sign-in stays in the
 * Antigravity app, which owns its Google login.
 */
export async function signOut(
	path: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
	const failed = {
		ok: false as const,
		message: "Sign out from the Antigravity app.",
	};
	return withTempDir(async (cwd) => {
		const rpc = spawnAgy(path, cwd, {
			notification: () => undefined,
			exit: () => undefined,
		});
		try {
			const init = (await rpc.request(
				AGENT_METHODS.initialize,
				INITIALIZE,
				CHECK_MS,
			)) as InitializeResponse & {
				agentCapabilities?: { auth?: { logout?: unknown } };
			};
			if (!init.agentCapabilities?.auth?.logout) return failed;
			await rpc.request("logout", {}, CHECK_MS);
			return { ok: true as const };
		} catch {
			return failed;
		} finally {
			rpc.close();
		}
	});
}
