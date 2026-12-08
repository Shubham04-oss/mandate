/**
 * Signing an AI app on this Mac in and out from Mandate. Each runs the app's own command, so the
 * app keeps its login where it always does; the Mac app never reads, stores or sends it. Sign-in
 * opens the person's browser on the app's own sign-in page, and only a page on that app's own
 * domain is ever opened.
 *
 * The flows follow T3 Code's ClaudeAuth.ts and CodexCliAuth.ts (MIT, Copyright (c) 2026 T3 Tools
 * Inc.; see desktop/src/third_party/t3code/LICENSE), ported as plain async code.
 */
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_SHORT_LIVED_PROBE_APP_SERVER_ARGS } from "../third_party/orca/codex-read-only-app-server-args.ts";
import { childPath } from "./claude.ts";
import { initialize } from "./codex.ts";
import { CodexRpc } from "./codex-rpc.ts";

/** A sign-in the person never finishes ends after this. */
export const SIGN_IN_MS = 10 * 60_000;
const SIGN_OUT_MS = 30_000;
const POLL_MS = 250;
const MAX_URL = 16_384;

export type Outcome = { ok: true } | { ok: false; message: string };

const CLAUDE_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/;
const CODEX_HOSTS = /(?:^|\.)(?:openai\.com|chatgpt\.com)$/;

/** The link if it is a plain https page on one of `hosts`; anything else is ignored. */
export function signInUrl(text: string, hosts: RegExp): string | undefined {
	const t = text.trim();
	if (t.length > MAX_URL || /\s/.test(t)) return undefined;
	let url: URL;
	try {
		url = new URL(t);
	} catch {
		return undefined;
	}
	return url.protocol === "https:" &&
		url.username === "" &&
		url.password === "" &&
		hosts.test(url.hostname)
		? t
		: undefined;
}

function quote(v: string): string {
	return `'${v.replaceAll("'", `'"'"'`)}'`;
}

function aborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		const stop = () => reject(new Error("cancelled"));
		if (signal.aborted) stop();
		else signal.addEventListener("abort", stop, { once: true });
	});
}

/**
 * Claude Code: `claude auth login --claudeai` with BROWSER pointed at a small script that writes
 * down the link instead of opening it. The link is checked, then opened in the person's browser;
 * the CLI's own localhost callback finishes the sign-in.
 */
export async function claudeSignIn(
	path: string,
	open: (url: string) => Promise<void>,
	signal: AbortSignal,
): Promise<Outcome> {
	const dir = await mkdtemp(join(tmpdir(), "mandate-sign-in-"));
	const captured = join(dir, "url");
	const partial = join(dir, "url.partial");
	const helper = join(dir, "browser");
	await writeFile(
		helper,
		`#!/bin/sh\nprintf '%s\\n' "$1" > ${quote(partial)} && mv ${quote(partial)} ${quote(captured)}\n`,
		{ mode: 0o700 },
	);
	const child = spawn(path, ["auth", "login", "--claudeai"], {
		cwd: dir,
		stdio: ["ignore", "pipe", "ignore"],
		env: {
			...process.env,
			PATH: childPath(path, process.env),
			BROWSER: helper,
		},
	});
	const exited = new Promise<number | null>((resolve) => {
		child.on("exit", (code) => resolve(code));
		child.on("error", () => resolve(null));
	});
	// a CLI that prints its link instead of opening the browser
	let printed: string | undefined;
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		for (const line of chunk.split("\n"))
			printed ??= line.trim().startsWith("https://")
				? signInUrl(line, CLAUDE_HOSTS)
				: undefined;
	});
	let poll: ReturnType<typeof setInterval> | undefined;
	let limit: ReturnType<typeof setTimeout> | undefined;
	try {
		const link = new Promise<string>((resolve) => {
			poll = setInterval(async () => {
				const text = await readFile(captured, "utf8").catch(() => "");
				const url = signInUrl(text, CLAUDE_HOSTS) ?? printed;
				if (url) resolve(url);
			}, POLL_MS);
		});
		const timedOut = new Promise<never>((_, reject) => {
			limit = setTimeout(() => reject(new Error("timed out")), SIGN_IN_MS);
		});
		const first = await Promise.race([
			link,
			exited.then((code) => ({ code })),
			aborted(signal),
			timedOut,
		]);
		clearInterval(poll);
		// finished without a browser (already signed in)
		if (typeof first !== "string" && first.code === 0) return { ok: true };
		if (typeof first !== "string")
			return {
				ok: false,
				message: "Claude Code stopped before it showed a sign-in page.",
			};
		await open(first);
		const code = await Promise.race([exited, aborted(signal), timedOut]);
		return code === 0
			? { ok: true }
			: { ok: false, message: "Claude Code couldn't finish signing in." };
	} catch (e) {
		return {
			ok: false,
			message:
				(e as Error).message === "cancelled"
					? "Sign-in stopped."
					: "Sign-in took too long. Try again.",
		};
	} finally {
		clearInterval(poll);
		clearTimeout(limit);
		child.kill();
		await rm(dir, { recursive: true, force: true });
	}
}

