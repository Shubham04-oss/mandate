import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	Agent,
	Approval,
	Conversation,
	DirectoryNode,
	InboxItem,
	ToolApp,
} from "#/lib/api/index.ts";
import {
	readPref,
	sidebarMainAgent,
	sidebarView,
	writePref,
} from "#/lib/preferences.ts";
import {
	agentChat,
	connectedApps,
	helperAgents,
	mainAgent,
	places,
	sidebarSections,
	teamItems,
	teammateAgent,
	teamNeedsYou,
} from "./sidebar/model.ts";

const ada = { id: "mem_ada", name: "Ada", email: null };
const agent = (over: Partial<Agent>): Agent => ({
	id: "agt_ada",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
	...over,
});
const own = agent({});
const ops = agent({
	id: "agt_ops",
	name: "Ops bot",
	kind: "team",
	owner: { id: "team_platform", name: "Platform" },
});
const ledger = agent({
	id: "agt_ledger",
	name: "Ledger",
	kind: "team",
	owner: { id: "team_finance", name: "Finance" },
});
const paused = agent({
	id: "agt_old",
	name: "Old bot",
	kind: "team",
	owner: { id: "team_old", name: "Old" },
	enabled: false,
});
const agents = [ops, paused, own, ledger];

const chat = (over: Partial<Conversation>): Conversation => ({
	id: "cnv_1",
	title: "Acme invoice",
	state: "idle",
	channel: "web",
	continued_from: null,
	pinned: false,
	archived: false,
	created_at: "2026-12-01T09:00:00Z",
	updated_at: "2026-12-01T09:00:00Z",
	...over,
});
const ask = (conversation: string, can_decide: boolean) =>
	({ id: "apr_1", conversation, can_decide }) as Approval;
const need = (team: { id: string; name: string } | null) =>
	({ id: `approval:${Math.random()}`, team }) as InboxItem;
const teams = [
	{ id: "team_platform", name: "Platform" },
	{ id: "team_finance", name: "Finance" },
];
const empty = { teams, chats: [], pending: [], needs: [] };

describe("the sidebar's places", () => {
	it("keeps Home, Needs you, Chats and Activity, with the inbox's count on Needs you alone", () => {
		expect(places(6).map((p) => [p.label, p.to, p.count])).toEqual([
			["Home", "/", undefined],
			["Needs you", "/needs-you", 6],
			["Chats", "/agent/chats", undefined],
			["Activity", "/activity", undefined],
		]);
		expect(places(0).some((p) => p.count)).toBe(false);
	});
});

describe("the sidebar's sections", () => {
	it("lists Projects then Pinned chats in Personal, and Teams then Projects in Team", () => {
		expect(sidebarSections("personal", empty).map((s) => s.label)).toEqual([
			"Projects",
			"Pinned chats",
		]);
		expect(sidebarSections("team", empty).map((s) => s.label)).toEqual([
			"Teams",
			"Projects",
		]);
	});

	it("shows Projects as coming soon, with no items, in both views", () => {
		for (const view of ["personal", "team"] as const) {
			const projects = sidebarSections(view, empty).find(
				(s) => s.label === "Projects",
			);
			expect(projects?.comingSoon).toBe(true);
			expect(projects?.items).toEqual([]);
		}
	});

	it("lists only pinned chats, gold where an ask in it is the viewer's to decide", () => {
		const chats = [
			chat({ id: "cnv_pin", title: "Acme invoice", pinned: true }),
			chat({ id: "cnv_other", title: "Hiring plan", pinned: true }),
			chat({ id: "cnv_loose", title: "Not pinned" }),
			chat({ id: "cnv_gone", title: "Archived", pinned: true, archived: true }),
		];
		const pending = [ask("cnv_pin", true), ask("cnv_other", false)];
		const pins = sidebarSections("personal", {
			...empty,
			chats,
			pending,
		})[1];
		expect(pins.items.map((i) => [i.label, i.params, i.needsYou])).toEqual([
			["Acme invoice", { conversationId: "cnv_pin" }, true],
			// someone else decides that ask, so it isn't the viewer's
			["Hiring plan", { conversationId: "cnv_other" }, false],
		]);
		expect(pins.items[0].to).toBe("/agent/$conversationId");
	});

	it("lists only the viewer's teams, by name, with what of each needs them", () => {
		const needs = [
			need({ id: "team_finance", name: "Finance" }),
			need({ id: "team_finance", name: "Finance" }),
			need({ id: "team_elsewhere", name: "Elsewhere" }),
			need(null),
		];
		const items = teamItems(teams, needs);
		expect(items.map((i) => [i.label, i.params, i.needsYou, i.badge])).toEqual([
			["Finance", { teamId: "team_finance" }, true, 2],
			["Platform", { teamId: "team_platform" }, false, 0],
		]);
		expect(items.every((i) => i.to === "/teams/$teamId")).toBe(true);
		expect(teamItems([], needs)).toEqual([]);
	});

	it("lights the Team switch only when a team's thing needs the viewer", () => {
		expect(teamNeedsYou([need(null)])).toBe(false);
		expect(teamNeedsYou([need(null), need(teams[0])])).toBe(true);
		expect(teamNeedsYou([])).toBe(false);
	});
});

