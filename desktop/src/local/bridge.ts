/**
 * The main process's side of the page's `localSources` bridge (preload.cts). Every call is
 * checked again here: only Mandate's own page in the window's top frame gets an answer.
 */
import { homedir } from "node:os";
import { ipcMain, type Session, type WebContents } from "electron";
import { bridgeAllowed } from "../rules.ts";
import * as claude from "./claude.ts";
import * as codex from "./codex.ts";
import { openMcpProxy } from "./proxy.ts";
import { Sources } from "./sources.ts";
import { runTurn, type TurnEvent, turnRequest } from "./turn.ts";

/** How long quitting waits for a stopped turn's report. */
const QUIT_WAIT_MS = 5_000;

export function installBridge(
	s: Session,
	appOrigin: string,
	api: string | undefined,
): { running(): boolean; stop(): Promise<void> } {
	const sources = new Sources({
		claude: (limitedUntil) => claude.check(homedir(), limitedUntil),
		codex: (limitedUntil) => codex.check(homedir(), limitedUntil),
	});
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
		return sources.list(fresh === true);
	});

	ipcMain.handle("local-sources:cancel", (e) => {
		if (allowed(e)) running?.abort();
	});

	ipcMain.handle("local-sources:run-turn", async (e, raw: unknown) => {
		if (!allowed(e) || !api)
			return { ok: false, code: "unavailable", message: "Not available here." };
		const req = turnRequest(raw);
		if (!req)
			return { ok: false, code: "invalid", message: "Invalid request." };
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
						(source === "codex" ? codex.runTurn : claude.runTurn)(
							t,
							onText,
							signal,
						),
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
			running?.abort();
			const wait = new Promise((r) => setTimeout(r, QUIT_WAIT_MS));
			await Promise.race([finished, wait]);
		},
	};
}
