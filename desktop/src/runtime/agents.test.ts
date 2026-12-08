import { describe, expect, it } from "vitest";
import { AgentsService, type Rpc, type RuntimeControl } from "./agents.ts";
import type { AgentsEvent, RuntimeState } from "./types.ts";

const provider = (id: string, driver: string, extra: object = {}) => ({
	instanceId: id,
	driver,
	enabled: true,
	installed: true,
	version: "1.0.0",
	status: "ready",
	auth: { status: "authenticated" },
	checkedAt: "2026-12-07T17:00:00.000Z",
	models: [],
	setup: { canAuthenticate: true, canInstall: true },
	...extra,
});

const config = {
	providers: [
		provider("codex", "codex"),
		provider("claudeAgent", "claudeAgent", {
			auth: { status: "unauthenticated" },
		}),
		provider("antigravity", "antigravity"),
	],
	settings: {
		providerInstances: {
			codex: { driver: "codex", displayName: "Work Codex" },
			acpRegistry_gemini: {
				driver: "acpRegistry",
				config: { agentId: "gemini" },
			},
		},
	},
};

function setup(
	answers: Record<string, (payload: never) => unknown> = {},
	yes = true,
) {
	let state: RuntimeState = { state: "off" };
	const listeners = new Set<(s: RuntimeState) => void>();
	let starts = 0;
	const runtime: RuntimeControl = {
		state: () => state,
		start: async () => {
			starts += 1;
			state = { state: "ready" };
			for (const l of listeners) l(state);
			return state;
		},
		running: () =>
			state.state === "ready"
				? { base: "http://127.0.0.1:1", binary: "/t3", generation: 1 }
				: undefined,
		onState: (l) => {
			listeners.add(l);
			return () => listeners.delete(l);
		},
	};
	const requests: [string, unknown][] = [];
	const streams = new Map<string, (value: unknown) => void>();
	const rpc: Rpc = {
		request: async <T>(tag: string, payload: unknown) => {
			requests.push([tag, payload]);
			const answer = answers[tag];
			if (answer) return answer(payload as never) as T;
			return (tag === "server.getConfig" ? config : {}) as T;
		},
		subscribe: (tag, _payload, onValue) => {
			streams.set(tag, onValue as (value: unknown) => void);
			return () => streams.delete(tag);
		},
		close: () => {},
	};
	const opened: string[] = [];
	const events: AgentsEvent[] = [];
	const asked: string[] = [];
	const service = new AgentsService({
		runtime,
		connect: () => rpc,
		openExternal: (url) => opened.push(url),
		emit: (e) => events.push(e),
		confirm: async (q) => {
			asked.push(q.message);
			return yes;
		},
	});
	const sent = (tag: string) =>
		requests.filter(([t]) => t === tag).map(([, payload]) => payload);
	return {
		service,
		requests,
		sent,
		streams,
		opened,
		events,
		asked,
		starts: () => starts,
	};
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("listing AI apps", () => {
	it("starts the runtime on first use and lists only supported apps", async () => {
		const r = setup();
		const agents = await r.service.list();
		expect(r.starts()).toBe(1);
		expect(agents.map((a) => [a.id, a.status])).toEqual([
			["codex", "ready"],
			["claudeAgent", "sign_in"],
		]);
		expect(r.events[0]).toEqual({ type: "runtime", state: { state: "ready" } });
		expect(r.streams.has("subscribeServerConfig")).toBe(true);
	});

	it("checks every app again when asked for fresh results", async () => {
		const r = setup();
		await r.service.list(true);
		expect(r.sent("server.refreshProviders")).toEqual([
			{ fresh: true, omitProviders: true },
		]);
	});

	it("passes the config stream's changes on as agents events", async () => {
		const r = setup();
		await r.service.list();
		r.streams.get("subscribeServerConfig")?.({
			version: 1,
			type: "providerStatuses",
			payload: { providers: [provider("codex", "codex", { enabled: false })] },
		});
		expect(r.events.at(-1)).toMatchObject({
			type: "agents",
			agents: [{ id: "codex", status: "off" }],
		});
	});
});

describe("changing an AI app", () => {
	it("turns it off with a change to that app alone, keeping its saved settings", async () => {
		const r = setup();
		await r.service.setEnabled("codex", false);
		expect(r.sent("server.updateSettings")).toEqual([
			{
				patch: {},
				providerInstanceMutation: {
					operation: "upsert",
					instanceId: "codex",
					instance: {
						driver: "codex",
						displayName: "Work Codex",
						enabled: false,
					},
				},
			},
		]);
	});

	it("refuses an app the page doesn't list", async () => {
		const r = setup();
		await expect(r.service.setEnabled("antigravity", true)).rejects.toThrow(
			"isn't available",
		);
		expect(r.sent("server.updateSettings")).toEqual([]);
	});

	it("follows an install and reports its steps", async () => {
		const r = setup({
			"provider.install.start": () => ({
				phase: "downloading",
				downloadedBytes: 0,
			}),
		});
		await r.service.install("codex");
		r.streams.get("provider.install.subscribe")?.({ phase: "succeeded" });
		const progress = r.events.filter((e) => e.type === "progress");
		expect(progress.map((e) => e.type === "progress" && e.step)).toEqual([
			"downloading",
			"succeeded",
		]);
		expect(r.streams.has("provider.install.subscribe")).toBe(false);
	});

	it("signs out the way the app's kind needs", async () => {
		const r = setup();
		await r.service.signOut("codex");
		expect(r.sent("provider.auth.logout")).toEqual([{ instanceId: "codex" }]);
	});
});

describe("signing in", () => {
	it("agrees to the browser step, then opens its https page once", async () => {
		const state = {
			phase: "waiting",
			flowId: "f1",
			interaction: {
				type: "browser",
				id: "i1",
				url: "https://auth.openai.com/start",
				requiresConsent: true,
			},
		};
		const r = setup({ "provider.auth.start": () => state });
		await r.service.signIn("codex");
		await settle();
		expect(r.sent("provider.auth.start")).toEqual([
			{ instanceId: "codex", callbackMode: "server" },
		]);
		expect(r.sent("provider.auth.respond")).toEqual([
			{
				instanceId: "codex",
				flowId: "f1",
				interactionId: "i1",
				response: { type: "browser", action: "accept" },
			},
		]);
		expect(r.opened).toEqual(["https://auth.openai.com/start"]);
		// the same step again from the stream opens nothing more
		r.streams.get("provider.auth.subscribe")?.(state);
		await settle();
		expect(r.opened).toHaveLength(1);
	});

	it("never opens a page that isn't https", async () => {
		const r = setup({
			"provider.auth.start": () => ({
				phase: "waiting",
				flowId: "f",
				authorizationUrl: "file:///Applications/Calculator.app",
			}),
		});
		await r.service.signIn("codex");
		await settle();
		expect(r.opened).toEqual([]);
	});

	it("cancels a sign-in that needs a terminal", async () => {
		const r = setup({
			"provider.auth.start": () => ({
				phase: "waiting",
				flowId: "f",
				interaction: { type: "terminal", id: "i", output: "" },
			}),
		});
		await r.service.signIn("codex");
		await settle();
		expect(r.sent("provider.auth.cancel")).toEqual([
			{ instanceId: "codex", flowId: "f" },
		]);
	});
});

describe("the catalog", () => {
	it("searches the registry and marks what is added", async () => {
		const r = setup({
			"server.searchAcpRegistry": () => ({
				agents: [
					{ id: "gemini", name: "Gemini CLI", description: "" },
					{ id: "goose", name: "Goose", description: "An agent" },
				],
			}),
		});
		expect(await r.service.search("  g ")).toEqual([
			{ id: "gemini", name: "Gemini CLI", added: true },
			{ id: "goose", name: "Goose", description: "An agent", added: false },
		]);
		expect(r.sent("server.searchAcpRegistry")).toEqual([
			{ query: "g", limit: 100 },
		]);
	});

	it("says plainly when the catalog can't be reached", async () => {
		const r = setup({
			"server.searchAcpRegistry": () => {
				throw new Error(
					"Could not fetch index from https://cdn.example.com/x.json",
				);
			},
		});
		await expect(r.service.search("g")).rejects.toThrow(
			"Couldn't reach the AI app catalog. Try again.",
		);
	});

	it("prepares an agent before adding it under its name", async () => {
		const r = setup({
			"server.searchAcpRegistry": () => ({
				agents: [{ id: "goose", name: "Goose" }],
			}),
		});
		await r.service.search("goose");
		await r.service.add("goose");
		const tags = r.requests.map(([tag]) => tag);
		expect(tags.indexOf("server.prepareAcpRegistryAgent")).toBeLessThan(
			tags.indexOf("server.updateSettings"),
		);
		expect(r.sent("server.updateSettings")).toEqual([
			{
				patch: {},
				providerInstanceMutation: {
					operation: "create",
					instanceId: "acpRegistry_goose",
					instance: {
						driver: "acpRegistry",
						enabled: true,
						displayName: "Goose",
						config: { agentId: "goose", distribution: "auto" },
					},
				},
			},
		]);
	});

	it("asks on the Mac before adding or installing, and does nothing on no", async () => {
		const r = setup(
			{
				"server.searchAcpRegistry": () => ({
					agents: [{ id: "goose", name: "Goose" }],
				}),
			},
			false,
		);
		await r.service.search("goose");
		await expect(r.service.add("goose")).rejects.toThrow("Not added.");
		await expect(r.service.install("codex")).rejects.toThrow("Not installed.");
		expect(r.asked).toEqual([
			"Add Goose to this Mac?",
			"Install Codex on this Mac?",
		]);
		expect(r.sent("server.prepareAcpRegistryAgent")).toEqual([]);
		expect(r.sent("provider.install.start")).toEqual([]);
	});

	it("removes an added agent but never a built-in app", async () => {
		const r = setup();
		await r.service.remove("gemini");
		expect(r.sent("server.updateSettings")).toEqual([
			{
				patch: {},
				providerInstanceMutation: {
					operation: "remove",
					instanceId: "acpRegistry_gemini",
				},
			},
		]);
		await expect(r.service.remove("codex")).rejects.toThrow();
	});
});
