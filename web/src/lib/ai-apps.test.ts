import { afterEach, describe, expect, it } from "vitest";
import {
	type Agent,
	agentControl,
	agentOn,
	aiAppsBridge,
	backAt,
	bridgeError,
	type MandateAgents,
	runtimeLine,
	signedIn,
	statusLine,
} from "./ai-apps.ts";

const agent = (over: Partial<Agent> = {}): Agent => ({
	id: "claude",
	name: "Claude Code",
	driver: "claude",
	status: "ready",
	models: [],
	canInstall: true,
	canSignIn: true,
	builtIn: true,
	checkedAt: "2026-12-07T09:00:00Z",
	...over,
});

const models = (...labels: string[]) =>
	labels.map((label) => ({ id: label.toLowerCase(), label }));

describe("an AI app's status line", () => {
	it("names the models when it's ready, counting past three", () => {
		expect(statusLine(agent())).toBe("Ready");
		expect(
			statusLine(agent({ models: models("Sonnet 5.5", "Opus 5.5") })),
		).toBe("Ready · Sonnet 5.5, Opus 5.5");
		expect(statusLine(agent({ models: models("A", "B", "C", "D", "E") }))).toBe(
			"Ready · A, B, C and 2 more",
		);
	});

	it("says what each other state means in plain words", () => {
		expect(statusLine(agent({ status: "sign_in" }))).toBe("Sign in to use it");
		expect(statusLine(agent({ status: "not_installed" }))).toBe(
			"Not installed",
		);
		// a step only the app itself can take says where to take it
		expect(statusLine(agent({ status: "sign_in", canSignIn: false }))).toBe(
			"Sign in from Claude Code itself, then check again",
		);
		expect(
			statusLine(agent({ status: "not_installed", canInstall: false })),
		).toBe("Not installed. Install it, then check again");
		expect(statusLine(agent({ status: "off" }))).toBe("Off");
		expect(statusLine(agent({ status: "needs_update" }))).toBe(
			"Update available",
		);
		expect(statusLine(agent({ status: "checking" }))).toBe("Checking…");
		expect(statusLine(agent({ status: "limited" }))).toBe("Limit reached");
	});

	it("gives the engine's own words for an error", () => {
		expect(
			statusLine(agent({ status: "error", message: "The CLI crashed." })),
		).toBe("The CLI crashed.");
		expect(statusLine(agent({ status: "error" }))).toBe("Something went wrong");
	});

	it("says when a limit lifts: the time today, the day too if later", () => {
		const now = new Date(2026, 11, 7, 9, 0);
		const today = new Date(2026, 11, 7, 14, 30);
		const time = today.toLocaleTimeString([], {
			hour: "numeric",
			minute: "2-digit",
		});
		expect(
			statusLine(
				agent({ status: "limited", limitedUntil: today.toISOString() }),
				now,
			),
		).toBe(`Limit reached, back at ${time}`);
		const tomorrow = new Date(2026, 11, 8, 14, 30);
		expect(backAt(tomorrow.toISOString(), now)).toBe(
			`${tomorrow.toLocaleDateString([], { weekday: "short" })} ${time}`,
		);
	});
});

describe("an AI app's one control", () => {
	it("is a switch while it can run, on unless it's off", () => {
		for (const status of ["ready", "off", "limited"] as const)
			expect(agentControl(agent({ status }))).toBe("switch");
		expect(agentOn(agent({ status: "ready" }))).toBe(true);
		expect(agentOn(agent({ status: "limited" }))).toBe(true);
		expect(agentOn(agent({ status: "off" }))).toBe(false);
	});

	it("is the one step it needs first, when the engine can take it", () => {
		expect(agentControl(agent({ status: "not_installed" }))).toBe("install");
		expect(agentControl(agent({ status: "sign_in" }))).toBe("sign_in");
		expect(agentControl(agent({ status: "needs_update" }))).toBe("update");
		expect(agentControl(agent({ status: "error" }))).toBe("retry");
	});

	it("is Check again for a step only the app itself can take, and nothing while checking", () => {
		expect(
			agentControl(agent({ status: "not_installed", canInstall: false })),
		).toBe("check");
		expect(agentControl(agent({ status: "sign_in", canSignIn: false }))).toBe(
			"check",
		);
		expect(agentControl(agent({ status: "checking" }))).toBeNull();
		// an update it can't install still runs as it is
		expect(
			agentControl(agent({ status: "needs_update", canInstall: false })),
		).toBe("switch");
	});
});

describe("an AI app's menu", () => {
	it("offers Sign out only once it's signed in through the engine", () => {
		for (const status of ["ready", "limited", "needs_update"] as const)
			expect(signedIn(agent({ status }))).toBe(true);
		for (const status of ["sign_in", "not_installed", "off", "error"] as const)
			expect(signedIn(agent({ status }))).toBe(false);
		expect(signedIn(agent({ canSignIn: false }))).toBe(false);
	});
});

describe("the engine getting ready", () => {
	it("says it starts, then that it's looking once it's up", () => {
		expect(runtimeLine(null)).toBe("Starting AI apps…");
		expect(runtimeLine({ state: "starting" })).toBe("Starting AI apps…");
		expect(runtimeLine({ state: "ready" })).toBe("Looking for AI apps…");
	});

	it("says the first download happens once, with how far it is", () => {
		expect(runtimeLine({ state: "downloading" })).toBe(
			"Setting up AI apps for the first time…",
		);
		expect(runtimeLine({ state: "downloading", progress: 0.424 })).toBe(
			"Setting up AI apps for the first time · 42%",
		);
	});
});

describe("a bridge call's failure", () => {
	it("drops Electron's wrapper and keeps the engine's sentence", () => {
		const wrapped = new Error(
			"Error invoking remote method 'agents:install': Error: npm isn't installed.",
		);
		expect(bridgeError(wrapped)).toBe("npm isn't installed.");
		expect(bridgeError(new Error("Not signed in."))).toBe("Not signed in.");
	});

	it("falls back to the shared sentence when there are no words", () => {
		expect(bridgeError("nope")).toBe("Something went wrong. Try again.");
		expect(bridgeError(new Error(""))).toBe("Something went wrong. Try again.");
	});
});

describe("the bridge", () => {
	afterEach(() => {
		(globalThis as { window?: unknown }).window = undefined;
	});

	it("is absent outside the Mac app", () => {
		expect(aiAppsBridge()).toBeUndefined();
		(globalThis as { window?: unknown }).window = {};
		expect(aiAppsBridge()).toBeUndefined();
	});

	it("is the one the Mac app set on the window", () => {
		const bridge = {} as MandateAgents;
		(globalThis as { window?: unknown }).window = { mandateAgents: bridge };
		expect(aiAppsBridge()).toBe(bridge);
	});
});
