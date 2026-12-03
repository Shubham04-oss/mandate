import { describe, expect, it, vi } from "vitest";
import {
	agentStatus,
	directoryAgent,
	findAgent,
	loadAgentProfile,
	managesBot,
	offersRename,
	type ProfileSources,
	profileError,
} from "./agent-profile.ts";
import {
	type Agent,
	ApiError,
	type Approval,
	type Conversation,
	type Person,
	type Team,
} from "./api/index.ts";

const ada: Person = { id: "mem_ada", name: "Ada", email: null };
const rohan: Person = { id: "mem_rohan", name: "Rohan", email: null };
const mine: Agent = {
	id: "agt_ada",
	name: "Juno",
	kind: "personal",
	owner: ada,
	enabled: true,
};
const ops: Agent = {
	id: "agt_ops",
	name: "Ops bot",
	kind: "team",
	owner: { id: "team_eng", name: "Engineering" },
	enabled: true,
};

describe("agentStatus", () => {
	const ask = (agent: Agent): Approval =>
		({ id: "apv", agent, state: "pending" }) as Approval;
	const chat = (state: Conversation["state"]): Conversation =>
		({ id: "cnv", state }) as Conversation;

	it("is disabled first, whatever else is going on", () => {
		expect(
			agentStatus({ ...ops, enabled: false }, [ask(ops)], [chat("working")]),
		).toBe("disabled");
	});

	it("waits for approval while an ask for it is pending", () => {
		expect(agentStatus(ops, [ask(ops)], [])).toBe("waiting");
		expect(agentStatus(ops, [ask(mine)], [])).toBe("idle");
		expect(agentStatus(mine, [], [chat("waiting")])).toBe("waiting");
	});

	it("is running while one of its chats works, otherwise idle", () => {
		expect(agentStatus(mine, [], [chat("working"), chat("idle")])).toBe(
			"running",
		);
		expect(agentStatus(mine, [], [chat("idle"), chat("failed")])).toBe("idle");
	});
});

describe("offersRename", () => {
	it("offers the owner and org owners and admins a rename; the core still decides", () => {
		expect(offersRename(mine, { person: ada, role: "member" })).toBe(true);
		expect(offersRename(mine, { person: rohan, role: "member" })).toBe(false);
		expect(offersRename(ops, { person: ada, role: "member" })).toBe(false);
		expect(offersRename(ops, { person: ada, role: "admin" })).toBe(true);
		expect(offersRename(ops, { person: ada, role: "owner" })).toBe(true);
		expect(
			offersRename(
				{ ...ops, kind: null, owner: null },
				{
					person: ada,
					role: "owner",
				},
			),
		).toBe(false);
	});
});

describe("directoryAgent", () => {
	it("reads an agent the viewer can't use from the directory", () => {
		expect(
			directoryAgent({
				kind: "agent",
				id: "agt_ana",
				name: "Helper",
				agent_kind: "personal",
				owner: { kind: "member", id: "mem_ana", name: "Ana" },
			}),
		).toEqual({
			id: "agt_ana",
			name: "Helper",
			kind: "personal",
			owner: { id: "mem_ana", name: "Ana", email: null },
			enabled: true,
		});
		expect(
			directoryAgent({
				kind: "agent",
				id: "agt_sup",
				name: "agt_sup",
				agent_kind: "team",
				owner: { kind: "team", id: "team_sup", name: "Support" },
			}),
		).toMatchObject({
			name: "An agent",
			kind: "team",
			owner: { id: "team_sup", name: "Support" },
		});
		expect(
			directoryAgent({ kind: "member", id: "mem_ana", name: "Ana" }),
		).toBeNull();
	});
});

describe("profileError", () => {
	it("says why a profile can't be shown", () => {
		expect(profileError(new ApiError("not_found", "x", 404), "agent")).toBe(
			"This agent doesn't exist, or you can't see it.",
		);
		expect(profileError(new ApiError("forbidden", "x", 403), "list")).toBe(
			"You don't have access to the agents here.",
		);
		expect(profileError(new Error("x"), "agent")).toBe(
			"Something went wrong. Try again.",
		);
	});
});

describe("findAgent", () => {
	const helper = {
		kind: "agent" as const,
		id: "agt_ana",
		name: "Helper",
		agent_kind: "personal" as const,
		owner: { kind: "member" as const, id: "mem_ana", name: "Ana" },
	};

	it("takes an agent the viewer may use from the core's list, as it is", async () => {
		const byId = vi.fn();
		const found = await findAgent("agt_ops", {
			agents: async () => ({ items: [mine, ops] }),
			byId,
		});
		expect(found).toBe(ops);
		expect(byId).not.toHaveBeenCalled();
	});

	it("reads anyone else's from the directory, by id", async () => {
		const byId = vi
			.fn()
			.mockResolvedValue({ status: "resolved", pick: helper });
		const found = await findAgent("agt_ana", {
			agents: async () => ({ items: [mine] }),
			byId,
		});
		expect(byId).toHaveBeenCalledWith("agent", "agt_ana");
		expect(found).toMatchObject({ id: "agt_ana", name: "Helper" });
	});

	it("is not found when the directory doesn't know it either", async () => {
		const missing = findAgent("agt_gone", {
			agents: async () => ({ items: [mine] }),
			byId: async () => ({ status: "none" }),
		});
		await expect(missing).rejects.toMatchObject({ status: 404 });
	});
});

describe("a paused bot", () => {
	it("shows as paused, and one turned off any other way as disabled", () => {
		expect(agentStatus({ ...ops, enabled: false, paused: true }, [], [])).toBe(
			"paused",
		);
		expect(agentStatus({ ...ops, enabled: false }, [], [])).toBe("disabled");
	});
});

describe("managesBot", () => {
	const team = (id: string, can_manage: boolean) =>
		({ id, name: id, can_manage }) as Team;

	it("offers a bot's controls only where the core says the viewer manages its team", () => {
		expect(managesBot(ops, [team("team_eng", true)])).toBe(true);
		expect(managesBot(ops, [team("team_eng", false)])).toBe(false);
		expect(managesBot(ops, [team("team_ops", true)])).toBe(false);
		expect(managesBot(ops, null)).toBe(false);
		expect(managesBot(mine, [team("team_eng", true)])).toBe(false);
	});
});

describe("loadAgentProfile", () => {
	const sources = (over: Partial<ProfileSources> = {}): ProfileSources => ({
		agents: async () => ({ items: [mine, ops] }),
		directory: { byId: async () => ({ status: "none" }) as never },
		org: { teams: async () => ({ items: [] }) },
		...over,
	});

	it("loads a bot with the org's teams, for whether the viewer manages it", async () => {
		const p = await loadAgentProfile("agt_ops", sources());
		expect(p).toEqual({ agent: ops, teams: [] });
	});

	it("asks a personal agent for no teams", async () => {
		const teams = vi.fn();
		const p = await loadAgentProfile("agt_ada", sources({ org: { teams } }));
		expect(teams).not.toHaveBeenCalled();
		expect(p.teams).toBeNull();
	});

	it("still shows a bot when its teams don't load", async () => {
		const p = await loadAgentProfile(
			"agt_ops",
			sources({
				org: {
					teams: async () =>
						Promise.reject(new ApiError("forbidden", "No.", 403)),
				},
			}),
		);
		expect(p).toEqual({ agent: ops, teams: null });
	});

	it("fails when the agent can't be found", async () => {
		await expect(loadAgentProfile("agt_gone", sources())).rejects.toMatchObject(
			{ status: 404 },
		);
	});
});
