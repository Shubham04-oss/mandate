import { describe, expect, it } from "vitest";
import type { Approval, ConversationEvent } from "#/lib/api/index.ts";
import { approvalsById, toMessages, toolPart } from "./chat-messages.ts";
import { applyEvent, emptyView } from "./conversation.ts";

const NOW = Date.parse("2026-11-30T10:00:00Z");

const approval = (over: Partial<Approval> = {}): Approval => ({
	id: "apv_1",
	agent: {
		id: "op-1",
		name: "Your agent",
		kind: "personal",
		owner: null,
		enabled: true,
	},
	tool: "web.submit_form",
	args: { url: "https://help.acme.com/tickets/1" },
	effect: "external",
	requested_by: { id: "mem_me", name: "Ada", email: null },
	requested_at: "2026-11-30T09:59:00Z",
	expires_at: "2026-11-30T10:30:00Z",
	state: "pending",
	decided_by: null,
	decided_at: null,
	can_decide: true,
	conversation: "cnv_1",
	...over,
});

// each kind of event without its id, which fold numbers in order
type NewEvent = ConversationEvent extends infer E
	? E extends ConversationEvent
		? Omit<E, "id">
		: never
	: never;

const fold = (events: NewEvent[]) =>
	events.reduce(
		(view, e, i) => applyEvent(view, { ...e, id: i + 1 } as ConversationEvent),
		emptyView,
	);

describe("the core's log as AI SDK messages", () => {
	it("puts what the agent did and said under the message it answers, in order", () => {
		const view = fold([
			{ kind: "message", role: "user", text: "Read the page" },
			{ kind: "tool", name: "web.read_page", status: "requested" },
			{ kind: "tool", name: "web.read_page", status: "completed" },
			{ kind: "message", role: "assistant", text: "It says **hello**." },
			{ kind: "done" },
			{ kind: "message", role: "user", text: "Thanks" },
		]);
		const out = toMessages(view, NOW);
		expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
		expect(out[1]?.parts.map((p) => p.type)).toEqual(["dynamic-tool", "text"]);
		expect(out[1]?.parts[0]).toMatchObject({
			toolName: "web.read_page",
			state: "output-available",
		});
	});

	it("marks a failed turn and a held-back reply as their own parts", () => {
		const view = fold([
			{ kind: "message", role: "user", text: "Hi" },
			{
				kind: "message",
				role: "assistant",
				text: "This message was withheld by the output guard.",
			},
			{ kind: "error", code: "internal", message: "The agent stopped." },
		]);
		expect(toMessages(view, NOW)[1]?.parts).toEqual([
			{ type: "data-withheld", data: {} },
			{ type: "data-error", data: { text: "The agent stopped." } },
		]);
	});

	it("keeps every approval by id for the card that decides it", () => {
		const view = fold([
			{ kind: "tool", name: "web.submit_form", status: "requested" },
			{ kind: "approval_wait", approval: approval() },
		]);
		expect(approvalsById(view.steps).get("apv_1")?.tool).toBe(
			"web.submit_form",
		);
	});
});

describe("a step as a tool part", () => {
	const step = (over: object = {}) => ({
		key: "4",
		tool: "web.submit_form",
		status: "requested" as const,
		...over,
	});

	it("asks while its approval waits, and carries the approval's id", () => {
		const part = toolPart(step({ approval: approval() }), NOW);
		expect(part.state).toBe("approval-requested");
		expect(part.approval?.id).toBe("apv_1");
		expect(part.input).toEqual({ url: "https://help.acme.com/tickets/1" });
	});

	it("reads denied once a waiting approval runs out, even before the core says so", () => {
		const late = approval({ expires_at: "2026-11-30T09:59:30Z" });
		expect(toolPart(step({ approval: late }), NOW)).toMatchObject({
			state: "output-denied",
			approval: { approved: false, reason: "expired" },
		});
	});

	it("follows an approved call through to its end", () => {
		const ok = approval({ state: "approved" });
		expect(toolPart(step({ approval: ok }), NOW).state).toBe(
			"approval-responded",
		);
		expect(
			toolPart(step({ approval: ok, status: "completed" }), NOW).state,
		).toBe("output-available");
		expect(toolPart(step({ approval: ok, status: "failed" }), NOW).state).toBe(
			"output-error",
		);
	});

	it("maps the core's statuses for a call that needed no approval", () => {
		expect(toolPart(step({ status: "running" }), NOW).state).toBe(
			"input-available",
		);
		expect(toolPart(step({ status: "failed" }), NOW).state).toBe(
			"output-error",
		);
		expect(toolPart(step({ status: "denied" }), NOW).state).toBe(
			"output-denied",
		);
	});
});
