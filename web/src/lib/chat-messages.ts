import type { DynamicToolUIPart, UIMessage } from "ai";
import type { Approval } from "#/lib/api/index.ts";
import {
	approvalState,
	type Step,
	type View,
	WITHHELD,
} from "#/lib/conversation.ts";

/** Data parts the chat adds to the AI SDK's own: a turn that failed, and a reply held back. */
export type ChatData = {
	error: { text: string };
	withheld: Record<string, never>;
};

/** A chat message in the AI SDK's shape, which the chat's components render. */
export type ChatMessage = UIMessage<never, ChatData>;
export type ChatPart = ChatMessage["parts"][number];

/**
 * A step as an AI SDK tool part. The core sends no call id, so the step's place in the log stands
 * in for one; an approval keeps its own id, which is what Approve and Deny act on.
 */
export function toolPart(step: Step, now = Date.now()): DynamicToolUIPart {
	const base = {
		type: "dynamic-tool" as const,
		toolName: step.tool,
		toolCallId: step.key,
		input: step.approval?.args ?? {},
	};
	const a = step.approval;
	if (a) {
		const state = approvalState(a, now);
		if (state === "pending")
			return { ...base, state: "approval-requested", approval: { id: a.id } };
		if (state === "denied" || state === "expired")
			return {
				...base,
				state: "output-denied",
				approval: { id: a.id, approved: false, reason: state },
			};
		// approved or used: from here the call runs like any other
		const approval = { id: a.id, approved: true as const };
		if (step.status === "completed")
			return { ...base, state: "output-available", output: null, approval };
		if (step.status === "failed" || step.status === "denied")
			return {
				...base,
				state: "output-error",
				errorText: step.status,
				approval,
			};
		return { ...base, state: "approval-responded", approval };
	}
	switch (step.status) {
		case "requested":
		case "running":
			return { ...base, state: "input-available" };
		case "completed":
			return { ...base, state: "output-available", output: null };
		case "failed":
			return { ...base, state: "output-error", errorText: "failed" };
		case "denied":
			return {
				...base,
				state: "output-denied",
				approval: { id: step.key, approved: false, reason: "denied" },
			};
	}
}

/**
 * The core's log as AI SDK messages: each of your messages, then one agent message holding what
 * it did and said until you wrote again, in the order it happened.
 */
export function toMessages(
	view: Pick<View, "lines" | "steps">,
	now = Date.now(),
): ChatMessage[] {
	const all = [
		...view.lines.map((line) => ({ at: Number(line.key), line })),
		...view.steps.map((step) => ({ at: Number(step.key), step })),
	].sort((a, b) => a.at - b.at);
	const out: ChatMessage[] = [];
	for (const item of all) {
		if ("line" in item && item.line.kind === "you") {
			out.push({
				id: item.line.key,
				role: "user",
				parts: [{ type: "text", text: item.line.text }],
			});
			continue;
		}
		const part: ChatPart =
			"step" in item
				? toolPart(item.step, now)
				: item.line.kind === "error"
					? { type: "data-error", data: { text: item.line.text } }
					: item.line.text === WITHHELD
						? { type: "data-withheld", data: {} }
						: { type: "text", text: item.line.text, state: "done" };
		const last = out.at(-1);
		if (last?.role === "assistant") last.parts.push(part);
		else
			out.push({
				id: "step" in item ? item.step.key : item.line.key,
				role: "assistant",
				parts: [part],
			});
	}
	return out;
}

/** Each approval in the log by its id, so a tool part's ask can be decided in full. */
export function approvalsById(steps: Step[]): Map<string, Approval> {
	const out = new Map<string, Approval>();
	for (const s of steps) if (s.approval) out.set(s.approval.id, s.approval);
	return out;
}
