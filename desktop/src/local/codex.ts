/**
 * Codex as a local source: find it, check it without sending a prompt, and run one turn on it
 * through `codex app-server` with Mandate's MCP as its only tools. Codex uses the person's own
 * sign-in (their ChatGPT plan or key); the Mac app never reads, copies or sends that login.
 */
// ponytail: re-check OpenAI's terms ("Using your ChatGPT plan in other apps and sites") before
// this source ships.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	isCodexAuthenticationFailure,
	isCodexUsageLimit,
} from "../third_party/orca/codex-error-info.ts";
import { CODEX_SHORT_LIVED_PROBE_APP_SERVER_ARGS } from "../third_party/orca/codex-read-only-app-server-args.ts";
import {
	codexReadOnlyMcpOff,
	codexReadOnlyThreadConfig,
} from "../third_party/orca/codex-structured-read-only.ts";
import {
	type AgentMessageDeltaNotification,
	type GetAccountRateLimitsResponse,
	type GetAccountResponse,
	type ItemNotification,
	type ModelListResponse,
	type RateLimitSnapshot,
	SERVER_REQUESTS,
	type ThreadItem,
	type ThreadStartParams,
	type ThreadStartResponse,
	type ThreadTokenUsageUpdatedNotification,
	type TurnCompletedNotification,
	type TurnError,
} from "../third_party/t3code/codex-app-server-protocol.ts";
import { FIRST_TOKEN_MS, find, type TurnEnd, version } from "./claude.ts";
import { CodexRpc, type Handlers } from "./codex-rpc.ts";
import { account as accountOf, type Check, type Model } from "./source.ts";

/** Orca's minimum supported Codex: older app-servers lack the v2 thread and turn methods. */
export const MINIMUM_VERSION = "0.136.0";
const CHECK_MS = 20_000;
/** The MCP server's name in Codex; its tools show as `mandate.<tool>`. */
const SERVER = "mandate";

