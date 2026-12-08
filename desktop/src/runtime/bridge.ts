/**
 * Wires the AI apps runtime into the app: a preload on the session that gives Mandate's page
 * `window.mandateAgents`, the IPC behind it (only from Mandate's own top frame, every argument
 * checked), and the runtime stopped when the app quits. Nothing starts until the page asks.
 */
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	app,
	BrowserWindow,
	dialog,
	type IpcMainEvent,
	type IpcMainInvokeEvent,
	ipcMain,
	type Session,
	shell,
	type WebContents,
} from "electron";
import { bridgeAllowed, isApp } from "../rules.ts";
import { AgentsService } from "./agents.ts";
import { isOpenable } from "./catalog.ts";
import { assetFor, downloadUrl, ensureRuntime } from "./install.ts";
import {
	type Call,
	channels,
	errorReply,
	parseCall,
	type Reply,
} from "./ipc.ts";
import { RpcClient } from "./rpc.ts";
import { RuntimeSession } from "./session.ts";
import {
	freePort,
	probe,
	runtimeEnv,
	Supervisor,
	spawnRuntime,
} from "./supervisor.ts";
import { type AgentsEvent, PlainError } from "./types.ts";

function senderAllowed(
	event: IpcMainEvent | IpcMainInvokeEvent,
	origin: string,
): boolean {
	const frame = event.senderFrame;
	return bridgeAllowed(frame?.url, frame?.parent === null, origin);
}

function runCli(
	binary: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	cwd: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			binary,
			args,
			{ env, cwd, timeout: 30_000, maxBuffer: 1_048_576 },
			// the output holds a token: never put it in an error or a log
			(error, stdout) =>
				error
					? reject(new Error("Couldn't sign in to the AI apps runtime."))
					: resolve(stdout),
		);
	});
}

/** Registers `window.mandateAgents` for Mandate's page at `origin` on this session. */
export function registerAgents(ses: Session, origin: string) {
	const home = join(app.getPath("userData"), "ai-apps");
	const env = runtimeEnv(process.env, home);
	const asset = assetFor(process.platform, process.arch);
	// the runtime's output, redacted, only while building the app
	const log = (line: string) => {
		if (!app.isPackaged) console.log(`[ai-apps] ${line}`);
	};

	const supervisor = new Supervisor({
		ensureBinary: async (onProgress) => {
			if (!asset)
				throw new PlainError("AI apps need a Mac with Apple silicon.");
			await mkdir(home, { recursive: true });
			return ensureRuntime({
				home,
				asset,
				url: downloadUrl(asset),
				onProgress,
			});
		},
		launch: (binary, port) => spawnRuntime(binary, port, env, home, log),
		freePort,
		probe,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: Date.now,
	});

	// one session per executable: its token lives in the runtime's own database
	let session: { binary: string; tokens: RuntimeSession } | undefined;
	const tokensFor = (binary: string) => {
		if (session?.binary !== binary)
			session = {
				binary,
				tokens: new RuntimeSession((args) => runCli(binary, args, env, home)),
			};
		return session.tokens;
	};

	const watchers = new Set<WebContents>();
	const emit = (event: AgentsEvent) => {
		for (const contents of watchers) {
			if (contents.isDestroyed()) watchers.delete(contents);
			// the page may have left Mandate since it asked
			else if (isApp(contents.getURL(), origin))
				contents.send(channels.event, event);
		}
	};

	const service = new AgentsService({
		runtime: supervisor,
		connect: (running) => {
			const tokens = tokensFor(running.binary);
			return new RpcClient({
				base: running.base,
				token: () => tokens.token(),
				onRefused: () => tokens.clear(),
			});
		},
		openExternal: (url) => {
			if (isOpenable(url)) void shell.openExternal(url);
		},
		emit,
		// a native question on the Mac, so a page alone can never make it download and run code
		confirm: async ({ message, detail }) => {
			const options = {
				type: "question" as const,
				buttons: ["Cancel", "Continue"],
				defaultId: 1,
				cancelId: 0,
				message,
				detail,
			};
			const window = BrowserWindow.getFocusedWindow();
			const { response } = window
				? await dialog.showMessageBox(window, options)
				: await dialog.showMessageBox(options);
			return response === 1;
		},
	});

	const run = (call: Call, sender: WebContents): unknown => {
		switch (call.method) {
			case "runtime":
				return service.runtime();
			case "start":
				return service.start();
			case "watch":
				watchers.add(sender);
				return undefined;
			case "list":
				return service.list(call.fresh);
			case "setEnabled":
				return service.setEnabled(call.id, call.enabled);
			case "install":
				return service.install(call.id);
			case "signIn":
				return service.signIn(call.id);
			case "signOut":
				return service.signOut(call.id);
			case "search":
				return service.search(call.query);
			case "add":
				return service.add(call.id);
			case "remove":
				return service.remove(call.id);
		}
	};

	ses.registerPreloadScript({
		type: "frame",
		id: "mandate-agents",
		filePath: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
	});
	ipcMain.on(channels.allowed, (event) => {
		event.returnValue = senderAllowed(event, origin);
	});
	ipcMain.handle(
		channels.call,
		async (event, method: unknown, ...args: unknown[]): Promise<Reply> => {
			if (!senderAllowed(event, origin))
				return { ok: false, message: "Not allowed." };
			const call = parseCall(method, args);
			if (!call) return { ok: false, message: "That request isn't valid." };
			try {
				return { ok: true, value: await run(call, event.sender) };
			} catch (error) {
				return errorReply(error);
			}
		},
	);

	// stop the runtime before the app ends, so it doesn't outlive it; a second Quit waits for the first
	let stopping: Promise<void> | undefined;
	let stopped = false;
	app.on("will-quit", (event) => {
		if (stopped || (!stopping && supervisor.state().state === "off")) return;
		event.preventDefault();
		if (stopping) return;
		stopping = supervisor.stop().finally(() => {
			stopped = true;
			app.quit();
		});
	});
}
