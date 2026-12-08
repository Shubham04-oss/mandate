import { describe, expect, it } from "vitest";
import {
	redact,
	restartDelays,
	runtimeEnv,
	Supervisor,
	type SupervisorDeps,
	serveArgs,
} from "./supervisor.ts";
import { PlainError, type RuntimeState } from "./types.ts";

interface FakeChild {
	signals: string[];
	exit(): void;
}

/**
 * A runtime that answers once `up` says so. Time moves only when the supervisor sleeps, so
 * backoff and timeouts are seen exactly and the tests take no real time.
 */
function fakeRuntime(options: { up?: () => boolean; download?: boolean } = {}) {
	let now = 0;
	const children: FakeChild[] = [];
	const slept: number[] = [];
	const states: RuntimeState[] = [];
	const probed: string[] = [];
	const deps: SupervisorDeps = {
		ensureBinary: async (onProgress) => {
			if (options.download) {
				onProgress(0.5);
				onProgress(1);
			}
			return "/runtime/t3";
		},
		launch: () => {
			let exit = () => {};
			const exited = new Promise<void>((resolve) => {
				exit = resolve;
			});
			const child: FakeChild = { signals: [], exit };
			children.push(child);
			return {
				exited,
				kill: (signal) => {
					child.signals.push(signal);
					exit();
				},
			};
		},
		freePort: async () => 40_000 + children.length,
		probe: async (base) => {
			probed.push(base);
			return options.up?.() ?? true;
		},
		sleep: async (ms) => {
			slept.push(ms);
			now += ms;
		},
		now: () => now,
	};
	const supervisor = new Supervisor(deps);
	supervisor.onState((s) => states.push(s));
	return {
		supervisor,
		children,
		slept,
		states,
		probed,
		tick: (ms: number) => (now += ms),
	};
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("starting the runtime", () => {
	it("starts on a loopback port and reports ready", async () => {
		const r = fakeRuntime();
		expect(r.supervisor.state()).toEqual({ state: "off" });
		expect(await r.supervisor.start()).toEqual({ state: "ready" });
		expect(r.probed[0]).toBe("http://127.0.0.1:40000");
		expect(r.supervisor.running()).toEqual({
			base: "http://127.0.0.1:40000",
			binary: "/runtime/t3",
			generation: 1,
		});
		// asked again, it stays the same process
		await r.supervisor.start();
		expect(r.children).toHaveLength(1);
	});

	it("shows the download's progress first", async () => {
		const r = fakeRuntime({ download: true });
		await r.supervisor.start();
		expect(r.states.map((s) => s.state)).toEqual([
			"starting",
			"downloading",
			"downloading",
			"starting",
			"ready",
		]);
		expect(r.states[1]?.progress).toBe(0.5);
	});

	it("fails in plain words when the runtime can't be had", async () => {
		const r = fakeRuntime();
		const s = new Supervisor({
			...({} as SupervisorDeps),
			ensureBinary: async () => {
				throw new PlainError("AI apps need a Mac with Apple silicon.");
			},
		});
		expect(await s.start()).toEqual({
			state: "failed",
			message: "AI apps need a Mac with Apple silicon.",
		});
		expect(r.children).toHaveLength(0);
	});

	it("gives up on a runtime that never answers, ending it", async () => {
		const r = fakeRuntime({ up: () => false });
		const state = await r.supervisor.start();
		expect(state.state).toBe("failed");
		expect(r.children[0]?.signals).toEqual(["SIGKILL"]);
		expect(r.children).toHaveLength(restartDelays.length + 1);
	});
});

describe("when the runtime stops", () => {
	it("starts it again after a short wait, as a new generation", async () => {
		const r = fakeRuntime();
		await r.supervisor.start();
		r.children[0]?.exit();
		await settle();
		await r.supervisor.start();
		expect(r.supervisor.state().state).toBe("ready");
		expect(r.slept).toContain(restartDelays[0]);
		expect(r.supervisor.running()?.generation).toBe(2);
	});

	it("waits longer each time, then stays failed until asked again", async () => {
		const r = fakeRuntime();
		await r.supervisor.start();
		for (const _ of restartDelays) {
			r.children.at(-1)?.exit();
			await settle();
			expect(r.supervisor.state().state).toBe("ready");
		}
		r.children.at(-1)?.exit();
		await settle();
		expect(r.supervisor.state()).toEqual({
			state: "failed",
			message: "AI apps keep stopping. Try again.",
		});
		expect(r.slept.filter((ms) => ms >= 1_000)).toEqual(restartDelays);
		// a new ask starts afresh
		expect((await r.supervisor.start()).state).toBe("ready");
	});

	it("starts the backoff afresh after a long healthy run", async () => {
		const r = fakeRuntime();
		await r.supervisor.start();
		r.children[0]?.exit();
		await settle();
		await r.supervisor.start();
		r.tick(10 * 60_000);
		r.children.at(-1)?.exit();
		await settle();
		await r.supervisor.start();
		expect(r.slept.filter((ms) => ms >= 1_000)).toEqual([1_000, 1_000]);
	});
});

describe("stopping the runtime", () => {
	it("asks it to end, and never starts it again", async () => {
		const r = fakeRuntime();
		await r.supervisor.start();
		await r.supervisor.stop();
		await settle();
		expect(r.children[0]?.signals).toEqual(["SIGTERM"]);
		expect(r.supervisor.state()).toEqual({ state: "off" });
		expect(r.supervisor.running()).toBeUndefined();
		expect(r.children).toHaveLength(1);
	});
});

describe("the runtime's process", () => {
	it("listens on this computer only", () => {
		expect(serveArgs(4321)).toEqual([
			"serve",
			"--host",
			"127.0.0.1",
			"--port",
			"4321",
			"--no-browser",
		]);
	});

	it("runs in its own home with telemetry off", () => {
		const env = runtimeEnv(
			{ PATH: "/usr/bin", HOME: "/Users/a" },
			"/data/ai-apps",
		);
		expect(env).toMatchObject({
			PATH: "/opt/homebrew/bin:/usr/local/bin:/Users/a/.local/bin:/usr/bin",
			HOME: "/Users/a",
			T3CODE_HOME: "/data/ai-apps",
			DO_NOT_TRACK: "1",
			T3CODE_TELEMETRY_ENABLED: "false",
			T3CODE_OTEL_SDK_DISABLED: "true",
		});
	});

	it("never logs its pairing token", () => {
		expect(redact("Token: TVMZ3694KVYN")).not.toContain("TVMZ3694KVYN");
		// a row of the pairing QR code
		expect(redact("  █ ▄█▀█████  ▄█▀▄█▄ █ █ ▄█  ▀ █")).toBe(
			"[a line about pairing, not shown]",
		);
		expect(
			redact("Pairing URL: http://127.0.0.1:1/pair#token=abc"),
		).not.toContain("abc");
		expect(redact("session k2J9xQ0pLmN4vB7c issued")).not.toContain(
			"k2J9xQ0pLmN4vB7c",
		);
		expect(redact("Listening on http://127.0.0.1:47811")).toBe(
			"Listening on http://127.0.0.1:47811",
		);
	});
});
