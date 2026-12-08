/**
 * Runs the AI apps runtime as a background process: started the first time the AI apps page asks,
 * on a free loopback port, started again with backoff if it stops, and stopped when the app quits.
 * The state machine is Electron-free and tested with fakes; the process helpers are below it.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { PlainError, type RuntimeState } from "./types.ts";

/** A started runtime process. */
export interface RuntimeProcess {
	/** Settles once the process has ended, however it ended. */
	exited: Promise<void>;
	kill(signal: "SIGTERM" | "SIGKILL"): void;
}

export interface SupervisorDeps {
	/** The checked executable; downloads it first if needed, reporting the fraction done. */
	ensureBinary(
		onProgress: (fraction: number | undefined) => void,
	): Promise<string>;
	launch(binary: string, port: number): RuntimeProcess;
	freePort(): Promise<number>;
	/** One readiness check: true once the server answers. */
	probe(base: string): Promise<boolean>;
	sleep(ms: number): Promise<void>;
	now(): number;
}

/** The ready runtime: its address, and a number that changes with every (re)start. */
export interface Running {
	base: string;
	binary: string;
	generation: number;
}

/** Waits before each new start after a crash; past the last, it stays failed until asked again. */
export const restartDelays = [1_000, 2_000, 4_000, 8_000, 16_000];
// the first start migrates the runtime's database, which can take a while
const readyTimeoutMs = 90_000;
const probeEveryMs = 250;
const stopGraceMs = 5_000;
// a run this long was healthy, so a crash after it starts the backoff afresh
const stableAfterMs = 60_000;

export class Supervisor {
	readonly #deps: SupervisorDeps;
	#state: RuntimeState = { state: "off" };
	readonly #listeners = new Set<(state: RuntimeState) => void>();
	#starting: Promise<RuntimeState> | undefined;
	#child: RuntimeProcess | undefined;
	#running: Running | undefined;
	#crashes = 0;
	#stopping = false;
	#generation = 0;

	constructor(deps: SupervisorDeps) {
		this.#deps = deps;
	}

	state(): RuntimeState {
		return { ...this.#state };
	}

	running(): Running | undefined {
		return this.#running && { ...this.#running };
	}

	onState(listener: (state: RuntimeState) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Starts the runtime unless it is running or starting; settles once ready or failed. */
	start(): Promise<RuntimeState> {
		if (this.#state.state === "ready") return Promise.resolve(this.state());
		if (!this.#starting) {
			this.#stopping = false;
			this.#crashes = 0;
			this.#starting = this.#firstStart().finally(() => {
				this.#starting = undefined;
			});
		}
		return this.#starting;
	}

	/** Stops the runtime: asks it to end, then ends it if it hasn't in a few seconds. */
	async stop(): Promise<void> {
		this.#stopping = true;
		this.#running = undefined;
		const child = this.#child;
		this.#child = undefined;
		if (child) {
			child.kill("SIGTERM");
			const ended = await Promise.race([
				child.exited.then(() => true),
				this.#deps.sleep(stopGraceMs).then(() => false),
			]);
			if (!ended) child.kill("SIGKILL");
		}
		this.#set({ state: "off" });
	}

	#set(state: RuntimeState): RuntimeState {
		this.#state = state;
		for (const listener of this.#listeners) listener(this.state());
		return this.state();
	}

	#fail(message: string): RuntimeState {
		return this.#set({ state: "failed", message });
	}

