import { describe, expect, it } from "vitest";
import type {
	Activity,
	Agent,
	Approval,
	Conversation,
	InboxItem,
	MemberRequest,
} from "#/lib/api/index.ts";
import {
	agentStanding,
	awayRows,
	chatLine,
	currentItem,
	dateLine,
	greeting,
	handledForMe,
	homeAgents,
	laterItem,
	needCard,
	recentChats,
	summaryLine,
	yourAgents,
} from "./model.ts";

const ada = { id: "mem_ada", name: "Ada Lovelace", email: null };
const kabir = { id: "mem_kabir", name: "Kabir Rao", email: null };
const atlas: Agent = {
	id: "agt_atlas",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
};
const scout: Agent = {
	id: "agt_scout",
	name: "Scout",
	kind: "team",
	owner: { id: "team_ops", name: "Ops" },
	enabled: true,
};
const ledger: Agent = { ...scout, id: "agt_ledger", name: "Ledger" };
const paused: Agent = {
	...scout,
	id: "agt_paused",
	name: "Sleepy",
	enabled: false,
	paused: true,
};
const theirs: Agent = { ...atlas, id: "agt_kabir", owner: kabir };

const act = (over: Partial<Activity>): Activity => ({
	id: "act_1",
	at: "2026-12-03T10:00:00",
	agent: atlas,
	member: ada,
	tool: "web.read_page",
	decision: "run",
	...over,
});

const chat = (over: Partial<Conversation>): Conversation => ({
	id: "cnv_1",
	title: "Acme invoice",
	state: "idle",
	channel: "web",
	continued_from: null,
	agent: { id: atlas.id, name: "Atlas" },
	pinned: false,
	archived: false,
	created_at: "2026-12-01T09:00:00Z",
	updated_at: "2026-12-01T09:00:00Z",
	...over,
});

const item = (over: Partial<InboxItem>): InboxItem => ({
	id: "approval:apv_1",
	type: "approval",
	tab: "needs_you",
	created_at: "2026-12-03T09:00:00Z",
	expires_at: null,
	agent: { id: atlas.id, name: "Atlas" },
	owner: null,
	team: null,
	summary: "Submit a form",
	tool: "web.submit_form",
	grant: null,
	link: null,
	resolution: null,
	...over,
});

describe("the header", () => {
	it("writes the date as the board does", () => {
		expect(dateLine(new Date(2026, 11, 3, 19))).toBe("Thursday, 3 December");
	});

	it("greets by the time of day, with the first name only", () => {
		expect(greeting("Ada Lovelace", new Date(2026, 11, 3, 8))).toBe(
			"Good morning, Ada",
		);
		expect(greeting("Ada", new Date(2026, 11, 3, 12))).toBe(
			"Good afternoon, Ada",
		);
		expect(greeting("Ada", new Date(2026, 11, 3, 16, 59))).toBe(
			"Good afternoon, Ada",
		);
		expect(greeting("Ada", new Date(2026, 11, 3, 17))).toBe(
			"Good evening, Ada",
		);
		expect(greeting("  ", new Date(2026, 11, 3, 20))).toBe("Good evening");
	});

	it("counts today's runs of the viewer's own agents only", () => {
		const now = new Date(2026, 11, 3, 18);
		const items = [
			act({ id: "a" }),
			act({ id: "b", decision: "ask" }),
			act({ id: "c", decision: "refuse" }),
			act({ id: "d", at: "2026-12-02T10:00:00" }),
			// an admin sees another member's rows
			act({ id: "e", member: kabir }),
			act({ id: "f" }),
		];
		expect(handledForMe(items, ada.id, now)).toBe(2);
		expect(handledForMe(null, ada.id, now)).toBeNull();
	});

	it("says what was handled and what needs you, leaving out what didn't load", () => {
		expect(summaryLine(14, 3)).toBe(
			"Your agents handled 14 things today. 3 need you.",
		);
		expect(summaryLine(1, 1)).toBe(
			"Your agents handled 1 thing today. 1 needs you.",
		);
		// nothing handled yet says nothing about it
		expect(summaryLine(0, 0)).toBe("Nothing needs you.");
		expect(summaryLine(0, 3)).toBe("3 need you.");
		expect(summaryLine(null, 2)).toBe("2 need you.");
		expect(summaryLine(5, null)).toBe("Your agents handled 5 things today.");
		expect(summaryLine(null, null)).toBeNull();
	});
});

describe("your agents", () => {
	const all = [scout, theirs, atlas, ledger, paused];

	it("lists the viewer's usable agents, their own first", () => {
		expect(homeAgents(all, ada.id, "").map((a) => a.id)).toEqual([
			atlas.id,
			scout.id,
			ledger.id,
		]);
	});

	it("puts the sidebar's picked main agent first", () => {
		expect(homeAgents(all, ada.id, ledger.id).map((a) => a.id)).toEqual([
			ledger.id,
			atlas.id,
			scout.id,
		]);
	});

	it("reads each agent's state as the sidebar does", () => {
		const data = { viewer: ada.id, pending: [], chats: [] };
		expect(agentStanding(atlas, data)).toEqual({
			state: "idle",
			label: "Idle",
		});
		expect(
			agentStanding(atlas, {
				...data,
				chats: [chat({ state: "working" })],
			}).label,
		).toBe("Working");
		// a bot's state doesn't come from the viewer's chats
		expect(
			agentStanding(scout, { ...data, chats: [chat({ state: "working" })] })
				.label,
		).toBe("Idle");
		expect(agentStanding(paused, data).label).toBe("Paused");
		// held on an approval: drawn idle, but never read as Idle
		expect(
			agentStanding(atlas, { ...data, chats: [chat({ state: "waiting" })] }),
		).toEqual({ state: "idle", label: "Waiting for your approval" });
	});

	it("counts only the viewer's own agents as theirs, not a team bot", () => {
		expect(yourAgents(all, ada.id).map((a) => a.id)).toEqual([atlas.id]);
	});
});

