import type { DynamicToolUIPart } from "ai";
import { describe, expect, it } from "vitest";
import type { Approval, ConversationEvent } from "#/lib/api/index.ts";
import {
	approvalsById,
	groupParts,
	runSteps,
	runSummary,
	toMessages,
	toolPart,
} from "./chat-messages.ts";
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

	it("keeps which of the person's own apps wrote a reply, and shows the core's notices", () => {
		const view = fold([
			{ kind: "message", role: "user", text: "Hi" },
			{
				kind: "message",
				role: "assistant",
				text: "Hello",
				source: "local_claude",
			},
			{ kind: "done" },
			{ kind: "message", role: "user", text: "And now?" },
			{
				kind: "notice",
				text: "You're signed out of Claude Code, so Mandate's model answered.",
			},
			{ kind: "message", role: "assistant", text: "Still here" },
		]);
		const out = toMessages(view, NOW);
		expect(out[1]?.parts).toEqual([
			{
				type: "text",
				text: "Hello",
				state: "done",
				providerMetadata: { mandate: { source: "local_claude" } },
			},
		]);
		expect(out[3]?.parts).toEqual([
			{
				type: "data-notice",
				data: {
					text: "You're signed out of Claude Code, so Mandate's model answered.",
				},
			},
			{ type: "text", text: "Still here", state: "done" },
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

describe("tool calls in a row", () => {
	const tool = (key: string, over: object = {}) =>
		toolPart({ key, tool: "web.read_page", status: "completed", ...over }, NOW);
	const text = { type: "text" as const, text: "Done.", state: "done" as const };

	it("gather into one run that a new call joins, keyed where the run starts", () => {
		const groups = groupParts([tool("1"), tool("2"), text, tool("4")]);
		expect(groups).toHaveLength(3);
		expect(groups[0]).toMatchObject({ type: "tool-run", at: 0 });
		expect("type" in groups[0] && groups[0].parts).toHaveLength(2);
		expect(groups[1]).toMatchObject({ at: 2 });
		expect(groups[2]).toMatchObject({ type: "tool-run", at: 3 });
	});

	it("leave an ask waiting for your OK on its own, splitting the run", () => {
		const ask = toolPart(
			{
				key: "2",
				tool: "web.submit_form",
				status: "requested",
				approval: approval(),
			},
			NOW,
		);
		const groups = groupParts([tool("1"), ask, tool("3")]);
		expect(groups.map((g) => ("type" in g ? "run" : g.part.type))).toEqual([
			"run",
			"dynamic-tool",
			"run",
		]);
	});
});

describe("a page the agent read", () => {
	const doc = {
		id: "d1",
		title: "Refund policy",
		url: "https://help.acme.com/refunds",
		source: "web" as const,
		call: "c1",
	};

	it("comes right after the step that read it, inside the agent's reply", () => {
		const view = fold([
			{ kind: "message", role: "user", text: "Read the page" },
			{ kind: "tool", name: "web.read_page", status: "requested" },
			{ kind: "tool", name: "web.read_page", status: "completed" },
			{ kind: "document", document: doc },
			{ kind: "message", role: "assistant", text: "It says 30 days." },
		]);
		expect(view.documents).toEqual([{ key: "4", document: doc }]);
		const reply = toMessages(view, NOW)[1];
		expect(reply?.parts.map((p) => p.type)).toEqual([
			"dynamic-tool",
			"data-document",
			"text",
		]);
	});

	it("stays with its run of calls, so the run keeps its one line", () => {
		const view = fold([
			{ kind: "tool", name: "web.read_page", status: "requested" },
			{ kind: "tool", name: "web.read_page", status: "completed" },
			{ kind: "document", document: doc },
			{ kind: "tool", name: "web.search", status: "requested" },
			{ kind: "tool", name: "web.search", status: "completed" },
		]);
		const groups = groupParts(toMessages(view, NOW)[0]?.parts ?? []);
		expect(groups).toHaveLength(1);
		expect(groups[0]).toMatchObject({ type: "tool-run", documents: [doc] });
		expect("type" in groups[0] && groups[0].parts).toHaveLength(2);
	});
});

describe("a run of tool calls in the chat", () => {
	const call = (
		id: string,
		tool: string,
		state: "input-available" | "output-available" | "output-error",
	) =>
		({
			type: "dynamic-tool",
			toolCallId: id,
			toolName: tool,
			input: {},
			state,
			...(state === "output-error" ? { errorText: "failed" } : {}),
			...(state === "output-available" ? { output: null } : {}),
		}) as DynamicToolUIPart;

	it("reads each call as a step, running until it ends", () => {
		const steps = runSteps({
			parts: [
				call("a", "web.search", "output-available"),
				call("b", "web.read_page", "output-error"),
				call("c", "web.read_page", "input-available"),
			],
		});
		expect(steps.map((s) => s.status)).toEqual([
			"completed",
			"failed",
			"running",
		]);
	});

	it("says what it did, each kind once with how often, then how many more", () => {
		const done = (tool: string) => ({ tool, status: "completed" }) as const;
		expect(
			runSummary([
				done("web.search"),
				done("web.search"),
				done("web.read_page"),
			]),
		).toBe("Searched the web ×2 · Read a web page");
		expect(
			runSummary([
				done("web.search"),
				done("web.read_page"),
				done("memory.recall"),
				done("composio.github.create_release"),
			]),
		).toBe("Searched the web · Read a web page · 2 more");
	});
});