	async #firstStart(): Promise<RuntimeState> {
		this.#set({ state: "starting", message: "Starting AI apps…" });
		let binary: string;
		try {
			binary = await this.#deps.ensureBinary((fraction) =>
				this.#set({
					state: "downloading",
					...(fraction === undefined ? {} : { progress: fraction }),
					message: "Downloading AI apps support…",
				}),
			);
		} catch (error) {
			// only the messages written for people reach the page, never a file error with a path
			return this.#fail(
				error instanceof PlainError
					? error.message
					: "Couldn't download AI apps support. Try again.",
			);
		}
		return this.#keepStarting(binary, false);
	}

	/** Starts until one start is ready, waiting longer before each retry, up to the cap. */
	async #keepStarting(
		binary: string,
		afterCrash: boolean,
	): Promise<RuntimeState> {
		for (let attempt = 0; ; attempt++) {
			if (this.#stopping) return this.state();
			if (attempt > 0 || afterCrash) {
				if (this.#crashes >= restartDelays.length)
					return this.#fail("AI apps keep stopping. Try again.");
				const delay = restartDelays[this.#crashes];
				this.#crashes += 1;
				this.#set({ state: "starting", message: "Starting AI apps again…" });
				await this.#deps.sleep(delay);
				if (this.#stopping) return this.state();
			}
			if (await this.#launchOnce(binary)) return this.state();
		}
	}

	/** One start: true once the runtime answers, false if it ended or never answered. */
	async #launchOnce(binary: string): Promise<boolean> {
		if (this.#state.state !== "starting")
			this.#set({ state: "starting", message: "Starting AI apps…" });
		const port = await this.#deps.freePort();
		const base = `http://127.0.0.1:${port}`;
		const child = this.#deps.launch(binary, port);
		this.#child = child;
		const startedAt = this.#deps.now();
		let exited = false;
		void child.exited.then(() => {
			exited = true;
			if (this.#child !== child) return;
			this.#child = undefined;
			if (this.#running) this.#crashed(binary, startedAt);
		});
		const deadline = startedAt + readyTimeoutMs;
		while (!exited && !this.#stopping && this.#deps.now() < deadline) {
			if (await this.#deps.probe(base).catch(() => false)) {
				if (exited || this.#stopping) break;
				this.#generation += 1;
				this.#running = { base, binary, generation: this.#generation };
				this.#set({ state: "ready" });
				return true;
			}
			await this.#deps.sleep(probeEveryMs);
		}
		if (!exited && this.#child === child) {
			this.#child = undefined;
			child.kill("SIGKILL");
		}
		return false;
	}

	#crashed(binary: string, startedAt: number) {
		this.#running = undefined;
		if (this.#stopping) return;
		if (this.#deps.now() - startedAt >= stableAfterMs) this.#crashes = 0;
		this.#set({ state: "starting", message: "Starting AI apps again…" });
		this.#starting ??= this.#keepStarting(binary, true).finally(() => {
			this.#starting = undefined;
		});
	}
}

/** `t3 serve`'s arguments: this computer only, no browser. */
export function serveArgs(port: number): string[] {
	return [
		"serve",
		"--host",
		"127.0.0.1",
		"--port",
		String(port),
		"--no-browser",
	];
}

/**
 * The runtime's environment: the user's own (so it finds their AI apps), its home, no telemetry.
 * A Mac app opened from Finder gets only /usr/bin:/bin:/usr/sbin:/sbin, so the installers' usual
 * places go first, or the runtime finds no `claude`, `codex` or `node`.
 */
export function runtimeEnv(
	base: NodeJS.ProcessEnv,
	home: string,
): NodeJS.ProcessEnv {
	const user = base.HOME;
	const path = [
		"/opt/homebrew/bin",
		"/usr/local/bin",
		...(user ? [join(user, ".local", "bin")] : []),
		...(base.PATH ?? "").split(delimiter),
	]
		.filter((d, i, all) => d && all.indexOf(d) === i)
		.join(delimiter);
	return {
		...base,
		PATH: path,
		T3CODE_HOME: home,
		T3CODE_NO_BROWSER: "true",
		DO_NOT_TRACK: "1",
		T3CODE_TELEMETRY_ENABLED: "false",
		T3CODE_OTEL_SDK_DISABLED: "true",
		OTEL_SDK_DISABLED: "true",
	};
}

/**
 * A line of the runtime's output with anything secret-looking taken out: at start it prints a
 * one-time pairing token and a pairing link that carries it.
 */
export function redact(line: string): string {
	if (/token|pair/i.test(line)) return "[a line about pairing, not shown]";
	// the pairing link is also drawn as a QR code in block characters, one row per line
	if (/[\u2580-\u259f]/.test(line)) return "[a line about pairing, not shown]";
	return line.replace(/[A-Za-z0-9_-]{12,}/g, "[…]");
}

/** Starts the runtime; its output goes to `onLine`, redacted, never raw. */
export function spawnRuntime(
	binary: string,
	port: number,
	env: NodeJS.ProcessEnv,
	cwd: string,
	onLine: (line: string) => void,
): RuntimeProcess {
	// the runtime is a self-contained executable, run directly: this app's runAsNode fuse is off
	const child = spawn(binary, serveArgs(port), {
		env,
		cwd,
		stdio: ["ignore", "pipe", "pipe"],
	});
	for (const stream of [child.stdout, child.stderr])
		createInterface({ input: stream }).on("line", (line) =>
			onLine(redact(line)),
		);
	const exited = new Promise<void>((resolve) => {
		child.once("exit", () => resolve());
		child.once("error", () => resolve());
	});
	return {
		exited,
		kill: (signal) => {
			if (child.exitCode === null && child.signalCode === null)
				child.kill(signal);
		},
	};
}

/** A port free on the loopback interface right now. */
export function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() =>
				port ? resolve(port) : reject(new Error("No free port.")),
			);
		});
	});
}

/** True once the server answers at all; a 5xx or no answer means not yet. */
export async function probe(base: string): Promise<boolean> {
	try {
		const response = await fetch(base, {
			redirect: "manual",
			signal: AbortSignal.timeout(2_000),
		});
		await response.body?.cancel();
		return response.status < 500;
	} catch {
		return false;
	}
}
