import { describe, expect, it } from "vitest";
import type {
	Agent,
	Approval,
	InboxCount,
	InboxItem,
	MemberRequest,
} from "#/lib/api/index.ts";
import {
	approvalOf,
	chipOf,
	dayWords,
	digestLine,
	linkedQuestion,
	questionRow,
	readNeedsYouSearch,
	rowLine,
	settledLine,
	sourceOf,
	tabCounts,
	targetOf,
	threadOf,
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

const inbox = (id: string, more: Partial<InboxItem> = {}): InboxItem => ({
	id,
	type: id.split(":")[0] as InboxItem["type"],
	tab: "needs_you",
	created_at: at(-5),
	expires_at: at(55),
	agent: { id: "agt_support", name: "Support bot" },
	owner: null,
	team: { id: "team_support", name: "Support" },
	summary: "Approve web.submit_form",
	tool: null,
	grant: null,
	link: null,
	resolution: null,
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
	question: "Is the Q4 deck final?",
	created_at: at(-10),
	expires_at: at(60 * 20),
	...more,
});

describe("the Needs you address", () => {
	it("keeps a known chip, the second and third tabs and a well-formed approval id", () => {
		expect(
			readNeedsYouSearch({ type: "runs", view: "done", open: "apv_1" }),
		).toEqual({ type: "runs", view: "done", open: "apv_1" });
		expect(readNeedsYouSearch({ type: "grants", view: "fyi" })).toEqual({
			type: "grants",
			view: "fyi",
		});
	});

	it("opens the whole Needs you list for anything else", () => {
		expect(
			readNeedsYouSearch({ type: "nope", view: "you", open: "../x" }),
		).toEqual({});
	});
});

describe("inbox items", () => {
	it("are named by their own id after the type", () => {
		expect(sourceOf(inbox("approval:6f1c-2"))).toBe("6f1c-2");
		expect(sourceOf(inbox("question:req_1"))).toBe("req_1");
	});

	it("fall under the chip of their type, and under none for a type not shown yet", () => {
		expect(chipOf("approval")).toBe("approvals");
		expect(chipOf("question")).toBe("questions");
		expect(chipOf("handoff")).toBe("handoffs");
		expect(chipOf("run_failed")).toBe("runs");
		expect(chipOf("grant_ending")).toBe("grants");
		expect(chipOf("standing_suggestion")).toBeUndefined();
	});

	it("take the badges from the inbox's count, and none when it didn't load", () => {
		const count = {
			needs_you: 4,
			fyi: 2,
			done: 9,
		} as InboxCount;
		expect(tabCounts(count)).toEqual({ you: 4, fyi: 2, done: 9 });
		expect(tabCounts(null)).toEqual({ you: 0, fyi: 0, done: 0 });
	});

	it("find their approval among the waiting ones only for an approval", () => {
		const a = approval("apv_1");
		expect(approvalOf(inbox("approval:apv_1"), [a])).toBe(a);
		expect(approvalOf(inbox("approval:apv_2"), [a])).toBeNull();
		expect(approvalOf(inbox("question:apv_1"), [a])).toBeNull();
	});
});

describe("an item's link", () => {
	it("goes to the app's own pages", () => {
		expect(targetOf("/agent/cnv_1")).toEqual({
			to: "conversation",
			id: "cnv_1",
		});
		expect(targetOf("/requests/req_1")).toEqual({ to: "request", id: "req_1" });
		expect(targetOf("/browser/brs_1")).toEqual({ to: "browser", id: "brs_1" });
		expect(targetOf("/activity")).toEqual({ to: "activity" });
		expect(targetOf("/?settings=tools")).toEqual({ to: "tools" });
		expect(targetOf("/teams/team_growth")).toEqual({
			to: "team",
			id: "team_growth",
		});
	});

	it("names the agent thread a held reply belongs to, which has no page", () => {
		expect(threadOf("/agent-threads/ath_1")).toBe("ath_1");
		expect(targetOf("/agent-threads/ath_1")).toBeNull();
		expect(threadOf("/agent-threads/a%2F..")).toBeNull();
		expect(threadOf("/agent/cnv_1")).toBeNull();
		expect(threadOf(null)).toBeNull();
	});

	it("goes nowhere when it is unknown, malformed, or an approval's own (this page)", () => {
		expect(targetOf(null)).toBeNull();
		expect(targetOf("/approvals/apv_1")).toBeNull();
		expect(targetOf("https://evil.example/agent/x")).toBeNull();
		expect(targetOf("/agent/a%2F..")).toBeNull();
		expect(targetOf("/agent/x/y")).toBeNull();
	});
});

describe("a row's words", () => {
	it("say an approval in full when its approval is at hand, and by its tool otherwise", () => {
		const item = inbox("approval:apv_1", { tool: "web.submit_form" });
		expect(rowLine(item, approval("apv_1"))).toEqual({
			title: "Submit a form on help.acme.com",
			who: "Priya · Support bot",
			status: "",
			expires_at: item.expires_at,
		});
		const bare = rowLine(item);
		expect(bare.title).toBe("Submit a form");
		expect(bare.who).toBe("Support bot · Support");
	});

	it("say an approval for your information waits on an approver", () => {
		expect(
			rowLine(inbox("approval:apv_1", { tab: "fyi", tool: "web.submit_form" }))
				.status,
		).toBe("Waiting for an approver");
	});

	it("give questions, handoffs and failed runs the inbox's own summary, never message text", () => {
		const q = inbox("question:req_1", {
			summary: "A teammate asked you a question",
			team: null,
		});
		expect(rowLine(q)).toEqual({
			title: "A teammate asked you a question",
			who: "Support bot",
			status: "",
			expires_at: q.expires_at,
		});
		const run = inbox("run_failed:run_1", {
			summary: "A scheduled run of your agent failed",
			expires_at: null,
		});
		expect(rowLine(run).title).toBe("A scheduled run of your agent failed");
		expect(rowLine(run).expires_at).toBeNull();
	});

	it("say a grant is ending, or ended, in the tool's words", () => {
		const g = inbox("grant_ending:grt_1", {
			tool: "web.submit_form",
			summary: "Grant for web.submit_form ends soon",
		});
		expect(rowLine(g).title).toBe("A grant ends soon: Submit a form");
		expect(
			rowLine({
				...g,
				tab: "done",
				resolution: { how: "expired", by: null, at: at(-1) },
			}).title,
		).toBe("A grant ended: Submit a form");
	});

	it("say an always-allow suggestion's tool in words, and how it settled in any tab", () => {
		const s = inbox("standing_suggestion:sug_1", {
			tab: "fyi",
			expires_at: null,
			tool: "web.read_page",
			summary: "Waiting for an admin: always allow web.read_page",
		});
		expect(rowLine(s).title).toBe("Always allow: Read a page");
		expect(rowLine(s).status).toBe("Waiting for an admin");
		const declined = {
			...s,
			summary: "Always allow web.read_page declined",
			resolution: {
				how: "declined",
				by: { id: "ada", name: "Ada" },
				at: at(-1),
			},
		};
		expect(rowLine(declined).title).not.toContain("web.read_page");
		expect(rowLine(declined).status).toBe("Declined by Ada");
		expect(
			rowLine({
				...declined,
				resolution: { how: "confirmed", by: null, at: at(-1) },
			}).status,
		).toBe("Confirmed");
	});

	it("name the admin who opened your chat", () => {
		const a = inbox("admin_access:acc_1", {
			tab: "fyi",
			team: null,
			summary: "An admin opened your chat to read it",
			by: { id: "priya", name: "Priya" },
		});
		expect(rowLine(a).title).toBe("Priya opened your chat to read it");
		const { by: _, ...unnamed } = a;
		expect(rowLine(unnamed).title).toBe("An admin opened your chat to read it");
	});

	it("say a team's digest by its team and day, not the core's raw date", () => {
		const digest = {
			day: "2026-12-07",
			calls_run: 14,
			asks_approved: 1,
			asks_denied: 0,
			asks_expired: 0,
			requests_answered: 0,
			refused: 0,
			withheld: 2,
		};
		const d = inbox("team_digest:dig_1", {
			tab: "fyi",
			agent: null,
			team: { id: "team_growth", name: "Growth" },
			summary: "2026-12-07: 14 calls run",
			digest,
		});
		expect(rowLine(d).title).toBe(
			`What Growth did on ${dayWords("2026-12-07")}`,
		);
		expect(dayWords("2026-12-07")).toContain("7");
		expect(digestLine(digest)).toBe(
			"14 calls run, 1 ask approved, 2 messages withheld.",
		);
		expect(
			digestLine({ ...digest, calls_run: 0, asks_approved: 0, withheld: 0 }),
		).toBe("A quiet day: nothing ran.");
	});

	it("say a held reply that went out was sent", () => {
		expect(
			settledLine(
				inbox("agent_reply:amsg_1", {
					tab: "done",
					resolution: {
						how: "released",
						by: { id: "ada", name: "Ada" },
						at: null,
					},
				}),
			),
		).toBe("Sent by Ada");
	});

	it("say how a settled item ended, and by whom, with no time left", () => {
		const done = inbox("approval:apv_1", {
			tab: "done",
			tool: "web.submit_form",
			resolution: {
				how: "approved",
				by: { id: "ada", name: "Ada" },
				at: at(-2),
			},
		});
		expect(rowLine(done).status).toBe("Approved by Ada");
		expect(rowLine(done).expires_at).toBeNull();
		expect(
			settledLine({
				...done,
				resolution: { how: "later_run_started", by: null, at: null },
			}),
		).toBe("A later run started");
		// a way of ending the page doesn't know yet still reads as ended
		expect(
			settledLine({
				...done,
				resolution: { how: "something_new", by: null, at: null },
			}),
		).toBe("Settled");
		expect(settledLine(inbox("approval:apv_2"))).toBe("");
	});
});

describe("an opened question", () => {
	it("asked of you and waiting, is yours to answer", () => {
		const row = questionRow(request("req_in"), "ada");
		expect(row).toMatchObject({
			title: "Is the Q4 deck final?",
			name: "Priya",
			status: "",
			action: { to: "request", request: "req_in" },
		});
	});

	it("asked of you and with your agent, opens its draft", () => {
		const row = questionRow(
			request("req_in", { state: "working", conversation: "cnv_draft" }),
			"ada",
		);
		expect(row).toMatchObject({
			status: "Your agent is drafting",
			action: { to: "conversation", conversation: "cnv_draft" },
		});
	});

	it("asked by your agent, can be cancelled while it waits", () => {
		const sent = request("req_sent", {
			from: { id: "ada", name: "Ada" },
			to: { id: "kenji", name: "Kenji" },
		});
		expect(questionRow(sent, "ada")).toMatchObject({
			who: "To Kenji",
			status: "Waiting for an answer",
			action: { to: "cancel", id: "req_sent" },
		});
		expect(questionRow({ ...sent, state: "working" }, "ada")?.status).toBe(
			"Kenji's agent is drafting",
		);
	});

	it("that settled since the list loaded, has no row", () => {
		expect(questionRow(request("req_in", { state: "answered" }), "ada")).toBe(
			null,
		);
		expect(
			questionRow(
				request("req_sent", {
					from: { id: "ada", name: "Ada" },
					state: "cancelled",
				}),
				"ada",
			),
		).toBeNull();
	});
});

describe("a question a link names, read on its own (ORY-279)", () => {
	const sent = (more: Partial<MemberRequest> = {}) =>
		request("req_sent", {
			from: { id: "ada", name: "Ada" },
			to: { id: "kenji", name: "Kenji" },
			...more,
		});

	it("lands in the tab the core's inbox would list it under", () => {
		const tab = (r: MemberRequest) => linkedQuestion(r, "ada").tab;
		expect(tab(request("req_in"))).toBe("needs_you");
		expect(
			tab(
				request("req_in", {
					state: "working",
					draft: { text: "Yes.", audience: "asker" },
				}),
			),
		).toBe("needs_you");
		expect(tab(request("req_in", { state: "working" }))).toBe("fyi");
		expect(tab(sent())).toBe("fyi");
		expect(tab(sent({ state: "working" }))).toBe("fyi");
		const answer = { text: "Yes.", audience: "asker" as const, by: "ada" };
		expect(
			tab(
				request("req_in", {
					state: "answered",
					answer: { ...answer, path: "auto" },
				}),
			),
		).toBe("fyi");
		expect(tab(request("req_in", { state: "answered", answer }))).toBe("done");
		expect(tab(sent({ state: "answered", answer }))).toBe("done");
		expect(tab(sent({ state: "expired" }))).toBe("done");
	});

	it("is the question's own item, with how it settled and who answered", () => {
		const item = linkedQuestion(
			sent({
				state: "answered",
				answer: { text: "Signed.", audience: "asker", by: "kenji" },
			}),
			"ada",
		);
		expect(item).toMatchObject({
			id: "question:req_sent",
			type: "question",
			summary: "A question your agent asked",
			link: "/requests/req_sent",
			resolution: { how: "answered", by: { id: "kenji", name: "Kenji" } },
		});
		expect(settledLine(item)).toBe("Answered by Kenji");
		// one asked of you is titled by what was asked, which the viewer can read
		expect(linkedQuestion(request("req_in"), "ada").summary).toBe(
			"Is the Q4 deck final?",
		);
		expect(linkedQuestion(sent(), "ada")).toMatchObject({
			summary: "Your agent asked a teammate a question",
			resolution: null,
		});
		expect(
			linkedQuestion(sent({ state: "declined" }), "ada").resolution,
		).toEqual({ how: "declined", by: null, at: null });
	});
});