describe("the sidebar's agents", () => {
	it("shows the viewer's own agent large until they pick another, and the rest as helpers", () => {
		const main = mainAgent(agents, ada.id, "");
		expect(main?.id).toBe("agt_ada");
		// helpers leave out the main agent, a paused bot, and anything not the viewer's to use
		expect(helperAgents(agents, ada.id, main).map((a) => a.id)).toEqual([
			"agt_ops",
			"agt_ledger",
		]);
	});

	it("makes a picked helper the main agent, and the old main a helper", () => {
		const main = mainAgent(agents, ada.id, "agt_ledger");
		expect(main?.id).toBe("agt_ledger");
		expect(helperAgents(agents, ada.id, main).map((a) => a.id)).toEqual([
			"agt_ada",
			"agt_ops",
		]);
	});

	it("falls back to the viewer's own when the pick is no longer theirs to use", () => {
		expect(mainAgent(agents, ada.id, "agt_old")?.id).toBe("agt_ada");
		expect(mainAgent(agents, ada.id, "agt_unknown")?.id).toBe("agt_ada");
		expect(mainAgent([], ada.id, "")).toBeNull();
		expect(helperAgents([], ada.id, null)).toEqual([]);
	});
});

describe("the sidebar's choices", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("remembers the view and the main agent per viewer", () => {
		const store = new Map<string, string>();
		vi.stubGlobal("window", {
			localStorage: {
				getItem: (k: string) => store.get(k) ?? null,
				setItem: (k: string, v: string) => store.set(k, v),
			},
		});
		expect(readPref(sidebarView(ada.id))).toBe("personal");
		writePref(sidebarView(ada.id), "team");
		// switching a helper is a write of its id; the main agent follows it
		writePref(sidebarMainAgent(ada.id), "agt_ops");
		expect(readPref(sidebarView(ada.id))).toBe("team");
		expect(
			mainAgent(agents, ada.id, readPref(sidebarMainAgent(ada.id)))?.id,
		).toBe("agt_ops");
		expect(readPref(sidebarView("mem_rohan"))).toBe("personal");
	});
});

describe("the sidebar's apps", () => {
	it("shows only enabled apps the viewer has connected", () => {
		const app = (slug: string, state: ToolApp["state"]): ToolApp => ({
			slug,
			name: slug,
			logo: null,
			description: null,
			actions: 1,
			connectable: true,
			state,
		});
		expect(
			connectedApps([
				app("slack", { mode: "member", connected: true }),
				app("gmail", { mode: "member", connected: false }),
				app("notion", null),
			]).map((a) => a.slug),
		).toEqual(["slack"]);
	});
});

describe("the sidebar's teammates", () => {
	it("finds a teammate's own agent among directory matches, not someone else's or a bot", () => {
		const node = (over: Partial<DirectoryNode>): DirectoryNode => ({
			kind: "agent",
			id: "agt_x",
			name: "Tally",
			agent_kind: "personal",
			owner: { kind: "member", id: "mem_kabir", name: "Kabir" },
			...over,
		});
		const nodes = [
			node({
				id: "agt_other",
				owner: { kind: "member", id: "mem_k2", name: "Kabir" },
			}),
			node({
				id: "agt_bot",
				agent_kind: "team",
				owner: { kind: "team", id: "team_x", name: "Kabir's team" },
			}),
			node({ id: "agt_tally" }),
		];
		expect(teammateAgent(nodes, "mem_kabir")?.id).toBe("agt_tally");
		expect(teammateAgent(nodes, "mem_priya")).toBeNull();
	});
});

describe("an agent's icon", () => {
	const atlas = { id: "agt_atlas" };
	const chats = [
		chat({ id: "old", agent: { id: "agt_atlas", name: "Atlas" } }),
		chat({
			id: "new",
			agent: { id: "agt_atlas", name: "Atlas" },
			updated_at: "2026-12-02T09:00:00Z",
		}),
		chat({
			id: "archived",
			agent: { id: "agt_atlas", name: "Atlas" },
			archived: true,
			updated_at: "2026-12-03T09:00:00Z",
		}),
		chat({ id: "bot", agent: { id: "agt_ops", name: "Ops" } }),
	];

	it("opens the agent's newest open chat", () => {
		expect(agentChat(atlas, chats)).toEqual({
			to: "/agent/$conversationId",
			params: { conversationId: "new" },
		});
	});

	it("starts a chat with the agent when it has none: agents have no page", () => {
		expect(agentChat({ id: "agt_scribe" }, chats)).toEqual({
			to: "/agent",
			search: { with: "agt_scribe" },
		});
	});
});
