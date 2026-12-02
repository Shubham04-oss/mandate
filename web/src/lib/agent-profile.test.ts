import { describe, expect, it, vi } from "vitest";
import { filterFeed, foldActivity } from "./activity.ts";
import {
	agentApprovals,
	agentFeed,
	agentStatus,
	asksBot,
	botMandates,
	directoryAgent,
	findAgent,
	lastActive,
	loadWeek,
	managesBot,
	offersRename,
	ownerLine,
	profileError,
	readProfileSearch,
	weekCounts,
} from "./agent-profile.ts";
import {
	type Activity,
	type Agent,
	ApiError,
	type Approval,
	type Conversation,
	type Grant,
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

const now = new Date("2026-12-01T12:00:00Z");
const hoursAgo = (h: number) =>
	new Date(now.getTime() - h * 3_600_000).toISOString();
let n = 0;
const step = (over: Partial<Activity>): Activity => ({
	id: `act_${++n}`,
	at: hoursAgo(1),
	agent: ops,
	member: rohan,
	tool: "web.read_page",
	decision: "run",
	...over,
});

describe("weekCounts", () => {
	// newest first, as the core sends them
	const feed: Activity[] = [
		// an ask, approved, then its run: one row, a run, an ask and an approval
		step({
			at: hoursAgo(1),
			approval_id: "apv_1",
			approved_by: ada,
		}),
		step({
			at: hoursAgo(2),
			decision: "ask",
			approval_id: "apv_1",
			outcome: "approved",
		}),
		// a plain run
		step({ at: hoursAgo(3) }),
		// refused by policy
		step({ at: hoursAgo(4), decision: "refuse", reason: "no_grant" }),
		// asked and denied: an ask and a refusal
		step({
			at: hoursAgo(5),
			decision: "ask",
			approval_id: "apv_2",
			outcome: "denied",
		}),
		// still waiting: an ask only
		step({
			at: hoursAgo(6),
			decision: "ask",
			approval_id: "apv_3",
			outcome: "pending",
		}),
		// another agent's run, in the week
		step({ at: hoursAgo(7), agent: mine, member: ada }),
		// a run 8 days ago: outside the week
		step({ at: hoursAgo(8 * 24) }),
	];

	it("counts one agent's runs, asks, approvals and refusals in the last 7 days", () => {
		expect(weekCounts(agentFeed(feed, ops.id, now))).toEqual({
			runs: 2,
			asks: 3,
			approvals: 1,
			refusals: 2,
		});
		expect(weekCounts(agentFeed(feed, mine.id, now))).toEqual({
			runs: 1,
			asks: 0,
			approvals: 0,
			refusals: 0,
		});
		expect(weekCounts(agentFeed(feed, "agt_none", now))).toEqual({
			runs: 0,
			asks: 0,
			approvals: 0,
			refusals: 0,
		});
	});

	it("matches the Activity feed's rows for that agent", () => {
		const week = feed.slice(0, -1);
		const rows = agentFeed(feed, ops.id, now);
		const shown = filterFeed(foldActivity(week), { agent: ops.id });
		// the same rows Activity shows for the agent, one per ask
		expect(rows.map((e) => e.id)).toEqual(shown.map((e) => e.id));
		// refusals are what Activity's "Denied or refused" filter shows for it
		expect(weekCounts(rows).refusals).toBe(
			filterFeed(foldActivity(week), { agent: ops.id, outcome: "denied" })
				.length,
		);
		// runs are the rows where something ran
		expect(weekCounts(rows).runs).toBe(
			shown.filter((e) => e.main.decision === "run").length,
		);
	});

	it("counts an approved run whose ask isn't loaded, and an approved ask whose run isn't", () => {
		const rows = agentFeed(
			[
				step({ at: hoursAgo(1), approved_by: ada }),
				step({
					at: hoursAgo(2),
					decision: "ask",
					approval_id: "apv_9",
					outcome: "approved",
				}),
			],
			ops.id,
			now,
		);
		expect(weekCounts(rows)).toEqual({
			runs: 1,
			asks: 1,
			approvals: 2,
			refusals: 0,
		});
	});
});

describe("loadWeek", () => {
	const page = (items: Activity[], next: string | null) => ({ items, next });

	it("pages back until it passes a week ago", async () => {
		const pages = vi
			.fn()
			.mockResolvedValueOnce(page([step({ at: hoursAgo(1) })], "c1"))
			.mockResolvedValueOnce(page([step({ at: hoursAgo(9 * 24) })], "c2"));
		const week = await loadWeek(pages, now);
		expect(pages.mock.calls).toEqual([[undefined], ["c1"]]);
		expect(week.items).toHaveLength(2);
		expect(week.complete).toBe(true);
	});

	it("stops at the last page", async () => {
		const pages = vi.fn().mockResolvedValueOnce(page([step({})], null));
		const week = await loadWeek(pages, now);
		expect(pages).toHaveBeenCalledTimes(1);
		expect(week.complete).toBe(true);
	});

	it("stops after five pages, and says the week may go on", async () => {
		const pages = vi.fn().mockResolvedValue(page([step({})], "more"));
		const week = await loadWeek(pages, now);
		expect(pages).toHaveBeenCalledTimes(5);
		expect(week.items).toHaveLength(5);
		expect(week.complete).toBe(false);
	});
});

describe("lastActive", () => {
	it("is the agent's newest step, or null when it has none loaded", () => {
		const items = [
			step({ id: "new_mine", agent: mine }),
			step({ id: "new_ops" }),
			step({ id: "old_ops" }),
		];
		expect(lastActive(items, ops.id)?.id).toBe("new_ops");
		expect(lastActive(items, "agt_none")).toBeNull();
	});
});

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

describe("ownerLine", () => {
	it("says whose an agent is", () => {
		expect(ownerLine(mine, ada.id)).toBe("Your agent");
		expect(ownerLine(mine, rohan.id)).toBe("Ada's agent");
		expect(ownerLine(ops, ada.id)).toBe("Bot of Engineering");
		expect(
			ownerLine({ ...ops, kind: null, owner: null, name: "agt_x" }, ada.id),
		).toBe("No longer in use");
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

describe("readProfileSearch", () => {
	it("keeps only a known tab from the address", () => {
		expect(readProfileSearch({ tab: "runs" })).toEqual({ tab: "runs" });
		expect(readProfileSearch({ tab: "settings" })).toEqual({
			tab: "settings",
		});
		expect(readProfileSearch({ tab: "mandates" })).toEqual({
			tab: "mandates",
		});
		expect(readProfileSearch({ tab: "approvals" })).toEqual({
			tab: "approvals",
		});
		expect(readProfileSearch({ tab: "overview" })).toEqual({});
		expect(readProfileSearch({ tab: "admin" })).toEqual({});
		expect(readProfileSearch({})).toEqual({});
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

describe("managesBot and asksBot", () => {
	const team = (id: string, can_manage: boolean) =>
		({ id, name: id, can_manage }) as Team;

	it("offers a bot's controls only where the core says the viewer manages its team", () => {
		expect(managesBot(ops, [team("team_eng", true)])).toBe(true);
		expect(managesBot(ops, [team("team_eng", false)])).toBe(false);
		expect(managesBot(ops, [team("team_ops", true)])).toBe(false);
		expect(managesBot(ops, null)).toBe(false);
		expect(managesBot(mine, [team("team_eng", true)])).toBe(false);
	});

	it("lets only the bot's team members ask it", () => {
		expect(asksBot(ops, { teams: [{ id: "team_eng", name: "Eng" }] })).toBe(
			true,
		);
		expect(asksBot(ops, { teams: [] })).toBe(false);
		expect(asksBot(mine, { teams: [{ id: "team_eng", name: "Eng" }] })).toBe(
			false,
		);
	});
});

describe("botMandates", () => {
	const grant = (over: Partial<Grant>): Grant =>
		({
			id: "grt",
			principal: { kind: "agent", id: "agt_ops" },
			tool: "web.read_page",
			standing: true,
			state: "active",
			expires_at: "2099-02-01T00:00:00Z",
			...over,
		}) as Grant;

	it("puts exactly the agent's own /v1/grants on its three lines", () => {
		const grants = [
			grant({ id: "g1" }),
			grant({ id: "g2", tool: "slack.reply", standing: false }),
			grant({ id: "g3", tool: "web.submit_form", state: "expired" }),
			// another bot's, and the team's: not this bot's own
			grant({ id: "g4", principal: { kind: "agent", id: "agt_x" } }),
			grant({ id: "g5", principal: { kind: "team", id: "team_eng" } }),
		];
		const m = botMandates(grants, ops);
		expect(m.alone.flatMap((i) => i.ids)).toEqual(["g1"]);
		expect(m.asks.flatMap((i) => i.ids)).toEqual(["g2"]);
		expect(m.never.flatMap((i) => i.ids)).toEqual(["g3"]);
		expect(m.alone[0].until).toBe("2099-02-01T00:00:00Z");
	});
});

describe("agentApprovals", () => {
	const ask = (id: string, agent: Agent, minutes: number) =>
		({
			id,
			agent,
			requested_at: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
		}) as Approval;

	it("keeps the agent's asks once each, newest first", () => {
		const list = agentApprovals(
			[
				ask("a1", ops, 1),
				ask("a2", mine, 5),
				ask("a3", ops, 9),
				ask("a1", ops, 1),
			],
			"agt_ops",
		);
		expect(list.map((a) => a.id)).toEqual(["a3", "a1"]);
	});
});