describe("needs you", () => {
	const approval: Approval = {
		id: "apv_1",
		agent: atlas,
		tool: "web.submit_form",
		args: { url: "https://help.acme.com/x" },
		effect: "write",
		requested_by: ada,
		requested_at: "2026-12-03T09:00:00Z",
		expires_at: "2026-12-03T10:00:00Z",
		state: "pending",
		decided_by: null,
		decided_at: null,
		can_decide: true,
		conversation: null,
	};
	const question: MemberRequest = {
		id: "req_1",
		state: "waiting",
		from: { id: kabir.id, name: "Kabir Rao" },
		to: { id: ada.id, name: "Ada" },
		agent: { id: "agt_kabir", name: "Tally" },
		question: "Should the follow-up mention the late fee?",
		created_at: "2026-12-03T09:00:00Z",
		expires_at: "2026-12-04T09:00:00Z",
	};
	const data = { approvals: [approval], requests: [question], agents: [atlas] };

	it("opens an approval on Needs you, never deciding it here", () => {
		const card = needCard(item({}), data);
		expect(card.title).toBe("Submit a form on help.acme.com");
		expect(card.eyebrow).toBe("Atlas needs your approval");
		expect(card.request).toBeNull();
		expect(card.face).toEqual({ agent: atlas });
		expect(card.open).toEqual({
			to: "/",
			search: { side: "needs", type: "approvals", open: "apv_1" },
		});
	});

	it("answers a teammate's question inline, with its words", () => {
		const card = needCard(
			item({
				id: "question:req_1",
				type: "question",
				agent: { id: "agt_kabir", name: "Tally" },
				owner: { id: kabir.id, name: "Kabir Rao" },
				summary: "A question from Kabir",
			}),
			data,
		);
		expect(card.request).toBe(question);
		expect(card.title).toBe(question.question);
		expect(card.eyebrow).toBe("Kabir Rao asks you");
		expect(card.face).toEqual({ person: "Kabir Rao" });
		expect(card.open).toEqual({
			to: "/",
			search: { side: "needs", type: "questions", open: "req_1" },
		});
	});

	it("sends a question it hasn't loaded, and other kinds, to their page", () => {
		const q = needCard(
			item({ id: "question:req_9", type: "question", summary: "Asked" }),
			data,
		);
		expect(q.request).toBeNull();
		expect(q.title).toBe("Asked");
		const failed = needCard(
			item({ id: "run_failed:run_1", type: "run_failed", summary: "Failed" }),
			data,
		);
		expect(failed.open).toEqual({
			to: "/",
			search: { side: "needs", type: "runs" },
		});
	});

	it("shows the picked item while it waits, else the first", () => {
		const items = [item({ id: "a" }), item({ id: "b" }), item({ id: "c" })];
		expect(currentItem(items, null)?.id).toBe("a");
		expect(currentItem(items, "b")?.id).toBe("b");
		expect(currentItem(items, "gone")?.id).toBe("a");
		expect(currentItem([], null)).toBeNull();
	});

	it("moves Skip for now to the next item, round to the first", () => {
		expect(laterItem(["a", "b", "c"], "a")).toBe("b");
		expect(laterItem(["a", "b", "c"], "c")).toBe("a");
		expect(laterItem(["a"], "a")).toBeNull();
	});
});

describe("the feed", () => {
	const now = new Date("2026-12-03T18:00:00");

	it("lists what the viewer's agents did since the last visit, newest first", () => {
		const items = [
			act({ id: "new", at: "2026-12-03T17:00:00" }),
			act({
				id: "mail",
				at: "2026-12-03T16:00:00",
				tool: "composio.gmail.send_email",
			}),
			act({ id: "theirs", at: "2026-12-03T16:30:00", member: kabir }),
			act({ id: "old", at: "2026-12-03T11:00:00" }),
		];
		const rows = awayRows(items, {
			since: "2026-12-03T12:00:00",
			me: ada.id,
			now,
			clock: "24",
		});
		expect(rows.map((r) => r.id)).toEqual(["new", "mail"]);
		expect(rows[0]).toMatchObject({
			who: "Atlas",
			what: "read a page",
			app: "Web",
			when: "17:00",
		});
		expect(rows[1].app).toBe("Gmail");
	});

	it("starts at the beginning of today on a first visit", () => {
		const items = [
			act({ id: "today", at: "2026-12-03T08:00:00" }),
			act({ id: "yesterday", at: "2026-12-02T23:00:00" }),
		];
		expect(
			awayRows(items, { since: null, me: ada.id, now }).map((r) => r.id),
		).toEqual(["today"]);
	});

	it("lists open chats, newest first, with their agent and state", () => {
		const chats = [
			chat({ id: "a", updated_at: "2026-12-01T00:00:00Z" }),
			chat({ id: "b", updated_at: "2026-12-03T00:00:00Z", state: "working" }),
			chat({ id: "c", archived: true, updated_at: "2026-12-04T00:00:00Z" }),
		];
		expect(recentChats(chats).map((c) => c.id)).toEqual(["b", "a"]);
		expect(chatLine(chats[1])).toBe("Atlas · Working");
		expect(chatLine(chats[0])).toBe("Atlas");
	});
});
