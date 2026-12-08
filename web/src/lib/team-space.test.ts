import { describe, expect, it } from "vitest";
import {
	type Activity,
	type Agent,
	ApiError,
	type ErrorCode,
	type Grant,
	type InboxItem,
} from "#/lib/api/index.ts";
import {
	appLine,
	appsError,
	botAvatarState,
	botChangeError,
	botStatus,
	botsError,
	filterAgents,
	findTeammates,
	firstName,
	initialOf,
	litTab,
	mandatesFor,
	needSearch,
	needWords,
	otherTeams,
	readTeamSearch,
	teamAgents,
	teamFeed,
	teamMeta,
	teammates,
	teamNeeds,
	teamScene,
	teamScenes,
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
const zedsAgent = agent("agt_zed", { kind: "personal", owner: zed });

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
		expect(readTeamSearch({ tab: "agents" })).toEqual({ tab: "agents" });
		expect(readTeamSearch({ tab: "apps" })).toEqual({ tab: "apps" });
		expect(readTeamSearch({ tab: "memory" })).toEqual({ tab: "memory" });
		expect(readTeamSearch({ tab: "conversations" })).toEqual({
			tab: "conversations",
		});
		expect(readTeamSearch({ tab: "activity" })).toEqual({ tab: "activity" });
		expect(readTeamSearch({ tab: "overview" })).toEqual({});
		expect(readTeamSearch({ tab: "knowledge" })).toEqual({});
		expect(readTeamSearch({})).toEqual({});
	});
});

