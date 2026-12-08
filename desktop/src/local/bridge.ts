/**
 * The main process's side of the page's `localSources` bridge (preload.cts). Every call is
 * checked again here: only Mandate's own page in the window's top frame gets an answer.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { app, ipcMain, type Session, shell, type WebContents } from "electron";
import { bridgeAllowed } from "../rules.ts";
import * as agy from "./agy.ts";
import { BetaStore, isBeta, refusal, shown } from "./beta.ts";
import * as claude from "./claude.ts";
import * as codex from "./codex.ts";
import { openMcpProxy } from "./proxy.ts";
import { shellPath } from "./shell-path.ts";
import {
	claudeSignIn,
	claudeSignOut,
	codexSignIn,
	codexSignOut,
	type Outcome,
} from "./sign-in.ts";
import { Sources } from "./sources.ts";
import { runTurn, type TurnEvent, turnRequest } from "./turn.ts";

const runners = {
	claude: claude.runTurn,
	codex: codex.runTurn,
	agy: agy.runTurn,
};

/** How long quitting waits for a stopped turn's report. */
const QUIT_WAIT_MS = 5_000;

export function installBridge(
	s: Session,
	appOrigin: string,
	api: string | undefined,
): { running(): boolean; stop(): Promise<void> } {
	const beta = new BetaStore(
		join(app.getPath("userData"), "local-sources.json"),
	);
	// the Terminal's PATH, so AI apps installed with npm, Homebrew or a version manager are found
	const loaded = Promise.all([
		beta.load(),
		shellPath(process.env)
			.then((p) => {
				process.env.PATH = p;
			})
			.catch(() => undefined),
	]);
	const sources = new Sources(
		{
			claude: (limitedUntil) => claude.check(homedir(), limitedUntil),
			codex: (limitedUntil) => codex.check(homedir(), limitedUntil),
			agy: (limitedUntil) => agy.check(homedir(), limitedUntil),
		},
		undefined,
		// a beta source isn't even checked (which starts it) until its warning is accepted
		(kind) =>
			beta.state().disabled.includes(kind) ||
			(isBeta(kind) && !beta.state().acknowledged.includes(kind)),
	);
	let running: AbortController | undefined;
	let finished: Promise<unknown> | undefined;

	const allowed = (e: Electron.IpcMainInvokeEvent) =>
		bridgeAllowed(
			e.senderFrame?.url,
			e.senderFrame?.parent === null,
			appOrigin,
		);

	ipcMain.handle("local-sources:list", async (e, fresh: unknown) => {
		if (!allowed(e)) return [];
		// with no core to talk to (a local web app without MANDATE_API_URL) nothing can run
		if (!api) return [];
		await loaded;
		const all = await sources.list(fresh === true);
		return all.map((r) => shown(r, beta.state()));
	});

	ipcMain.handle("local-sources:acknowledge-beta", async (e, kind: unknown) => {
		if (!allowed(e) || !isBeta(kind)) return false;
		await loaded;
		await beta.acknowledge(kind);
		return true;
	});

	ipcMain.handle(
		"local-sources:set-enabled",
		async (e, kind: unknown, on: unknown) => {
			if (!allowed(e) || !isBeta(kind) || typeof on !== "boolean") return false;
			await loaded;
			await beta.setEnabled(kind, on);
			return true;
		},
	);

	let signingIn: AbortController | undefined;
	const open = async (url: string) => {
		await shell.openExternal(url);
	};

	ipcMain.handle(
		"local-sources:sign-in",
		async (e, kind: unknown): Promise<Outcome> => {
			if (!allowed(e) || (kind !== "claude" && kind !== "codex"))
				return { ok: false, message: "Not available here." };
			if (signingIn)
				return { ok: false, message: "A sign-in is already open." };
			await loaded;
			const abort = new AbortController();
			signingIn = abort;
			try {
				const source = await sources.refresh(kind);
				if (!source.path)
					return {
						ok: false,
						message: `${source.displayName} isn't installed.`,
					};
				const r = await (kind === "claude" ? claudeSignIn : codexSignIn)(
					source.path,
					open,
					abort.signal,
				);
				if (!r.ok) return r;
				// the app itself must say it is signed in now
				const after = await sources.refresh(kind);
				return after.auth === "signed_in"
					? r
					: {
							ok: false,
							message: `${after.displayName} didn't report a signed-in account.`,
						};
			} finally {
				signingIn = undefined;
			}
		},
	);

	ipcMain.handle("local-sources:cancel-sign-in", (e) => {
		if (allowed(e)) signingIn?.abort();
	});

	ipcMain.handle(
		"local-sources:sign-out",
		async (e, kind: unknown): Promise<Outcome> => {
			if (
				!allowed(e) ||
				(kind !== "claude" && kind !== "codex" && kind !== "agy")
			)
				return { ok: false, message: "Not available here." };
			if (running)
				return { ok: false, message: "Wait for the running reply to finish." };
			await loaded;
			const source = await sources.get(kind);
			if (!source.path)
				return { ok: false, message: `${source.displayName} isn't installed.` };
			const r = await (kind === "claude"
				? claudeSignOut
				: kind === "codex"
					? codexSignOut
					: agy.signOut)(source.path);
			await sources.refresh(kind).catch(() => undefined);
			return r;
		},
	);

	ipcMain.handle("local-sources:cancel", (e) => {
		if (allowed(e)) running?.abort();
	});

	ipcMain.handle("local-sources:run-turn", async (e, raw: unknown) => {
		if (!allowed(e) || !api)
			return { ok: false, code: "unavailable", message: "Not available here." };
		const req = turnRequest(raw);
		if (!req)
			return { ok: false, code: "invalid", message: "Invalid request." };
		await loaded;
		// a beta source runs only once its warning is accepted, and never while switched off
		const refused = refusal(req.source, beta.state());
		if (refused) return refused;
		if (running)
			return { ok: false, code: "busy", message: "A turn is already running." };
		const page: WebContents = e.sender;
		const abort = new AbortController();
		running = abort;
		try {
			const turn = runTurn(
				{
					api,
					appOrigin,
					sessionFetch: (url, init) => s.fetch(url, init),
					cookie: async () =>
						(await s.cookies.get({ url: api, name: "mandate_session" }))[0]
							?.value,
					fetch: (url, init) => fetch(url, init),
					source: (kind) => sources.get(kind),
					openProxy: openMcpProxy,
					run: ({ source, ...t }, onText, signal) =>
						runners[source](t, onText, signal),
					limited: (kind, until) => sources.limited(kind, until),
					emit: (event: TurnEvent) => {
						if (!page.isDestroyed()) page.send("local-sources:event", event);
					},
				},
				req,
				abort.signal,
			);
			finished = turn;
			return await turn;
		} finally {
			running = undefined;
			finished = undefined;
		}
	});

	return {
		running: () => running !== undefined,
		/** Stops a running turn and waits a little for its report to reach the core. */
		async stop() {
			signingIn?.abort();
			running?.abort();
			const wait = new Promise((r) => setTimeout(r, QUIT_WAIT_MS));
			await Promise.race([finished, wait]);
		},
	};
}