/** Where `codex` lives: PATH first, then the installers' usual places (a Mac app has a short PATH). */
export function candidates(env: NodeJS.ProcessEnv, home: string): string[] {
	const fromPath = (env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((dir) => join(dir, "codex"));
	return [
		...fromPath,
		"/opt/homebrew/bin/codex",
		"/usr/local/bin/codex",
		join(home, ".local", "bin", "codex"),
		join(home, ".codex", "bin", "codex"),
	].filter((p, i, all) => all.indexOf(p) === i);
}

/** Signed in: a ChatGPT account, an API key or a cloud provider; none means signed out. */
export function signedIn(r: GetAccountResponse): boolean {
	return r.account !== undefined && r.account !== null;
}

/** When the plan's limit lifts, while one is reached (ISO time), from a rate-limit snapshot. */
export function limitedUntil(
	s: RateLimitSnapshot | undefined,
	now: number,
): string | undefined {
	if (!s) return undefined;
	const windows = [s.primary, s.secondary].filter(
		(w): w is NonNullable<typeof w> =>
			!!w && (w.usedPercent >= 100 || !!s.rateLimitReachedType),
	);
	const resets = windows
		.map((w) => w.resetsAt)
		.filter((t): t is number => typeof t === "number" && t * 1000 > now);
	return resets.length > 0
		? new Date(Math.max(...resets) * 1000).toISOString()
		: undefined;
}

/** Visible models for the picker, the default first. */
export function modelRows(r: ModelListResponse): Model[] {
	return [...r.data]
		.filter((m) => !m.hidden)
		.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
		.map((m) => ({ id: m.model, label: m.displayName || m.model }));
}

/** Every server request is declined: Mandate's turns allow no command, edit, input or grant. */
export function decline(method: string): ReturnType<Handlers["request"]> {
	switch (method) {
		case SERVER_REQUESTS.commandApproval:
		case SERVER_REQUESTS.fileChangeApproval:
			return { result: { decision: "decline" } };
		case SERVER_REQUESTS.mcpElicitation:
			return { result: { action: "decline" } };
		case SERVER_REQUESTS.userInput:
			return { result: { answers: {} } };
		case SERVER_REQUESTS.permissionsApproval:
			return { result: { permissions: {} } };
		case SERVER_REQUESTS.legacyApplyPatchApproval:
		case SERVER_REQUESTS.legacyExecCommandApproval:
			return {
				result: {
					decision: { denied: { rejection: "Not allowed in Mandate." } },
				},
			};
		default:
			return { error: { code: -32601, message: "Not supported by Mandate." } };
	}
}

/** The thread for one turn: read-only, every built-in tool and the person's MCP servers off. */
export function threadParams(t: {
	cwd: string;
	mcpUrl: string;
	secret: string;
	systemPrompt: string;
	model?: string;
	mcpOff: Record<string, false>;
}): ThreadStartParams {
	if (`mcp_servers.${SERVER}.enabled` in t.mcpOff)
		throw new Error("A Codex MCP server is already named mandate");
	return {
		cwd: t.cwd,
		sandbox: "read-only",
		approvalPolicy: "never",
		ephemeral: true,
		// ponytail: added to Codex's own instructions, which still describe its (switched-off) tools
		developerInstructions: t.systemPrompt,
		...(t.model ? { model: t.model } : {}),
		config: {
			...codexReadOnlyThreadConfig(),
			...t.mcpOff,
			[`mcp_servers.${SERVER}.url`]: t.mcpUrl,
			[`mcp_servers.${SERVER}.http_headers`]: {
				Authorization: `Bearer ${t.secret}`,
			},
		},
	};
}

/** Items that are not the model's output, so they don't meet the first-token deadline. */
const NOT_OUTPUT = new Set(["userMessage", "hookPrompt"]);

/** Whether an item is a call to Mandate's MCP server, the only tool a turn may use. */
export function mandateTool(item: ThreadItem): boolean {
	const i = item as ThreadItem & { server?: unknown };
	return i.type === "mcpToolCall" && i.server === SERVER;
}

/** Item types a turn shows that are not tools; any other item is a tool the model ran. */
const NOT_TOOLS = new Set([
	"agentMessage",
	"reasoning",
	"userMessage",
	"plan",
	"hookPrompt",
	"contextCompaction",
	"enteredReviewMode",
	"exitedReviewMode",
]);

export interface CodexTurnState {
	text: string;
	started: boolean;
	toolUsed: boolean;
	model?: string;
	limitedUntil?: string;
	inputTokens?: number;
	outputTokens?: number;
	error?: TurnError;
}

/** Reads one notification of a turn; returns the turn's end once it is known. */
export function classify(
	method: string,
	params: unknown,
	state: CodexTurnState,
	onText: (delta: string) => void,
	now: number,
): TurnEnd | undefined {
	switch (method) {
		case "item/agentMessage/delta": {
			const { delta } = params as AgentMessageDeltaNotification;
			state.started = true;
			state.text += delta;
			onText(delta);
			return undefined;
		}
		case "item/started": {
			const { item } = params as ItemNotification;
			// the person's own message and hooks come before the model says anything
			if (!NOT_OUTPUT.has(item.type)) state.started = true;
			if (NOT_TOOLS.has(item.type)) return undefined;
			state.toolUsed = true;
			// a tool that isn't Mandate's means the lock-down failed: stop the app-server now
			return mandateTool(item) ? undefined : { kind: "failed" };
		}
		case "thread/tokenUsage/updated": {
			const { last } = (params as ThreadTokenUsageUpdatedNotification)
				.tokenUsage;
			state.inputTokens = last.inputTokens;
			state.outputTokens = last.outputTokens;
			return undefined;
		}
		case "account/rateLimits/updated": {
			const until = limitedUntil(
				(params as GetAccountRateLimitsResponse).rateLimits,
				now,
			);
			if (until) state.limitedUntil = until;
			return undefined;
		}
		case "error": {
			const p = params as { error: TurnError; willRetry: boolean };
			if (!p.willRetry) state.error = p.error;
			return undefined;
		}
		case "turn/completed": {
			const { turn } = params as TurnCompletedNotification;
			if (turn.status === "completed")
				return {
					kind: "replied",
					reply: state.text,
					...(state.model ? { model: state.model } : {}),
					...(state.inputTokens !== undefined
						? { inputTokens: state.inputTokens }
						: {}),
					...(state.outputTokens !== undefined
						? { outputTokens: state.outputTokens }
						: {}),
				};
			return failure(state, turn.error ?? state.error);
		}
		default:
			return undefined;
	}
}

/** How a turn that did not complete ends: never a fallback once a tool ran or text streamed. */
export function failure(
	state: CodexTurnState,
	error: TurnError | undefined | null,
): TurnEnd {
	if (state.toolUsed || state.text) return { kind: "failed" };
	const payload = { error };
	if (isCodexUsageLimit(payload))
		return {
			kind: "fell_back",
			reason: "limit",
			...(state.limitedUntil ? { limitedUntil: state.limitedUntil } : {}),
		};
	if (isCodexAuthenticationFailure(payload))
		return { kind: "fell_back", reason: "signed_out" };
	return { kind: "fell_back", reason: "crashed" };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), "mandate-turn-"));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export async function initialize(rpc: CodexRpc) {
	await rpc.request("initialize", {
		clientInfo: { name: "mandate_desktop", title: "Mandate", version: "0.1.0" },
		capabilities: { experimentalApi: true },
	});
	rpc.notify("initialized");
}

