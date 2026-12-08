import { describe, expect, it } from "vitest";
import {
	addMutation,
	agentStatus,
	applyConfigEvent,
	authStep,
	configFrom,
	enableMutation,
	installProgress,
	isOpenable,
	isSafeId,
	type RuntimeProvider,
	registryInstanceId,
	removeMutation,
	scrub,
	shownProvider,
	toAgents,
	toCatalog,
} from "./catalog.ts";

// trimmed from a real `server.getConfig` reply of runtime 0.1.14 on a fresh machine
const runtimeConfig = {
	providers: [
		{
			instanceId: "codex",
			driver: "codex",
			displayName: "Codex",
			setup: { canAuthenticate: false, canInstall: false },
			enabled: true,
			installed: false,
			version: null,
			status: "error",
			auth: { status: "unknown" },
			checkedAt: "2026-12-07T17:07:30.151Z",
			message: "Could not start Codex CLI (`codex`). Che\u2026",
			models: [],
		},
		{
			instanceId: "claudeAgent",
			driver: "claudeAgent",
			displayName: "Claude",
			setup: { canAuthenticate: false, canInstall: false },
			enabled: true,
			installed: true,
			version: "2.1.337",
			status: "error",
			auth: { status: "unauthenticated" },
			checkedAt: "2026-12-07T17:07:30.154Z",
			message:
				"Claude Code is not authenticated. Run `claude auth login` and try again.",
			models: [
				{ slug: "claude-opus-5-5", name: "Claude Opus 5.5", isCustom: false },
				{
					slug: "claude-sonnet-5-5",
					name: "Claude Sonnet 5.5",
					isCustom: false,
				},
			],
			compatibilityAdvisory: { status: "supported" },
		},
		{
			instanceId: "cursor",
			driver: "cursor",
			displayName: "Grok Build",
			setup: { canAuthenticate: true, canInstall: false },
			enabled: false,
			installed: false,
			version: null,
			status: "disabled",
			auth: { status: "unknown", canLogout: true },
			checkedAt: "2026-12-07T17:07:30.169Z",
			message: "Grok Build is disabled in T3 Code settings.",
			models: [],
		},
		{
			instanceId: "opencode",
			driver: "opencode",
			displayName: "OpenCode",
			setup: { canAuthenticate: false, canInstall: false },
			enabled: false,
			installed: false,
			version: null,
			status: "disabled",
			auth: { status: "unknown" },
			checkedAt: "2026-12-07T17:07:30.160Z",
			message: "OpenCode is disabled in T3 Code settings.",
			models: [],
			usageLimits: {
				checkedAt: "2026-12-07T17:07:30.160Z",
				windows: [],
				needsUsageAccess: true,
			},
		},
		{
			instanceId: "antigravity",
			driver: "antigravity",
			displayName: "Antigravity",
			setup: { canAuthenticate: true, canInstall: true },
			enabled: false,
			installed: false,
			version: null,
			status: "disabled",
			auth: { status: "unknown", type: "oauth-personal" },
			checkedAt: "2026-12-07T17:07:29.700Z",
			message: "Antigravity is disabled in T3 Code settings.",
			models: [],
		},
	],
	settings: { providerInstances: {} },
};

const config = configFrom(runtimeConfig);

function provider(overrides: Partial<RuntimeProvider> = {}): RuntimeProvider {
	return {
		instanceId: "claudeAgent",
		driver: "claudeAgent",
		enabled: true,
		installed: true,
		version: "2.1.337",
		status: "ready",
		auth: { status: "authenticated" },
		checkedAt: "2026-12-07T17:07:30.154Z",
		models: [],
		...overrides,
	};
}

