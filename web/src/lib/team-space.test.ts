import { describe, expect, it } from "vitest";
import {
	type Activity,
	type Agent,
	ApiError,
	type ErrorCode,
	type Grant,
} from "#/lib/api/index.ts";
import {
	askableBots,
	botChangeError,
	botStatus,
	botsError,
	mandateCounts,
	mandatesFor,
	readTeamSearch,
	teamFeed,
} from "#/lib/team-space.ts";

const ann = { id: "mem_ann", name: "Ann", email: "ann@example.com" };
const bob = { id: "mem_bob", name: "Bob", email: "bob@example.com" };
const zed = { id: "mem_zed", name: "Zed", email: "zed@example.com" };

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
	id,
	name: id,
	kind: "team",
	owner: { id: "team_eng", name: "Engineering" },
	enabled: true,
	...over,
});
const opsBot = agent("agt_ops");
const salesBot = agent("agt_sales", {
	owner: { id: "team_sales", name: "Sales" },
});
const zedsAgent = agent("agt_zed", { kind: "personal", owner: zed });
const annsAgent = agent("agt_ann", { kind: "personal", owner: ann });

const step = (
	id: string,
	a: Agent,
	member = ann,
	over: Partial<Activity> = {},
): Activity => ({
	id,
	at: "2026-12-01T10:00:00Z",
	agent: a,
	member,
	tool: "web.read_page",
	decision: "run",
	...over,
});

const grant = (id: string, over: Partial<Grant> = {}): Grant => ({
	id,
	principal: { kind: "team", id: "team_eng" },
	tool: "web.read_page",
	standing: false,
	expires_at: "2026-12-20T00:00:00Z",
	state: "active",
	granted_by: ann,
	reason: null,
	...over,
});

describe("readTeamSearch", () => {
	it("keeps a known tab and drops anything else", () => {
		expect(readTeamSearch({ tab: "mandates" })).toEqual({ tab: "mandates" });
		expect(readTeamSearch({ tab: "members" })).toEqual({ tab: "members" });
		expect(readTeamSearch({ tab: "bots" })).toEqual({ tab: "bots" });
		expect(readTeamSearch({ tab: "overview" })).toEqual({});
		expect(readTeamSearch({ tab: "knowledge" })).toEqual({});
		expect(readTeamSearch({})).toEqual({});
	});
});

describe("a team bot's status", () => {
	it("is active while on, paused when its team paused it, and off otherwise", () => {
		expect(botStatus(opsBot)).toBe("active");
		expect(botStatus(agent("b", { enabled: false, paused: true }))).toBe(
			"paused",
		);
		expect(botStatus(agent("b", { enabled: false, paused: false }))).toBe(
			"off",
		);
	});
});

describe("the bots the team composer offers", () => {
	it("leaves out paused and turned-off bots, keeping the team's order", () => {
		const paused = agent("agt_night", { enabled: false, paused: true });
		const off = agent("agt_old", { enabled: false, paused: false });
		const docs = agent("agt_docs");
		expect(askableBots([paused, opsBot, off, docs])).toEqual([opsBot, docs]);
		expect(askableBots([paused])).toEqual([]);
	});
});

describe("why a team's bots can't be shown or changed", () => {
	const err = (code: ErrorCode, status: number, message = "Core says no.") =>
		new ApiError(code, message, status);

	it("says who may see a team's bots when the core refuses the list", () => {
		expect(botsError(err("forbidden", 403))).toBe(
			"Only this team's members and org admins can see its bots.",
		);
		expect(botsError(err("unavailable", 503, "Down."))).toBe("Down.");
	});

	it("explains each refusal of a change in plain words", () => {
		expect(botChangeError(err("invalid_input", 400))).toBe(
			"Give the bot a name of 1 to 40 characters and a description of at most 280, with no hidden characters.",
		);
		expect(botChangeError(err("forbidden", 403))).toBe(
			"Only this team's admins and org admins can change its bots.",
		);
		expect(botChangeError(err("not_found", 404))).toBe(
			"This bot was removed, or its team no longer exists.",
		);
		// the core's own sentence for a bot turned off outside its team
		expect(
			botChangeError(
				err(
					"conflict",
					409,
					"This bot was turned off outside its team, so it can't be resumed here.",
				),
			),
		).toBe(
			"This bot was turned off outside its team, so it can't be resumed here.",
		);
		expect(botChangeError(err("rate_limited", 429))).toMatch(
			/^Too many changes\. Try again/,
		);
	});
});

describe("teamFeed", () => {
	it("shows only rows from the team's bots and its members", () => {
		const rows = teamFeed(
			[
				step("a1", opsBot, zed),
				step("a2", salesBot, zed),
				step("a3", annsAgent, ann),
				step("a4", zedsAgent, zed),
				step("a5", salesBot, bob),
			],
			[opsBot],
			[{ id: ann.id }, { id: bob.id }],
		);
		expect(rows.map((r) => r.id)).toEqual(["a1", "a3", "a5"]);
	});

	it("folds an ask into the run it allowed, as Activity does", () => {
		const rows = teamFeed(
			[
				step("run", opsBot, zed, { approval_id: "apr_1" }),
				step("ask", opsBot, zed, { decision: "ask", approval_id: "apr_1" }),
			],
			[opsBot],
			[],
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].steps.map((s) => s.id)).toEqual(["run", "ask"]);
	});
});

describe("mandatesFor", () => {
	const grants = [
		grant("standing", { standing: true, tool: "web.submit_form" }),
		grant("later", { expires_at: "2026-12-30T00:00:00Z" }),
		grant("old", {
			tool: "web.submit_form",
			state: "expired",
			expires_at: "2026-11-01T00:00:00Z",
		}),
		grant("older", {
			tool: "composio.gmail.send_email",
			state: "expired",
			expires_at: "2026-10-01T00:00:00Z",
		}),
		grant("bots", { principal: { kind: "agent", id: "agt_ops" } }),
		...["open", "read", "act"].map((t, i) =>
			grant(`s_${t}`, {
				tool: `web.session.${t}`,
				expires_at: `2026-12-1${i}T00:00:00Z`,
			}),
		),
	];

	it("puts live standing grants under runs alone, live ones under asks first, ended ones under never", () => {
		const m = mandatesFor(grants, { kind: "team", id: "team_eng" });
		expect(m.alone.map((i) => i.ids)).toEqual([["standing"]]);
		expect(m.asks.map((i) => i.title)).toEqual([
			"Use a browser",
			"Read a web page",
		]);
		expect(m.never.map((i) => i.title)).toEqual([
			"Submit a form",
			"gmail · Send email",
		]);
	});

	it("shows the browser's grants as one item ending with the soonest", () => {
		const m = mandatesFor(grants, { kind: "team", id: "team_eng" });
		expect(m.asks[0]).toEqual({
			key: "asks|Use a browser",
			title: "Use a browser",
			until: "2026-12-10T00:00:00Z",
			ids: ["s_open", "s_read", "s_act"],
		});
	});

	it("keeps each principal's grants apart", () => {
		const m = mandatesFor(grants, { kind: "agent", id: "agt_ops" });
		expect(m.asks.map((i) => i.ids)).toEqual([["bots"]]);
		expect(m.alone).toEqual([]);
		expect(m.never).toEqual([]);
	});

	it("counts each line across the team and its bots", () => {
		expect(
			mandateCounts(grants, [
				{ kind: "team", id: "team_eng" },
				{ kind: "agent", id: "agt_ops" },
			]),
		).toEqual({ alone: 1, asks: 3, never: 2 });
	});
});