/** Checks Codex: installed, version, sign-in, plan limit and models, through one idle app-server. */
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
		const rpc = new CodexRpc(
			bin,
			CODEX_SHORT_LIVED_PROBE_APP_SERVER_ARGS,
			cwd,
			{
				notification: () => undefined,
				request: decline,
				exit: () => undefined,
			},
		);
		try {
			await initialize(rpc);
			const account = (await rpc.request(
				"account/read",
				{},
				CHECK_MS,
			)) as GetAccountResponse;
			if (!signedIn(account)) return { ...base, auth: "signed_out" as const };
			const models = (await rpc.request(
				"model/list",
				{},
				CHECK_MS,
			)) as ModelListResponse;
			// only a ChatGPT plan has limits to read; a key or cloud account has none here
			const limits =
				account.account?.type === "chatgpt"
					? ((await rpc
							.request("account/rateLimits/read", {}, CHECK_MS)
							.catch(() => undefined)) as
							| GetAccountRateLimitsResponse
							| undefined)
					: undefined;
			// a limit a turn ran into stands until it lifts, even if this read missed it
			const until = limitedUntil(limits?.rateLimits, Date.now()) ?? seenLimit;
			const who =
				account.account?.type === "chatgpt"
					? accountOf(account.account.email, account.account.planType)
					: undefined;
			return {
				...base,
				auth: "signed_in" as const,
				...(who ? { account: who } : {}),
				models: modelRows(models),
				...(until ? { limitedUntil: until } : {}),
			};
		} catch {
			return { ...base, auth: "unknown" as const };
		} finally {
			rpc.close();
		}
	});
}

/**
 * Runs one turn on Codex: a fresh read-only thread with Mandate's MCP as its only server, the
 * agent's instructions, and every approval declined. Same endings and fallbacks as Claude's.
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
	if (signal.aborted) return { kind: "failed" };
	return withTempDir(
		(cwd) =>
			new Promise<TurnEnd>((resolve) => {
				const state: CodexTurnState = {
					text: "",
					started: false,
					toolUsed: false,
				};
				let done = false;
				const finish = (end: TurnEnd) => {
					if (done) return;
					done = true;
					clearTimeout(deadline);
					signal.removeEventListener("abort", stop);
					rpc.close();
					resolve(end);
				};
				const rpc = new CodexRpc(
					t.path,
					CODEX_SHORT_LIVED_PROBE_APP_SERVER_ARGS,
					cwd,
					{
						notification: (method, params) => {
							// nothing reaches the page once the turn has ended
							if (done) return;
							const end = classify(method, params, state, onText, Date.now());
							if (end) finish(end);
						},
						request: decline,
						exit: () => finish(failure(state, state.error)),
					},
				);
				const deadline = setTimeout(() => {
					if (!state.started && !state.toolUsed)
						finish({ kind: "fell_back", reason: "no_first_token" });
				}, FIRST_TOKEN_MS);
				// closing the app-server ends the turn; nothing it started outlives it
				const stop = () => finish({ kind: "failed" });
				signal.addEventListener("abort", stop, { once: true });
				// Stop pressed while the temp folder was made: the listener above never fires
				if (signal.aborted) stop();
				void (async () => {
					await initialize(rpc);
					const mcpOff = await codexReadOnlyMcpOff(rpc, cwd);
					const thread = (await rpc.request(
						"thread/start",
						threadParams({ ...t, cwd, mcpOff }),
					)) as ThreadStartResponse;
					state.model = thread.model;
					await rpc.request("turn/start", {
						threadId: thread.thread.id,
						input: [{ type: "text", text: t.message }],
					});
				})().catch(() => finish(failure(state, state.error)));
			}),
	);
}
