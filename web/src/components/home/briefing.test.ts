import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Activity, Agent, Conversation } from "#/lib/api/index.ts";
import {
	awaySummary,
	greeting,
	inScope,
	orgWaiting,
	stepWords,
	todayCounts,
	unwatchedRunning,
	workingCandidates,
} from "./briefing.ts";

const ME = "mem_ada";
const atlas: Agent = {
	id: "agt_ada",
	name: "Atlas",
	kind: "personal",
	owner: { id: ME, name: "Ada Brennan", email: null },
	enabled: true,
};
const priyas: Agent = {
	id: "agt_priya",
	name: "Atlas",
	kind: "personal",
	owner: { id: "mem_priya", name: "Priya Shah", email: null },
	enabled: true,
};
const ada = { id: ME, name: "Ada Brennan", email: null };
const priya = { id: "mem_priya", name: "Priya Shah", email: null };

const noon = new Date(2026, 11, 1, 12, 0);
const at = (hh: number, mm: number) =>
	new Date(2026, 11, 1, hh, mm).toISOString();

let n = 0;
const row = (more: Partial<Activity>): Activity => ({
	id: `act_${++n}`,
	at: at(11, 0),
	agent: atlas,
	member: ada,
	tool: "web.read_page",
	decision: "run",
	...more,
});

describe("a scope's activity", () => {
	it("is what agents did for you under Me, and everything the core shows under Whole org", () => {
		const items = [row({}), row({ member: priya, agent: priyas })];
		expect(inScope(items, "me", ME)).toEqual([items[0]]);
		expect(inScope(items, "org", ME)).toEqual(items);
	});
});

describe("today's counts", () => {
	it("counts today's actions, asks and refusals, and nothing from before today", () => {
		const items = [
			row({}),
			row({ decision: "ask", outcome: "pending" }),
			row({ decision: "refuse", reason: "Policy refused it" }),
			row({ tool: "guard.output", decision: "refuse" }),
			row({ at: new Date(2026, 10, 30, 23, 59).toISOString() }),
		];
		expect(todayCounts(items, noon)).toEqual({
			actions: 1,
			asks: 1,
			refused: 2,
		});
	});
});

describe("the greeting", () => {
	it("uses the first name and the time of day", () => {
		expect(greeting("Ada Brennan", new Date(2026, 11, 1, 8))).toBe(
			"Good morning, Ada",
		);
		expect(greeting("Ada Brennan", new Date(2026, 11, 1, 14))).toBe(
			"Good afternoon, Ada",
		);
		expect(greeting("Ada", new Date(2026, 11, 1, 20))).toBe(
			"Good evening, Ada",
		);
	});

	it("leaves the name out when there is none", () => {
		expect(greeting("  ", new Date(2026, 11, 1, 8))).toBe("Good morning");
	});
});

describe("While you were away", () => {
	it("tells each agent's day in one sentence, with what you approved", () => {
		const items = [
			row({ approved_by: ada, tool: "composio.gmail.send_email" }),
			row({}),
			row({}),
			row({}),
			row({ decision: "refuse", reason: "Policy refused it" }),
		];
		expect(awaySummary(items, { since: null, me: ME, now: noon })).toBe(
			"Atlas sent 1 email you approved, read 3 pages, and was refused once.",
		);
	});

	it("names whose agent it is when it isn't yours", () => {
		const items = [row({ agent: priyas, member: priya })];
		expect(awaySummary(items, { since: null, me: ME, now: noon })).toBe(
			"Atlas (Priya Shah's agent) read 1 page.",
		);
	});

	it("counts only what happened since the last visit", () => {
		const items = [row({ at: at(11, 30) }), row({ at: at(9, 0) })];
		expect(awaySummary(items, { since: at(10, 0), me: ME, now: noon })).toBe(
			"Atlas read 1 page.",
		);
		expect(awaySummary(items, { since: at(11, 45), me: ME, now: noon })).toBe(
			null,
		);
	});

	it("starts from the beginning of today on a first visit", () => {
		const items = [row({ at: new Date(2026, 10, 30, 22, 0).toISOString() })];
		expect(awaySummary(items, { since: null, me: ME, now: noon })).toBe(null);
	});

	it("never names an agent by its id", () => {
		const unnamed = { ...atlas, name: atlas.id };
		const gone: Agent = {
			id: "agt_gone",
			name: "agt_gone",
			kind: null,
			owner: null,
			enabled: false,
		};
		const text = awaySummary(
			[row({ agent: unnamed }), row({ agent: gone, member: priya })],
			{ since: null, me: ME, now: noon },
		);
		expect(text).not.toContain("agt_");
		expect(text).toBe("Personal agent read 1 page. An agent read 1 page.");
	});

	it("folds an ask into the run it allowed, and tells waits, denials and withheld replies", () => {
		const items = [
			row({ approval_id: "apv_1", approved_by: ada, at: at(11, 5) }),
			row({
				decision: "ask",
				approval_id: "apv_1",
				outcome: "approved",
				at: at(11, 4),
			}),
			row({ decision: "ask", outcome: "pending", tool: "web.submit_form" }),
			row({ decision: "ask", outcome: "denied", tool: "web.submit_form" }),
			row({ tool: "guard.output", decision: "refuse" }),
		];
		expect(awaySummary(items, { since: null, me: ME, now: noon })).toBe(
			"Atlas read 1 page you approved, is waiting for 1 approval, was denied once, and had 1 reply withheld.",
		);
	});
});

