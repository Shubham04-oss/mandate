import { describe, expect, it } from "vitest";
import type {
	Approval,
	Conversation,
	ConversationEvent,
	ToolStatus,
} from "./api/index.ts";
import {
	applyEvent,
	approvalState,
	browserLink,
	chatGroups,
	emptyView,
	seenLive,
	shownState,
	stepLabel,
	thinkingLabel,
	toolTitle,
	turnGoing,
} from "./conversation.ts";

const approval = {
	id: "apv_1",
	tool: "web.submit_form",
	args: { url: "https://help.acme.com/upgrade" },
	state: "pending",
} as unknown as Approval;

const fold = (events: ConversationEvent[]) =>
	events.reduce(applyEvent, emptyView);

describe("a conversation's view", () => {
	it("keeps your words and your agent's apart", () => {
		const v = fold([
			{ id: 1, kind: "message", role: "user", text: "Check the price" },
			{ id: 2, kind: "message", role: "assistant", text: "$12 a seat" },
		]);
		expect(v.lines.map((l) => [l.kind, l.text])).toEqual([
			["you", "Check the price"],
			["agent", "$12 a seat"],
		]);
		expect(v.state).toBe("working");
	});

	it("follows one tool call from requested to done as one step", () => {
		const v = fold([
			{ id: 1, kind: "tool", name: "web.read_page", status: "requested" },
			{ id: 2, kind: "tool", name: "web.read_page", status: "running" },
			{ id: 3, kind: "tool", name: "web.read_page", status: "completed" },
			{ id: 4, kind: "tool", name: "web.read_page", status: "requested" },
		]);
		expect(v.steps.map((s) => s.status)).toEqual(["completed", "requested"]);
	});

	it("puts an approval on the call that waits for it, and follows the decision", () => {
		const waiting = fold([
			{ id: 1, kind: "tool", name: "web.submit_form", status: "requested" },
			{ id: 2, kind: "approval_wait", approval },
		]);
		expect(waiting.steps).toHaveLength(1);
		expect(waiting.steps[0]?.approval?.id).toBe("apv_1");
		expect(waiting.state).toBe("waiting");

		const decided = [
			{ id: 3, kind: "approval_done", approval_id: "apv_1", state: "approved" },
			{ id: 4, kind: "tool", name: "web.submit_form", status: "completed" },
			{ id: 5, kind: "done" },
		] as ConversationEvent[];
		const v = decided.reduce(applyEvent, waiting);
		expect(v.steps[0]?.approval?.state).toBe("approved");
		expect(v.steps[0]?.status).toBe("completed");
		expect(v.state).toBe("idle");
	});

	it("keeps the browser session a step names, from whichever of its events carries it", () => {
		const v = fold([
			{ id: 1, kind: "tool", name: "web.session.open", status: "requested" },
			{
				id: 2,
				kind: "tool",
				name: "web.session.open",
				status: "completed",
				session: "brs_1",
			},
			{
				id: 3,
				kind: "tool",
				name: "web.session.read",
				status: "requested",
				session: "brs_1",
			},
			{ id: 4, kind: "tool", name: "web.session.read", status: "failed" },
		]);
		expect(v.steps.map((s) => [s.tool, s.status, s.session])).toEqual([
			["web.session.open", "completed", "brs_1"],
			["web.session.read", "failed", "brs_1"],
		]);
	});

	it("shows an approval even without a tool event before it", () => {
		const v = fold([{ id: 1, kind: "approval_wait", approval }]);
		expect(v.steps[0]?.tool).toBe("web.submit_form");
	});

	it("says what went wrong in the conversation", () => {
		const v = fold([
			{
				id: 1,
				kind: "error",
				code: "internal",
				message: "The agent is unavailable.",
			},
		]);
		expect(v.lines).toEqual([
			{ key: "1", kind: "error", text: "The agent is unavailable." },
		]);
	});
});

describe("stepLabel", () => {
	it("reads in your agent's voice, and falls back to the tool's name", () => {
		expect(stepLabel({ tool: "web.read_page", status: "running" })).toBe(
			"Reading a web page",
		);
		expect(stepLabel({ tool: "web.submit_form", status: "denied" })).toBe(
			"Didn't submit the form",
		);
		expect(stepLabel({ tool: "crm.export", status: "completed" })).toBe(
			"crm.export",
		);
	});

	it("names the agent tools the core added, not their ids", () => {
		expect(stepLabel({ tool: "web.search", status: "running" })).toBe(
			"Searching the web",
		);
		expect(stepLabel({ tool: "ask_member", status: "completed" })).toBe(
			"Asked a teammate",
		);
		expect(stepLabel({ tool: "schedule.create", status: "denied" })).toBe(
			"Didn't set up the schedule",
		);
		expect(toolTitle("memory.forget")).toBe("Forget something");
	});

	it("says asking a teammate in every state", () => {
		const ask = (status: ToolStatus) =>
			stepLabel({ tool: "ask_member", status });
		expect(ask("running")).toBe("Asking a teammate");
		expect(ask("denied")).toBe("Didn't ask a teammate");
		expect(ask("failed")).toBe("Couldn't ask a teammate");
	});
});

