import { describe, expect, it } from "vitest";
import type {
	Agent,
	Approval,
	MemberRequest,
	PendingItem,
} from "#/lib/api/index.ts";
import {
	inView,
	type NeedsYouItem,
	needsYouItems,
	readNeedsYouSearch,
	rowLine,
	tabCounts,
} from "./needs-you.ts";

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

const agent: Agent = {
	id: "agt_support",
	name: "Support bot",
	kind: "team",
	owner: { id: "team_support", name: "Support" },
	enabled: true,
};
const priya = { id: "priya", name: "Priya", email: "priya@example.com" };

const approval = (id: string, more: Partial<Approval> = {}): Approval => ({
	id,
	agent,
	tool: "web.submit_form",
	args: { url: "https://help.acme.com/tickets/4821" },
	effect: "write",
	requested_by: priya,
	requested_at: at(-5),
	expires_at: at(55),
	state: "pending",
	decided_by: null,
	decided_at: null,
	can_decide: true,
	conversation: null,
	...more,
});

const item = (
	id: string,
	kind: PendingItem["kind"],
	more: Partial<PendingItem> = {},
): PendingItem => ({
	id,
	kind,
	state: "waiting",
	created_at: at(-5),
	expires_at: at(30),
	...more,
});

const request = (
	id: string,
	more: Partial<MemberRequest> = {},
): MemberRequest => ({
	id,
	state: "waiting",
	from: { id: "priya", name: "Priya" },
	to: { id: "ada", name: "Ada" },
	agent: { id: "agt_priya", name: "Priya's agent" },
	question: `Question ${id}?`,
	created_at: at(-10),
	expires_at: at(60 * 20),
	...more,
});

const handoff = item("tsk_1", "tool_task", {
	created_at: at(-2),
	session: "brs_1",
	host: "portal.acme.com",
});
const asked = item("req_sent", "member_request", { created_at: at(-30) });
const sent = request("req_sent", {
	from: { id: "ada", name: "Ada" },
	to: { id: "kenji", name: "Kenji" },
	created_at: at(-30),
});

const keys = (items: NeedsYouItem[]) => items.map((i) => i.key);

describe("one list of what needs you", () => {
	it("merges what you can decide, questions to answer and browsers handed to you, newest first", () => {
		const items = needsYouItems({
			approvals: [approval("apv_1")],
			pending: [handoff],
			inbox: [request("req_in")],
			sent: [],
		});
		expect(keys(items)).toEqual([
			"handoffs:tsk_1",
			"approvals:apv_1",
			"questions:req_in",
		]);
		expect(items.every((i) => i.tab === "you")).toBe(true);
	});

	it("sorts by when each was asked, whichever endpoint it came from", () => {
		const items = needsYouItems({
			approvals: [
				approval("apv_old", { requested_at: at(-90) }),
				approval("apv_new", { requested_at: at(-1) }),
			],
			pending: [handoff],
			inbox: [request("req_in", { created_at: at(-45) })],
			sent: [],
		});
		expect(keys(items)).toEqual([
			"approvals:apv_new",
			"handoffs:tsk_1",
			"questions:req_in",
			"approvals:apv_old",
		]);
	});

	it("puts what waits on your agent or on someone else under For your information", () => {
		const items = needsYouItems({
			// your own ask, waiting on a team's approvers
			approvals: [approval("apv_theirs", { can_decide: false })],
			pending: [asked],
			// handed to your agent, which is drafting
			inbox: [request("req_drafting", { state: "working" })],
			sent: [sent],
		});
		expect(items.map((i) => [i.key, i.tab])).toEqual([
			["approvals:apv_theirs", "fyi"],
			["questions:req_drafting", "fyi"],
			["questions:req_sent", "fyi"],
		]);
	});

	it("lists each item once, even when an endpoint repeats it or two endpoints describe it", () => {
		const items = needsYouItems({
			approvals: [approval("apv_1"), approval("apv_1")],
			pending: [handoff, handoff, asked],
			inbox: [request("req_in"), request("req_in")],
			// the sent box only gives your agent's question its words: still one row
			sent: [sent],
		});
		expect(keys(items).sort()).toEqual([
			"approvals:apv_1",
			"handoffs:tsk_1",
			"questions:req_in",
			"questions:req_sent",
		]);
		const ownAsk = items.find((i) => i.key === "questions:req_sent");
		expect(ownAsk && rowLine(ownAsk).title).toBe("Question req_sent?");
	});

	it("leaves out what's settled and browsers it can't name", () => {
		const items = needsYouItems({
			approvals: [approval("apv_done", { state: "approved" })],
			pending: [item("tsk_lost", "tool_task")],
			inbox: [
				request("req_answered", { state: "answered" }),
				request("req_declined", { state: "declined" }),
			],
			// a closed ask of yours is no longer on the pending list
			sent: [sent],
		});
		expect(items).toEqual([]);
	});

	it("still lists the rest when the questions couldn't be loaded", () => {
		const items = needsYouItems({
			approvals: [approval("apv_1")],
			pending: [handoff, asked],
			inbox: null,
			sent: null,
		});
		expect(keys(items)).toEqual([
			"handoffs:tsk_1",
			"approvals:apv_1",
			"questions:req_sent",
		]);
	});
});