describe("While you were away, on the stand-in's sample day", () => {
	// The stand-in dates its sample from the clock when it loads, so the clock is set first.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(noon);
		const items = new Map<string, string>();
		vi.stubGlobal("window", {
			sessionStorage: {
				getItem: (k: string) => items.get(k) ?? null,
				setItem: (k: string, v: string) => items.set(k, v),
				removeItem: (k: string) => items.delete(k),
			},
		});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	const sampleDay = async () => {
		const { standIn } = await import("#/lib/api/standin.ts");
		await standIn("POST", "/v1/auth/password", {
			email: "ada@northstar.io",
			password: "anything",
		});
		const res = await standIn("GET", "/v1/activity");
		return ((await res.json()) as { items: Activity[] }).items;
	};

	it("tells Ada what her own agent did today", async () => {
		const mine = inScope(await sampleDay(), "me", ME);
		expect(awaySummary(mine, { since: null, me: ME, now: noon })).toBe(
			"Atlas read 3 pages (1 you approved) and replied in Slack twice.",
		);
		expect(todayCounts(mine, noon)).toEqual({
			actions: 5,
			asks: 1,
			refused: 0,
		});
	});

	it("tells an admin the whole org's day, most active agents first", async () => {
		const all = await sampleDay();
		expect(awaySummary(all, { since: null, me: ME, now: noon })).toBe(
			"Atlas read 3 pages (1 you approved) and replied in Slack twice. " +
				"Ops bot read 1 page and is waiting for 1 approval. " +
				"Support bot replied in Slack once and was denied once. " +
				"1 other agent did 1 more thing.",
		);
		expect(todayCounts(all, noon)).toEqual({
			actions: 7,
			asks: 3,
			refused: 1,
		});
		expect(orgWaiting(all)).toBe(1);
	});
});

const chat = (id: string, more: Partial<Conversation>): Conversation => ({
	id,
	title: id,
	state: "idle",
	channel: "web",
	continued_from: null,
	pinned: false,
	archived: false,
	created_at: at(9, 0),
	updated_at: at(9, 0),
	...more,
});

describe("Working now's chats", () => {
	it("watches the running ones first, then any touched in the last few minutes, three at most", () => {
		const now = noon.getTime();
		const list = [
			chat("pinned-idle", { pinned: true }),
			chat("just-now", { updated_at: at(11, 58) }),
			chat("working", { state: "working", updated_at: at(11, 0) }),
			chat("waiting", { state: "waiting", updated_at: at(10, 0) }),
			chat("archived", {
				state: "working",
				archived: true,
				updated_at: at(11, 59),
			}),
			chat("failed", { state: "failed", updated_at: at(11, 59) }),
			chat("also-recent", { updated_at: at(11, 57) }),
		];
		expect(workingCandidates(list, now).map((c) => c.id)).toEqual([
			"working",
			"waiting",
			"just-now",
		]);
	});

	it("still lists running chats past the ones it listens to, newest first, never an archived one", () => {
		const list = [
			chat("w1", { state: "working", updated_at: at(11, 50) }),
			chat("w2", { state: "working", updated_at: at(11, 51) }),
			chat("w3", { state: "waiting", updated_at: at(11, 52) }),
			chat("w4", { state: "working", updated_at: at(11, 40) }),
			chat("w5", { state: "working", updated_at: at(11, 45) }),
			chat("idle", { updated_at: at(11, 59) }),
			chat("archived", { state: "working", archived: true }),
		];
		const watched = workingCandidates(list, noon.getTime());
		expect(watched.map((c) => c.id)).toEqual(["w3", "w2", "w1"]);
		expect(unwatchedRunning(list, watched).map((c) => c.id)).toEqual([
			"w5",
			"w4",
		]);
	});
});

describe("a running chat's line", () => {
	it("says the step under way, or that it waits for your OK", () => {
		expect(
			stepWords("working", [{ tool: "web.read_page", status: "running" }]),
		).toBe("Reading a web page");
		expect(stepWords("working", [])).toBe("Thinking");
		expect(
			stepWords("waiting", [{ tool: "web.submit_form", status: "requested" }]),
		).toBe("Waiting for your OK");
	});
});