describe("the team page's words and pictures", () => {
	it("lights Team bots while Mandates is open", () => {
		expect(litTab("mandates")).toBe("bots");
		expect(litTab("members")).toBe("members");
	});

	it("says the team's size in people, agents and bots, leaving out what isn't known", () => {
		expect(teamMeta(1, 1, 1)).toBe("1 person · 1 agent · 1 bot");
		expect(teamMeta(6, 8, 4)).toBe("6 people · 8 agents · 4 bots");
		expect(teamMeta(6, 8, null)).toBe("6 people · 8 agents");
		expect(teamMeta(0, null, null)).toBe("0 people");
	});

	it("asks for someone by their first name", () => {
		expect(firstName("  Kabir Shah ")).toBe("Kabir");
		expect(firstName("Ann")).toBe("Ann");
	});

	it("draws a face's letter from the first letter, never half an emoji", () => {
		expect(initialOf("🦊 Ramona")).toBe("R");
		expect(initialOf(" Ada")).toBe("A");
		expect(initialOf("ömer")).toBe("Ö");
		expect(initialOf("")).toBe("?");
		expect(initialOf("🦊")).toBe("?");
	});

	it("paints each team with one scene, the same every time", () => {
		expect(teamScene("team_eng")).toBe(teamScene("team_eng"));
		expect(teamScenes).toContain(teamScene("team_ops"));
		const seen = new Set(
			["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => teamScene(id)),
		);
		expect(seen.size).toBeGreaterThan(1);
	});

	it("draws a bot asleep while it's off", () => {
		expect(botAvatarState({ enabled: true })).toBe("idle");
		expect(botAvatarState({ enabled: false, paused: true })).toBe("sleeping");
		expect(botAvatarState({ enabled: false, paused: false })).toBe("sleeping");
	});
});

describe("teammates and their agents", () => {
	const team = {
		id: "team_eng",
		name: "Engineering",
		source: "manual" as const,
		approvals: "any_member" as const,
		bots_answer_org: false,
		is_admin: false,
		can_manage: false,
		members: [
			{ ...ann, role: "admin" as const, approver: true },
			{ ...bob, name: "Bob Stone", role: "member" as const, approver: false },
		],
	};
	const annsAgent = agent("agt_ann", {
		name: "Atlas",
		kind: "personal",
		owner: ann,
		avatar: "rocket",
	});

	it("shows the viewer's own agent as it is, and anyone else's by owner, idle", () => {
		const [me, other] = teammates(team, ann.id, [opsBot, annsAgent]);
		expect(me.you).toBe(true);
		expect(me.agent).toEqual({
			id: "agt_ann",
			name: "Atlas",
			character: "rocket",
			state: "idle",
		});
		expect(other.you).toBe(false);
		expect(other.agent.id).toBeNull();
		expect(other.agent.name).toBe("Bob's agent");
		expect(other.agent.state).toBe("idle");
		// the default character is chosen by the member, so it doesn't move
		expect(other.agent.character).toBe(
			teammates(team, ann.id, []).at(1)?.agent.character,
		);
	});

	it("never takes a teammate's agent or a bot for the viewer's own", () => {
		const [me] = teammates(team, ann.id, [opsBot, zedsAgent]);
		expect(me.agent.id).toBeNull();
		expect(me.agent.name).toBe("Your agent");
	});

	it("finds a teammate by a word of their name, email or agent", () => {
		const list = teammates(team, ann.id, [annsAgent]);
		const names = (q: string) =>
			findTeammates(list, q).map((t) => t.member.name);
		expect(names("sto")).toEqual(["Bob Stone"]);
		expect(names("ATL")).toEqual(["Ann"]);
		expect(names("example")).toEqual(["Ann", "Bob Stone"]);
		expect(names(" ")).toEqual(["Ann", "Bob Stone"]);
		expect(names("tone")).toEqual([]);
	});

	it("lists teammates' agents by owner, then each of the viewer's own", () => {
		const scout = agent("agt_scout", {
			name: "Scout",
			kind: "personal",
			owner: ann,
			enabled: false,
		});
		const cards = teamAgents(teammates(team, ann.id, [annsAgent]), ann.id, [
			opsBot,
			zedsAgent,
			annsAgent,
			scout,
		]);
		expect(cards.map((c) => [c.name, c.owner, c.state, c.yours])).toEqual([
			["Bob's agent", "Bob Stone", "idle", false],
			["Atlas", "Yours", "idle", true],
			["Scout", "Yours", "sleeping", true],
		]);
	});

	it("shows the viewer's agent by name alone when the core lists none, and none outside the team", () => {
		const mine = teamAgents(teammates(team, ann.id, []), ann.id, []);
		expect(mine.at(-1)).toMatchObject({ name: "Your agent", yours: true });
		const outsider = teamAgents(teammates(team, zed.id, []), zed.id, [
			zedsAgent,
		]);
		expect(outsider.every((c) => !c.yours)).toBe(true);
	});

	it("filters agents by whose they are", () => {
		const list = [
			{ id: "a", yours: false },
			{ id: "b", yours: true },
		];
		expect(filterAgents(list, "all")).toHaveLength(2);
		expect(filterAgents(list, "theirs").map((a) => a.id)).toEqual(["a"]);
		expect(filterAgents(list, "yours").map((a) => a.id)).toEqual(["b"]);
	});
});

describe("the org's apps on a team page", () => {
	const app = (
		state: { mode: "org" | "member"; connected: boolean } | null,
	) => ({
		slug: "github",
		name: "GitHub",
		logo: null,
		description: null,
		actions: 3,
		connectable: true,
		state,
	});

	it("says how each app reaches the team", () => {
		expect(appLine(app({ mode: "org", connected: true }))).toBe(
			"Shared account · Connected",
		);
		expect(appLine(app({ mode: "member", connected: false }))).toBe(
			"Each member connects their own",
		);
		expect(appLine(app(null))).toBe("Off");
	});

	it("explains apps that aren't set up or are refused", () => {
		expect(appsError(new ApiError("unavailable", "Down.", 503))).toBe(
			"Apps aren't set up here yet.",
		);
		expect(appsError(new ApiError("forbidden", "Forbidden.", 403))).toBe(
			"Only admins can see this org's apps.",
		);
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

describe("what in a team waits on the viewer", () => {
	const item = (over: Partial<InboxItem>): InboxItem => ({
		id: "question:req_1",
		type: "question",
		tab: "needs_you",
		created_at: "2026-12-01T10:00:00Z",
		expires_at: null,
		agent: { id: "agt_tally", name: "Tally" },
		owner: { id: "mem_kabir", name: "Kabir" },
		team: { id: "team_eng", name: "Engineering" },
		summary: "Tally wants the Q3 actuals",
		tool: null,
		grant: null,
		link: null,
		resolution: null,
		...over,
	});

	it("keeps only this team's items that wait on the viewer", () => {
		const here = item({});
		const fyi = item({ id: "question:req_2", tab: "fyi" });
		const other = item({
			id: "question:req_3",
			team: { id: "team_ops", name: "Ops" },
		});
		const none = item({ id: "question:req_4", team: null });
		expect(teamNeeds([here, fyi, other, none], "team_eng")).toEqual([here]);
	});

	it("says what it wants, whose agent asks and for whom", () => {
		expect(needWords(item({}))).toEqual({
			title: "Tally wants the Q3 actuals",
			line: "Tally · For Kabir",
		});
		expect(needWords(item({ agent: null, owner: null })).line).toBe("");
	});

	it("opens an approval itself in Needs you, and anything else under its type", () => {
		expect(
			needSearch(item({ id: "approval:apr_1", type: "approval" })),
		).toEqual({ type: "approvals", open: "apr_1" });
		expect(needSearch(item({}))).toEqual({ type: "questions", open: "req_1" });
		expect(needSearch(item({ type: "run_blocked" }))).toEqual({});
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
	it("shows every row the core returns for the team", () => {
		// The core scopes `?team=` (ORY-219): Zed's call in a chat shared into the team still shows
		// after Zed left it, though neither Zed nor Zed's agent is the team's.
		const rows = teamFeed([
			step("a1", opsBot, bob),
			step("a2", zedsAgent, zed, {
				conversation: "6f1c2d3e-0000-4000-8000-000000000001",
			}),
		]);
		expect(rows.map((r) => r.id)).toEqual(["a1", "a2"]);
	});

	it("folds an ask into the run it allowed, as Activity does", () => {
		const rows = teamFeed([
			step("run", opsBot, zed, { approval_id: "apr_1" }),
			step("ask", opsBot, zed, { decision: "ask", approval_id: "apr_1" }),
		]);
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
});

describe("a teammate's agent the directory found", () => {
	it("shows its real name, and falls back to theirs when none was found", () => {
		const team = {
			id: "t",
			name: "T",
			source: "manual",
			approvals: "any_member",
			is_admin: false,
			can_manage: false,
			members: [
				{
					id: "me",
					name: "Ada Brennan",
					email: null,
					role: "member",
					approver: false,
				},
				{
					id: "kabir",
					name: "Kabir Rao",
					email: null,
					role: "member",
					approver: false,
				},
				{
					id: "ash",
					name: "Ash Kapoor",
					email: null,
					role: "member",
					approver: false,
				},
			],
		} as const;
		const list = teammates(team as never, "me", [], {
			kabir: { id: "agt_tally", name: "Tally" },
		});
		expect(list.map((t) => [t.member.id, t.agent.name, t.agent.id])).toEqual([
			["me", "Your agent", null],
			["kabir", "Tally", "agt_tally"],
			["ash", "Ash's agent", null],
		]);
	});
});

describe("the Overview's other teams", () => {
	const teams = ["eng", "a", "b", "c", "d"].map((id) => ({ id }));

	it("leaves out the open team and keeps the join tile while there's room", () => {
		expect(otherTeams(teams.slice(0, 3), "eng")).toEqual({
			tiles: [{ id: "a" }, { id: "b" }],
			more: false,
			joinTile: true,
		});
	});

	it("shows at most three, then the join tile becomes a heading button", () => {
		const got = otherTeams(teams, "eng");
		expect(got.tiles.map((t) => t.id)).toEqual(["a", "b", "c"]);
		expect(got.joinTile).toBe(false);
		expect(got.more).toBe(true);
	});
});
