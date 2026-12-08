import { describe, expect, it } from "vitest";
import type {
	Agent,
	Dm,
	InboxItem,
	Room,
	TeamMember,
} from "#/lib/api/index.ts";
import {
	agentChips,
	botState,
	currentTeam,
	dmRows,
	jumpLabel,
	roomSubtitle,
	shownChips,
	spaces,
	teamBots,
	teamRooms,
	teamScene,
} from "./team-model.ts";

const ada = { id: "mem_ada", name: "Ada", email: null };
const teams = [
	{ id: "team_platform", name: "Platform" },
	{ id: "team_finance", name: "Finance" },
];
const agent = (over: Partial<Agent>): Agent => ({
	id: "agt_ada",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
	...over,
});
const need = (over: Partial<InboxItem>): InboxItem => ({
	id: "approval:1",
	type: "approval",
	tab: "needs_you",
	created_at: "2026-12-03T09:00:00Z",
	expires_at: null,
	agent: null,
	owner: null,
	team: null,
	summary: "",
	tool: null,
	grant: null,
	link: null,
	resolution: null,
	...over,
});
const room = (id: string, team: string | null, name = id): Room => ({
	id,
	name,
	team: team ? { id: team, name: team } : null,
	unread: 0,
	last_message_at: null,
	created_at: "2026-12-01T09:00:00Z",
});
const member = (id: string, name: string): TeamMember => ({
	id,
	name,
	email: null,
	role: "member",
	approver: false,
});

describe("the Team view's spaces", () => {
	it("lists Personal, then the teams by name, gold where one needs the viewer", () => {
		expect(
			spaces(teams, [
				need({ team: { id: "team_platform", name: "Platform" } }),
			]),
		).toEqual([
			{ id: "personal", name: "Personal", needsYou: false },
			{ id: "team_finance", name: "Finance", needsYou: false },
			{ id: "team_platform", name: "Platform", needsYou: true },
		]);
	});

	it("shows the picked team while the viewer is in it, else the first by name", () => {
		expect(currentTeam(teams, "team_platform")?.id).toBe("team_platform");
		expect(currentTeam(teams, "team_gone")?.id).toBe("team_finance");
		expect(currentTeam(teams, "")?.id).toBe("team_finance");
		expect(currentTeam([], "team_platform")).toBeNull();
	});

	it("paints each team with the same cover every time", () => {
		expect(teamScene("team_platform")).toBe(teamScene("team_platform"));
	});
});

describe("the Team view's agents and bots", () => {
	const own = agent({});
	const ops = agent({
		id: "agt_ops",
		name: "Ops bot",
		kind: "team",
		owner: { id: "team_platform", name: "Platform" },
	});
	const paused = { ...ops, id: "agt_p", enabled: false, paused: true };
	const off = { ...ops, id: "agt_off", enabled: false, paused: false };
	const other = { ...ops, id: "agt_fin", owner: teams[1] };

	it("puts the viewer's own agents first, then their teammates'", () => {
		const forge = {
			id: "agt_rohan",
			name: "Forge",
			character: "rocket" as const,
			owner: { id: "mem_rohan", name: "Rohan" },
		};
		const mine = { ...forge, id: "agt_x", owner: { id: ada.id, name: "Ada" } };
		expect(
			agentChips([ops, own], ada.id, [forge, mine]).map((c) => c.agent.id),
		).toEqual(["agt_ada", "agt_rohan"]);
	});

	it("shows four chips and +N, but never a +1 that hides just one", () => {
		const chips = (n: number) =>
			agentChips(
				Array.from({ length: n }, (_, i) => agent({ id: `agt_${i}` })),
				ada.id,
				[],
			);
		expect(shownChips(chips(5), false)).toHaveLength(5);
		expect(shownChips(chips(6), false)).toHaveLength(4);
		expect(shownChips(chips(6), true)).toHaveLength(6);
	});

	it("lists the team's running and paused bots, not ones turned off or another team's", () => {
		expect(
			teamBots([ops, paused, off, other], "team_platform").map((b) => b.id),
		).toEqual(["agt_ops", "agt_p"]);
	});

	it("says Paused or Idle, never more than the core knows", () => {
		expect(botState(ops)).toBe("Idle");
		expect(botState(paused)).toBe("Paused");
	});
});

describe("the Team view's rooms and DMs", () => {
	it("lists the team's rooms by name", () => {
		const rooms = [
			room("r2", "team_platform", "launch"),
			room("r1", "team_platform", "general"),
			room("r3", "team_finance", "q4"),
			room("r4", null, "all-hands"),
		];
		expect(teamRooms(rooms, "team_platform").map((r) => r.name)).toEqual([
			"general",
			"launch",
		]);
	});

	it("lists each teammate with their DM, if any, gold when they wait on the viewer", () => {
		const dm: Dm = {
			id: "dm_rohan",
			with: { id: "mem_rohan", name: "Rohan" },
			unread: 2,
			last_message_at: null,
		};
		const rows = dmRows(
			[dm],
			[
				member(ada.id, "Ada"),
				member("mem_rohan", "Rohan"),
				member("mem_kenji", "Kenji"),
			],
			ada.id,
			[need({ owner: { id: "mem_kenji", name: "Kenji" } })],
		);
		expect(
			rows.map((r) => [r.person.name, r.dm?.id ?? null, r.unread, r.needsYou]),
		).toEqual([
			["Kenji", null, 0, true],
			["Rohan", "dm_rohan", 2, false],
		]);
	});

	it("lists the DMs alone when the team's people couldn't load", () => {
		const dm: Dm = {
			id: "dm_rohan",
			with: { id: "mem_rohan", name: "Rohan" },
			unread: 0,
			last_message_at: null,
		};
		expect(dmRows([dm], null, ada.id, []).map((r) => r.dm?.id)).toEqual([
			"dm_rohan",
		]);
	});

	it("says who is in a room", () => {
		expect(roomSubtitle(6, 4)).toBe("6 people · their agents · 4 bots");
		expect(roomSubtitle(1, 1)).toBe("1 person · their agents · 1 bot");
	});
});

describe("jumpLabel", () => {
	it("offers rooms only once the core serves them", () => {
		expect(jumpLabel(null)).toBe("Jump to a person or agent");
		expect(jumpLabel([])).toBe("Jump to a room, person or agent");
	});
});