/** Claude Code: `claude auth logout`. */
export function claudeSignOut(path: string): Promise<Outcome> {
	return new Promise((resolve) => {
		execFile(
			path,
			["auth", "logout"],
			{
				timeout: SIGN_OUT_MS,
				env: { ...process.env, PATH: childPath(path, process.env) },
			},
			(err) =>
				resolve(
					err
						? { ok: false, message: "Couldn't sign out of Claude Code." }
						: { ok: true },
				),
		);
	});
}

interface LoginStarted {
	type?: string;
	loginId?: string;
	authUrl?: string;
}
interface LoginCompleted {
	loginId?: string;
	success?: boolean;
	error?: string | null;
}

/**
 * Codex: a short-lived `codex app-server` starts a ChatGPT sign-in, the link it returns is opened
 * in the person's browser, and Codex's own localhost callback finishes it.
 */
export async function codexSignIn(
	path: string,
	open: (url: string) => Promise<void>,
	signal: AbortSignal,
): Promise<Outcome> {
	const dir = await mkdtemp(join(tmpdir(), "mandate-sign-in-"));
	let done: (c: LoginCompleted) => void = () => undefined;
	const completions: LoginCompleted[] = [];
	let stopped: () => void = () => undefined;
	const exited = new Promise<void>((r) => {
		stopped = r;
	});
	const rpc = new CodexRpc(path, CODEX_SHORT_LIVED_PROBE_APP_SERVER_ARGS, dir, {
		// registered before the start: Codex may finish before its reply is read
		notification: (method, params) => {
			if (method !== "account/login/completed") return;
			completions.push(params as LoginCompleted);
			done(params as LoginCompleted);
		},
		request: () => ({ error: { code: -32601, message: "Not supported" } }),
		exit: () => stopped(),
	});
	let loginId: string | undefined;
	let pending = false;
	let limit: ReturnType<typeof setTimeout> | undefined;
	try {
		await initialize(rpc);
		const started = (await rpc.request("account/login/start", {
			type: "chatgpt",
		})) as LoginStarted;
		loginId = started.loginId;
		const url =
			started.type === "chatgpt" && started.authUrl
				? signInUrl(started.authUrl, CODEX_HOSTS)
				: undefined;
		if (!loginId || !url)
			return {
				ok: false,
				message: "Codex returned an unexpected sign-in page.",
			};
		pending = true;
		const completed = new Promise<LoginCompleted>((resolve) => {
			const mine = completions.find((c) => c.loginId === loginId);
			if (mine) resolve(mine);
			done = (c) => {
				if (c.loginId === loginId) resolve(c);
			};
		});
		await open(url);
		const timedOut = new Promise<never>((_, reject) => {
			limit = setTimeout(() => reject(new Error("timed out")), SIGN_IN_MS);
		});
		const end = await Promise.race([
			completed,
			exited.then(() => undefined),
			aborted(signal),
			timedOut,
		]);
		pending = false;
		if (!end)
			return { ok: false, message: "Codex stopped before sign-in finished." };
		return end.success
			? { ok: true }
			: { ok: false, message: "Codex couldn't finish signing in." };
	} catch (e) {
		const m = (e as Error).message;
		return {
			ok: false,
			message:
				m === "cancelled"
					? "Sign-in stopped."
					: m === "timed out"
						? "Sign-in took too long. Try again."
						: "Couldn't start Codex sign-in.",
		};
	} finally {
		clearTimeout(limit);
		if (pending && loginId)
			await rpc
				.request("account/login/cancel", { loginId }, 5_000)
				.catch(() => undefined);
		rpc.close();
		await rm(dir, { recursive: true, force: true });
	}
}

/** Codex: `account/logout` on a short-lived app-server. */
export async function codexSignOut(path: string): Promise<Outcome> {
	const dir = await mkdtemp(join(tmpdir(), "mandate-sign-in-"));
	const rpc = new CodexRpc(path, CODEX_SHORT_LIVED_PROBE_APP_SERVER_ARGS, dir, {
		notification: () => undefined,
		request: () => ({ error: { code: -32601, message: "Not supported" } }),
		exit: () => undefined,
	});
	try {
		await initialize(rpc);
		await rpc.request("account/logout", undefined, SIGN_OUT_MS);
		return { ok: true };
	} catch {
		return { ok: false, message: "Couldn't sign out of Codex." };
	} finally {
		rpc.close();
		await rm(dir, { recursive: true, force: true });
	}
}
