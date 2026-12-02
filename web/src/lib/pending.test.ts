import { describe, expect, it } from "vitest";
import {
	ApiError,
	type MemberRequest,
	type PendingItem,
} from "#/lib/api/index.ts";
import { cancelError, handoffs, waitingRows } from "./pending.ts";

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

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
	session: "brs_1",
	host: "portal.acme.com",
});
const asked = item("req_sent", "member_request");
const sent = request("req_sent", {
	from: { id: "ada", name: "Ada" },
	to: { id: "kenji", name: "Kenji" },
});

describe("handoffs", () => {
	// the header counts these with asks and questions: your own asks wait on others, not on you
	it("keeps only browser handoffs that name a session to take over, never your own asks", () => {
		const lost = item("tsk_2", "tool_task");
		expect(handoffs([asked, handoff, lost])).toEqual([handoff]);
	});
});

describe("what's waiting", () => {
	it("puts a handoff and a question to answer on you, with where to go", () => {
		const { you, agent } = waitingRows({
			pending: [handoff],
			inbox: [request("req_in")],
			sent: [],
		});
		expect(agent).toEqual([]);
		expect(you.map((r) => [r.kind, r.who, r.action])).toEqual([
			["Browser", "portal.acme.com", { to: "browser", session: "brs_1" }],
			["Request", "Priya asks", { to: "request", request: "req_in" }],
		]);
		expect(you[0].title).toBe("Your agent handed you the browser");
		expect(you[1].title).toBe("Question req_in?");
	});

	it("puts a draft held for you on you, opening its request", () => {
		const { you, agent } = waitingRows({
			pending: [],
			inbox: [
				request("req_held", {
					state: "working",
					conversation: "cnv_held",
					draft: { text: "Friday.", audience: "asker" },
				}),
			],
			sent: [],
		});
		expect(agent).toEqual([]);
		expect(you.map((r) => [r.status, r.action])).toEqual([
			[
				"Your agent's draft waits for you",
				{ to: "request", request: "req_held" },
			],
		]);
	});

	it("puts a draft and your agent's open questions on your agent, cancellable by the item's id", () => {
		const drafting = request("req_draft", {
			state: "working",
			conversation: "cnv_1",
		});
		const { you, agent } = waitingRows({
			pending: [asked],
			inbox: [drafting],
			sent: [sent],
		});
		expect(you).toEqual([]);
		// the ask ends in half an hour, the draft tomorrow: soonest first
		expect(agent.map((r) => [r.who, r.status, r.action])).toEqual([
			["To Kenji", "Waiting for an answer", { to: "cancel", id: "req_sent" }],
			[
				"Priya asks",
				"Your agent is drafting",
				{ to: "conversation", conversation: "cnv_1" },
			],
		]);
		expect(agent[0].title).toBe("Question req_sent?");
	});

	it("leaves out what's settled, and only lists your own asks the core says are open", () => {
		const { you, agent } = waitingRows({
			pending: [],
			inbox: [request("req_done", { state: "answered" })],
			// listed as sent, but no longer pending: settled since
			sent: [sent],
		});
		expect([...you, ...agent]).toEqual([]);
	});

	it("still lists an open ask the sent box couldn't load, without its words", () => {
		const { agent } = waitingRows({
			pending: [asked],
			inbox: null,
			sent: null,
		});
		expect(agent).toHaveLength(1);
		expect(agent[0]).toMatchObject({
			kind: "Request",
			title: "A question your agent asked",
			action: { to: "cancel", id: "req_sent" },
		});
	});

	it("lists the soonest to end first in each group", () => {
		const soon = item("tsk_soon", "tool_task", {
			session: "brs_soon",
			expires_at: at(5),
		});
		const { you } = waitingRows({
			pending: [handoff, soon],
			inbox: [request("req_in")],
			sent: [],
		});
		expect(you.map((r) => r.id)).toEqual(["tsk_soon", "tsk_1", "req_in"]);
	});
});

describe("why a cancel didn't happen", () => {
	it("says so in plain words", () => {
		expect(cancelError(new ApiError("conflict", "", 409))).toBe(
			"It was already answered, declined or ended, so there's nothing to cancel.",
		);
		expect(cancelError(new ApiError("not_found", "", 404))).toBe(
			"This request is no longer here.",
		);
		expect(cancelError(new Error("boom"))).toBe(
			"Something went wrong. Try again.",
		);
	});
});
