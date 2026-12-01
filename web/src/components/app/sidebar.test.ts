import { describe, expect, it } from "vitest";
import type { Agent, Me } from "#/lib/api/index.ts";
import { agentPlaces, places, teamPlaces } from "./app-shell.tsx";

const ada = { id: "mem_ada", name: "Ada", email: null };
const viewer = (role: Me["role"]): Pick<Me, "teams" | "role"> => ({
	role,
	teams: [
		{ id: "team_platform", name: "Platform" },
		{ id: "team_finance", name: "Finance" },
	],
});
const agent = (over: Partial<Agent>): Agent => ({
	id: "agt_ada",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
	...over,
});
const where = (p: { label: string; to: string; params?: object }) => [
	p.label,
	p.to,
	p.params,
];

describe("the left sidebar", () => {
	it("lists Home, Needs you, Chats and Activity, in that order", () => {
		expect(places(0, 0, 0).map(where)).toEqual([
			["Home", "/", undefined],
			["Needs you", "/needs-you", undefined],
			["Chats", "/agent/chats", undefined],
			["Activity", "/activity", undefined],
		]);
	});

	it("counts on Needs you alone: approvals, questions and handoffs together", () => {
		const p = places(2, 1, 3);
		expect(p.find((x) => x.label === "Needs you")?.count).toBe(6);
		expect(p.filter((x) => x.count)).toHaveLength(1);
		expect(places(0, 0, 0).some((x) => x.count)).toBe(false);
	});

	it("shows a member only their own teams, by name", () => {
		expect(teamPlaces(viewer("member")).map(where)).toEqual([
			["Finance", "/teams/$teamId", { teamId: "team_finance" }],
			["Platform", "/teams/$teamId", { teamId: "team_platform" }],
		]);
		expect(teamPlaces({ role: "member", teams: [] })).toEqual([]);
	});

	it("gives owners and admins All teams after their own", () => {
		for (const role of ["owner", "admin"] as const) {
			const teams = teamPlaces(viewer(role));
			expect(teams.map((t) => t.label)).toEqual([
				"Finance",
				"Platform",
				"All teams",
			]);
			expect(teams.at(-1)?.to).toBe("/teams");
		}
		expect(teamPlaces({ role: "admin", teams: [] }).map(where)).toEqual([
			["All teams", "/teams", undefined],
		]);
	});

	it("names the viewer's own agent first, then the team bots they may use, each opening its profile", () => {
		const ops = agent({
			id: "agt_ops",
			name: "Ops bot",
			kind: "team",
			owner: { id: "team_platform", name: "Platform" },
		});
		const gone = agent({
			id: "agt_old",
			name: "Old bot",
			kind: "team",
			owner: { id: "team_old", name: "Old" },
			enabled: false,
		});
		const teammates = agent({
			id: "agt_rohan",
			name: "Rohan's",
			owner: { id: "mem_rohan", name: "Rohan", email: null },
		});
		const list = agentPlaces(
			[ops, gone, teammates, agent({ name: "Juno" })],
			ada.id,
		);
		expect(list.map(where)).toEqual([
			["Juno", "/agents/$agentId", { agentId: "agt_ada" }],
			["Ops bot", "/agents/$agentId", { agentId: "agt_ops" }],
			["All agents", "/agents", undefined],
		]);
		// All agents is lit on its own page only, not on a profile under it
		expect(list.at(-1)?.exact).toBe(true);
		// a bot says whose it is where only its icon shows
		expect(list[1].hint).toBe("Ops bot · Platform bot");
	});

	it("keeps a way to the viewer's agent before the agents load, or if they don't", () => {
		expect(agentPlaces([], ada.id).map(where)).toEqual([
			["Your agent", "/agent", undefined],
			["All agents", "/agents", undefined],
		]);
	});
});
