/**
 * One chat turn on a local source, from the page's request to the core's record of it. The core
 * decides everything: it opens the turn, mints its token, runs every tool call through its gate
 * and, on a fallback, hands the message to Mandate's own model with a notice in the chat.
 */
import type { TurnEnd } from "./claude.ts";
import * as core from "./core.ts";
import {
	coreSource,
	fallbackFor,
	type LocalSource,
	type SourceKind,
} from "./source.ts";

/** Renew this long before the token expires (tokens live 5 minutes). */
const RENEW_EARLY_MS = 60_000;

/** What the page asks for: no ids it does not already have, no tokens, no paths. */
export interface TurnRequest {
	source: SourceKind;
	message: string;
	conversation?: string;
	agent?: string;
	model?: string;
}

/** What the page hears while a turn runs. */
export type TurnEvent =
	| { type: "started"; conversation: Record<string, unknown> }
	| { type: "text"; conversation: string; delta: string }
	| {
			type: "ended";
			conversation: string;
			outcome: "replied" | "failed" | "fell_back";
	  };

/** The answer to `runTurn`: where the turn went, or why the core refused it. */
export type TurnResult =
	| {
			ok: true;
			conversation: string;
			outcome: "replied" | "failed" | "fell_back";
	  }
	| { ok: false; code: string; message: string };

export interface TurnDeps {
	api: string;
	appOrigin: string;
	/** The page's session (cookies), for the start call only. */
	sessionFetch: core.Fetch;
	/** Plain fetch, for calls carrying the turn token. */
	fetch: core.Fetch;
	source: (kind: SourceKind) => Promise<LocalSource & { path?: string }>;
	openProxy: (
		target: string,
		token: () => string,
	) => Promise<{ url: string; secret: string; close(): Promise<void> }>;
	/** Runs the turn on the driver for `t.source`. */
	run: (
		t: {
			source: SourceKind;
			path: string;
			mcpUrl: string;
			secret: string;
			message: string;
			systemPrompt: string;
			model?: string;
		},
		onText: (delta: string) => void,
		signal: AbortSignal,
	) => Promise<TurnEnd>;
	/** A plan limit seen during a turn, so the picker shows it until it lifts. */
	limited: (kind: SourceKind, until: string) => void;
	emit: (e: TurnEvent) => void;
	now?: () => number;
}

export async function runTurn(
	d: TurnDeps,
	req: TurnRequest,
	signal: AbortSignal,
): Promise<TurnResult> {
	let started: core.Started;
	try {
		started = await core.start(d.sessionFetch, d.api, d.appOrigin, {
			message: req.message,
			source: coreSource[req.source],
			...(req.conversation ? { conversation: req.conversation } : {}),
			...(req.agent ? { agent: req.agent } : {}),
		});
	} catch (e) {
		if (e instanceof core.CoreError)
			return { ok: false, code: e.code, message: e.message };
		return { ok: false, code: "offline", message: "Couldn't reach Mandate." };
	}
	const conversation = started.conversation.id;
	d.emit({ type: "started", conversation: started.conversation });

	let token = started.assertion;
	let expiresAt = started.expires_at * 1000;
	const now = d.now ?? Date.now;
	let renewal: ReturnType<typeof setTimeout> | undefined;
	const schedule = () => {
		renewal = setTimeout(
			() => {
				core
					.renew(d.fetch, d.api, token, started.turn)
					.then((r) => {
						token = r.assertion;
						expiresAt = r.expires_at * 1000;
						schedule();
					})
					// a refused renewal (team switch off, member removed) ends the turn's tools
					.catch(() => undefined);
			},
			Math.max(0, expiresAt - now() - RENEW_EARLY_MS),
		);
	};

	const finish = async (r: core.Report): Promise<TurnResult> => {
		clearTimeout(renewal);
		d.emit({ type: "ended", conversation, outcome: r.outcome });
		try {
			await core.report(d.fetch, d.api, token, conversation, started.turn, r);
			return { ok: true, conversation, outcome: r.outcome };
		} catch (e) {
			const err = e instanceof core.CoreError ? e : undefined;
			return {
				ok: false,
				code: err?.code ?? "offline",
				message: err?.message ?? "Couldn't reach Mandate.",
			};
		}
	};

	const source = await d.source(req.source);
	if (source.unavailableReason || !source.path)
		return finish({
			outcome: "fell_back",
			reason: fallbackFor(source.unavailableReason ?? "not_installed"),
		});

	schedule();
	let proxy: Awaited<ReturnType<TurnDeps["openProxy"]>> | undefined;
	try {
		const instructions = await core.agentPrompt(d.fetch, d.api, token);
		proxy = await d.openProxy(`${d.api}/mcp`, () => token);
		const end = await d.run(
			{
				source: req.source,
				path: source.path,
				mcpUrl: proxy.url,
				secret: proxy.secret,
				message: req.message,
				systemPrompt: core.systemPrompt(instructions, started.memory),
				...(req.model ? { model: req.model } : {}),
			},
			(delta) => d.emit({ type: "text", conversation, delta }),
			signal,
		);
		if (end.kind === "fell_back" && end.limitedUntil)
			d.limited(req.source, end.limitedUntil);
		return finish(
			end.kind === "replied"
				? {
						outcome: "replied",
						reply: end.reply,
						...(end.model ? { model: end.model } : {}),
						...(end.inputTokens !== undefined
							? { input_tokens: end.inputTokens }
							: {}),
						...(end.outputTokens !== undefined
							? { output_tokens: end.outputTokens }
							: {}),
					}
				: end.kind === "fell_back"
					? { outcome: "fell_back", reason: end.reason }
					: { outcome: "failed" },
		);
	} catch {
		return finish({ outcome: "fell_back", reason: "crashed" });
	} finally {
		clearTimeout(renewal);
		await proxy?.close();
	}
}

const MAX_MESSAGE = 32_000;
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const MODEL = /^[A-Za-z0-9._:/[\]-]{1,100}$/;

/** The page's request as the main process accepts it; anything else is refused whole. */
export function turnRequest(raw: unknown): TurnRequest | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const r = raw as Record<string, unknown>;
	const known = new Set([
		"source",
		"message",
		"conversation",
		"agent",
		"model",
	]);
	if (Object.keys(r).some((k) => !known.has(k))) return undefined;
	if (r.source !== "claude" && r.source !== "codex" && r.source !== "agy")
		return undefined;
	if (
		typeof r.message !== "string" ||
		!r.message.trim() ||
		r.message.length > MAX_MESSAGE
	)
		return undefined;
	const opt = (v: unknown, re: RegExp) =>
		v === undefined || (typeof v === "string" && re.test(v));
	if (!opt(r.conversation, ID) || !opt(r.agent, ID) || !opt(r.model, MODEL))
		return undefined;
	return {
		source: r.source,
		message: r.message,
		...(typeof r.conversation === "string"
			? { conversation: r.conversation }
			: {}),
		...(typeof r.agent === "string" ? { agent: r.agent } : {}),
		...(typeof r.model === "string" ? { model: r.model } : {}),
	};
}