describe("the AI apps the page lists", () => {
	it("shows the supported built-ins and hides the runtime's others", () => {
		expect(toAgents(config).map((a) => a.id)).toEqual([
			"codex",
			"claudeAgent",
			"cursor",
			"opencode",
		]);
	});

	it("reads each one's status in plain words", () => {
		const status = Object.fromEntries(
			toAgents(config).map((a) => [a.id, a.status]),
		);
		expect(status).toEqual({
			codex: "not_installed",
			claudeAgent: "sign_in",
			cursor: "off",
			opencode: "off",
		});
	});

	it("names, versions and models them as the page shows them", () => {
		const claude = toAgents(config).find((a) => a.id === "claudeAgent");
		expect(claude).toEqual({
			id: "claudeAgent",
			name: "Claude Code",
			driver: "claudeAgent",
			status: "sign_in",
			version: "2.1.337",
			models: [
				{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
				{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
			],
			message: "Sign in to use it.",
			canInstall: false,
			canSignIn: false,
			builtIn: true,
			checkedAt: "2026-12-07T17:07:30.154Z",
		});
		const cursor = toAgents(config).find((a) => a.id === "cursor");
		expect(cursor?.name).toBe("Grok Build");
		expect(cursor?.canSignIn).toBe(true);
	});

	it("never passes on the runtime's own wording, which names it", () => {
		expect(JSON.stringify(toAgents(config))).not.toMatch(/T3/);
	});
});

describe("an AI app's status", () => {
	it("puts off before missing before signed out", () => {
		expect(agentStatus(provider({ enabled: false })).status).toBe("off");
		expect(agentStatus(provider({ status: "disabled" })).status).toBe("off");
		expect(
			agentStatus(
				provider({ installed: false, auth: { status: "unauthenticated" } }),
			).status,
		).toBe("not_installed");
		expect(
			agentStatus(provider({ auth: { status: "unauthenticated" } })).status,
		).toBe("sign_in");
	});

	it("asks for an update when the installed version won't work", () => {
		for (const status of ["unsupported", "broken"])
			expect(
				agentStatus(provider({ compatibilityAdvisory: { status } })).status,
			).toBe("needs_update");
		expect(
			agentStatus(provider({ compatibilityAdvisory: { status: "graceful" } }))
				.status,
		).toBe("ready");
		expect(
			agentStatus(provider({ updateState: { status: "running" } })).status,
		).toBe("checking");
	});

	it("is limited until every spent usage window resets", () => {
		expect(
			agentStatus(
				provider({
					usageLimits: {
						windows: [
							{ usedPercent: 100, resetsAt: "2026-12-08T10:00:00.000Z" },
							{ usedPercent: 100, resetsAt: "2026-12-07T20:00:00.000Z" },
							{ usedPercent: 40, resetsAt: "2026-12-09T00:00:00.000Z" },
						],
					},
				}),
			),
		).toEqual({ status: "limited", limitedUntil: "2026-12-08T10:00:00.000Z" });
		expect(
			agentStatus(
				provider({
					usageLimits: {
						windows: [
							{ usedPercent: 100 },
							{ usedPercent: 100, resetsAt: "2026-12-07T20:00:00.000Z" },
						],
					},
				}),
			),
		).toEqual({ status: "limited" });
	});

	it("reads a warning as working and an error as an error", () => {
		expect(agentStatus(provider({ status: "warning" })).status).toBe("ready");
		expect(agentStatus(provider({ status: "error" })).status).toBe("error");
	});
});

describe("the runtime's words", () => {
	it("are kept unless they name the runtime", () => {
		expect(scrub("Codex needs a newer Node.", "x")).toBe(
			"Codex needs a newer Node.",
		);
		expect(scrub("Disabled in T3 Code settings.", "Turned off.")).toBe(
			"Turned off.",
		);
		expect(scrub(null, "Turned off.")).toBe("Turned off.");
		// addresses, commands and the runtime's own settings screens mean nothing in Mandate
		expect(
			scrub(
				"Could not fetch ACP Registry index from https://cdn.example.com/registry.json.",
				"x",
			),
		).toBe("x");
		expect(scrub("Run `claude auth login` and try again.", "x")).toBe("x");
		expect(scrub("Check Settings → Providers → Codex.", "x")).toBe("x");
	});
});

describe("the config stream", () => {
	it("replaces everything on a snapshot and one part on an update", () => {
		const snapshot = applyConfigEvent(undefined, {
			version: 1,
			type: "snapshot",
			config: runtimeConfig,
		});
		expect(snapshot?.providers).toHaveLength(5);
		const statuses = applyConfigEvent(snapshot, {
			version: 1,
			type: "providerStatuses",
			payload: { providers: [runtimeConfig.providers[1]] },
		});
		expect(statuses?.providers.map((p) => p.instanceId)).toEqual([
			"claudeAgent",
		]);
		const settings = applyConfigEvent(snapshot, {
			version: 1,
			type: "settingsUpdated",
			payload: {
				settings: { providerInstances: { codex: { driver: "codex" } } },
			},
		});
		expect(settings?.instances).toEqual({ codex: { driver: "codex" } });
	});

	it("ignores what it doesn't show, and updates before the first snapshot", () => {
		expect(
			applyConfigEvent(config, { version: 1, type: "keybindingsUpdated" }),
		).toBeUndefined();
		expect(
			applyConfigEvent(undefined, {
				version: 1,
				type: "providerStatuses",
				payload: { providers: [] },
			}),
		).toBeUndefined();
	});
});

describe("ids from the page", () => {
	it("are short plain strings", () => {
		expect(isSafeId("claudeAgent")).toBe(true);
		expect(isSafeId("acpRegistry_gemini-cli")).toBe(true);
		expect(isSafeId("github.copilot")).toBe(true);
		expect(isSafeId("")).toBe(false);
		expect(isSafeId("../etc")).toBe(false);
		expect(isSafeId("a b")).toBe(false);
		expect(isSafeId("a".repeat(129))).toBe(false);
		expect(isSafeId(7)).toBe(false);
	});

	it("must name a listed AI app", () => {
		expect(shownProvider(config, "codex").driver).toBe("codex");
		expect(() => shownProvider(config, "antigravity")).toThrow();
		expect(() => shownProvider(config, "nope")).toThrow();
	});
});

describe("the catalog", () => {
	const added = configFrom({
		providers: [],
		settings: {
			providerInstances: {
				acpRegistry_gemini: {
					driver: "acpRegistry",
					config: { agentId: "gemini" },
				},
				codex: { driver: "codex", enabled: false },
			},
		},
	});

	it("marks what is already added and drops malformed agents", () => {
		expect(
			toCatalog(
				{
					agents: [
						{ id: "gemini", name: "Gemini CLI", description: "Google's" },
						{ id: "goose", name: "Goose", description: "" },
						{ id: "bad id", name: "Bad" },
					],
				},
				added,
			),
		).toEqual([
			{
				id: "gemini",
				name: "Gemini CLI",
				description: "Google's",
				added: true,
			},
			{ id: "goose", name: "Goose", added: false },
		]);
		expect(toCatalog({}, added)).toEqual([]);
	});

	it("adds an agent once, under the runtime's id pattern", () => {
		expect(
			addMutation(added, { id: "gemini", name: "Gemini" }),
		).toBeUndefined();
		expect(
			addMutation(added, { id: "github.copilot", name: "Copilot" }),
		).toEqual({
			operation: "create",
			instanceId: "acpRegistry_github-copilot",
			instance: {
				driver: "acpRegistry",
				enabled: true,
				displayName: "Copilot",
				config: { agentId: "github.copilot", distribution: "auto" },
			},
		});
		expect(registryInstanceId("x".repeat(128))).toHaveLength(64);
	});

	it("removes added agents only, by either id", () => {
		expect(removeMutation(added, "acpRegistry_gemini")).toEqual({
			operation: "remove",
			instanceId: "acpRegistry_gemini",
		});
		expect(removeMutation(added, "gemini")).toEqual({
			operation: "remove",
			instanceId: "acpRegistry_gemini",
		});
		expect(() => removeMutation(added, "codex")).toThrow();
	});

	it("turns an app on or off and keeps its saved settings", () => {
		const codex = provider({ instanceId: "codex", driver: "codex" });
		expect(enableMutation(added, codex, true)).toEqual({
			operation: "upsert",
			instanceId: "codex",
			instance: { driver: "codex", enabled: true },
		});
		const claude = provider();
		expect(enableMutation(added, claude, false)).toEqual({
			operation: "upsert",
			instanceId: "claudeAgent",
			instance: { driver: "claudeAgent", enabled: false },
		});
	});
});

describe("installs and sign-ins", () => {
	it("reports an install's progress in plain words", () => {
		expect(
			installProgress({
				phase: "downloading",
				downloadedBytes: 50,
				totalBytes: 200,
			}),
		).toEqual({
			step: "downloading",
			message: "Downloading… 25%",
			done: false,
		});
		expect(installProgress({ phase: "succeeded" }).done).toBe(true);
		expect(
			installProgress({ phase: "failed", message: "T3 Code couldn't" }).message,
		).toBe("Couldn't install it. Try again.");
	});

	it("opens only https sign-in pages", () => {
		expect(isOpenable("https://claude.ai/oauth")).toBe(true);
		expect(isOpenable("http://example.com")).toBe(false);
		expect(isOpenable("javascript:alert(1)")).toBe(false);
		expect(isOpenable("file:///etc/passwd")).toBe(false);
		expect(isOpenable("x-apple.systempreferences:")).toBe(false);
		expect(
			authStep({
				phase: "waiting",
				flowId: "f",
				authorizationUrl: "http://127.0.0.1:9/cb",
			}).open,
		).toBeUndefined();
	});

	it("accepts a browser step that asks before opening its page", () => {
		expect(
			authStep({
				phase: "waiting",
				flowId: "f1",
				interaction: {
					type: "browser",
					id: "i1",
					url: "https://auth.example.com/start",
					requiresConsent: true,
				},
			}),
		).toEqual({
			step: "browser",
			message: "Finish signing in in your browser.",
			open: "https://auth.example.com/start",
			accept: { flowId: "f1", interactionId: "i1" },
			done: false,
		});
	});

	it("passes a device code on as words", () => {
		const step = authStep({
			phase: "waiting",
			flowId: "f",
			interaction: {
				type: "deviceCode",
				id: "i",
				url: "https://github.com/login/device",
				userCode: "ABCD-1234",
			},
		});
		expect(step.message).toContain("ABCD-1234");
		expect(step.open).toBe("https://github.com/login/device");
	});

	it("cancels a step the page can't take, and ends on the outcome", () => {
		expect(
			authStep({
				phase: "waiting",
				flowId: "f",
				interaction: { type: "terminal", id: "i", output: "" },
			}),
		).toMatchObject({ cancel: "f", done: true });
		expect(authStep({ phase: "succeeded" }).done).toBe(true);
		expect(authStep({ phase: "failed", message: "T3 said no" }).message).toBe(
			"Sign-in didn't finish. Try again.",
		);
	});
});