describe("browserLink", () => {
	it("lets you watch a session the agent opened, read or acted on", () => {
		for (const tool of [
			"web.session.open",
			"web.session.read",
			"web.session.act",
		])
			expect(browserLink({ tool, session: "brs_1" })).toEqual({
				session: "brs_1",
				label: "Watch live",
			});
	});

	it("lets you take over when the agent hands you the browser", () => {
		expect(
			browserLink({ tool: "web.session.handoff", session: "brs_1" }),
		).toEqual({ session: "brs_1", label: "Take over" });
	});

	it("links nothing without a session the core named, or for other steps", () => {
		expect(browserLink({ tool: "web.session.read" })).toBeNull();
		expect(
			browserLink({ tool: "web.session.close", session: "brs_1" }),
		).toBeNull();
		expect(browserLink({ tool: "web.read_page", session: "brs_1" })).toBeNull();
	});
});

describe("thinkingLabel", () => {
	it("says what the latest open step is doing, and thinking between steps", () => {
		expect(thinkingLabel([])).toBe("Thinking");
		expect(
			thinkingLabel([{ tool: "web.read_page", status: "completed" }]),
		).toBe("Thinking");
		expect(
			thinkingLabel([
				{ tool: "web.read_page", status: "running" },
				{ tool: "web.submit_form", status: "requested" },
			]),
		).toBe("Submitting a form");
	});
});

describe("an approval nobody decided in time", () => {
	const now = Date.parse("2026-11-25T18:00:00Z");
	const at = (expires_at: string) => ({
		state: "pending" as const,
		expires_at,
	});

	it("reads expired once its time is up, and pending before", () => {
		expect(approvalState(at("2026-11-25T17:55:00Z"), now)).toBe("expired");
		expect(approvalState(at("2026-11-25T18:05:00Z"), now)).toBe("pending");
		expect(
			approvalState(
				{ state: "denied", expires_at: "2026-11-25T17:00:00Z" },
				now,
			),
		).toBe("denied");
	});

	it("turns a wait with no live approval into expired", () => {
		const v = fold([
			{ id: 1, kind: "tool", name: "web.submit_form", status: "requested" },
			{
				id: 2,
				kind: "approval_wait",
				approval: { ...approval, expires_at: "2026-11-25T17:55:00Z" },
			},
		]);
		expect(v.state).toBe("waiting");
		expect(shownState("waiting", v, now)).toBe("expired");
		expect(shownState("waiting", v, Date.parse("2026-11-25T17:00:00Z"))).toBe(
			"waiting",
		);
		expect(shownState("working", v, now)).toBe("working");
	});

	it("never holds a new turn to an older turn's expired ask", () => {
		const v = fold([
			{ id: 1, kind: "tool", name: "web.submit_form", status: "requested" },
			{
				id: 2,
				kind: "approval_wait",
				approval: { ...approval, expires_at: "2026-11-25T17:55:00Z" },
			},
			{ id: 3, kind: "message", role: "user", text: "Try again" },
		]);
		expect(shownState("waiting", v, now)).toBe("waiting");
	});
});

describe("your chats by day", () => {
	const chat = (id: string, updated_at: string) =>
		({
			id,
			title: id,
			state: "done",
			created_at: updated_at,
			updated_at,
		}) as unknown as Conversation;
	const now = new Date(2026, 10, 27, 15, 0);
	const local = (d: number, h: number) =>
		new Date(2026, 10, d, h).toISOString();

	it("groups by today, yesterday and earlier, newest first, leaving out empty groups", () => {
		const groups = chatGroups(
			[
				chat("old", local(20, 9)),
				chat("morning", local(27, 8)),
				chat("late-yesterday", local(26, 23)),
				chat("noon", local(27, 12)),
			],
			now,
		);
		expect(groups.map((g) => [g.label, g.chats.map((c) => c.id)])).toEqual([
			["Today", ["noon", "morning"]],
			["Yesterday", ["late-yesterday"]],
			["Earlier", ["old"]],
		]);
		expect(
			chatGroups([chat("x", local(27, 1))], now).map((g) => g.label),
		).toEqual(["Today"]);
	});
});

describe("telling a new reply from a replayed one", () => {
	it("decides when a line is first seen, and keeps that", () => {
		const seen = new Map<string, boolean>();
		// replayed before the stream settled
		expect(seenLive(seen, "3", false)).toBe(false);
		// still replayed, even once the stream has settled
		expect(seenLive(seen, "3", true)).toBe(false);
		// arrived after it settled: new
		expect(seenLive(seen, "9", true)).toBe(true);
		expect(seenLive(seen, "9", false)).toBe(true);
	});
});

describe("turnGoing", () => {
	it("holds while an ask waits, so its open steps don't read as unfinished", () => {
		expect(turnGoing("working")).toBe(true);
		expect(turnGoing("waiting")).toBe(true);
		expect(turnGoing("idle")).toBe(false);
		expect(turnGoing("expired")).toBe(false);
	});
});