describe("tabs and type chips", () => {
	const items = needsYouItems({
		approvals: [
			approval("apv_1"),
			approval("apv_theirs", { can_decide: false }),
		],
		pending: [handoff, asked],
		inbox: [request("req_in")],
		sent: [sent],
	});

	it("shows a tab's items, narrowed to one type when a chip is on", () => {
		expect(keys(inView(items, "you"))).toEqual([
			"handoffs:tsk_1",
			"approvals:apv_1",
			"questions:req_in",
		]);
		expect(keys(inView(items, "you", "approvals"))).toEqual([
			"approvals:apv_1",
		]);
		expect(keys(inView(items, "you", "questions"))).toEqual([
			"questions:req_in",
		]);
		expect(keys(inView(items, "you", "handoffs"))).toEqual(["handoffs:tsk_1"]);
		expect(keys(inView(items, "fyi", "approvals"))).toEqual([
			"approvals:apv_theirs",
		]);
	});

	it("counts each tab", () => {
		expect(tabCounts(items)).toEqual({ you: 3, fyi: 2 });
	});

	it("counts one waiting approval as Home's needs-your-OK does", () => {
		const approvals = [approval("apv_1")];
		const one = needsYouItems({ approvals, pending: [], inbox: [], sent: [] });
		expect(tabCounts(one).you).toBe(
			approvals.filter((a) => a.can_decide).length,
		);
	});
});

describe("the address", () => {
	it("keeps a known type and the For your information tab", () => {
		expect(readNeedsYouSearch({ type: "approvals" })).toEqual({
			type: "approvals",
		});
		expect(readNeedsYouSearch({ type: "questions", view: "fyi" })).toEqual({
			type: "questions",
			view: "fyi",
		});
	});

	it("drops anything else, so a bad link opens the whole list", () => {
		expect(readNeedsYouSearch({ type: "all", view: "you" })).toEqual({});
		expect(readNeedsYouSearch({ type: ["approvals"], view: 1 })).toEqual({});
	});

	it("keeps an approval to open from its own link, only when it is an id", () => {
		const id = "0b6f6c1e-3f0a-4c55-9d43-6f1f3a9e2b10";
		expect(readNeedsYouSearch({ type: "approvals", open: id })).toEqual({
			type: "approvals",
			open: id,
		});
		for (const open of ["", "a/b", "<x>", "a".repeat(65), 7, ["apv_1"]])
			expect(readNeedsYouSearch({ type: "approvals", open })).toEqual({
				type: "approvals",
			});
	});
});

describe("a row's words", () => {
	it("says what an approval is for, who asked through which agent, and when it ends", () => {
		const ask = approval("apv_1");
		const [row] = needsYouItems({
			approvals: [ask],
			pending: [],
			inbox: [],
			sent: [],
		});
		expect(rowLine(row)).toEqual({
			title: "Submit a form on help.acme.com",
			who: "Priya · Support bot",
			status: "",
			expires_at: ask.expires_at,
		});
	});

	it("says an approval you can't decide waits for an approver", () => {
		const [row] = needsYouItems({
			approvals: [approval("apv_1", { can_decide: false })],
			pending: [],
			inbox: [],
			sent: [],
		});
		expect(rowLine(row).status).toBe("Waiting for an approver");
	});

	it("names a question's asker and their agent, and says when your agent is drafting", () => {
		const items = needsYouItems({
			approvals: [],
			pending: [],
			inbox: [
				request("req_in"),
				request("req_drafting", { state: "working", created_at: at(-20) }),
			],
			sent: [],
		});
		expect(
			items.map(rowLine).map(({ title, who, status }) => [title, who, status]),
		).toEqual([
			["Question req_in?", "Priya · Priya's agent", ""],
			[
				"Question req_drafting?",
				"Priya · Priya's agent",
				"Your agent is drafting",
			],
		]);
	});

	it("says whom your agent asked, and that a browser was handed to you on which site", () => {
		const items = needsYouItems({
			approvals: [],
			pending: [handoff, asked],
			inbox: [],
			sent: [sent],
		});
		expect(
			items.map(rowLine).map(({ title, who, status }) => [title, who, status]),
		).toEqual([
			["Your agent handed you the browser", "Your agent · portal.acme.com", ""],
			["Question req_sent?", "Your agent asked Kenji", "Waiting for an answer"],
		]);
	});
});
