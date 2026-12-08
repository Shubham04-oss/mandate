import type { DynamicToolUIPart, UIMessage } from "ai";
import type { Approval, DocumentRef, ToolStatus } from "#/lib/api/index.ts";
import {
	approvalState,
	type Step,
	stepLabel,
	type View,
	WITHHELD,
} from "#/lib/conversation.ts";

/** Data parts the chat adds to the AI SDK's own: a turn that failed, and a reply held back. */
export type ChatData = {
	error: { text: string };
	withheld: Record<string, never>;
	/** A page the agent read, as a card that opens it beside the chat. */
	document: DocumentRef;
	/** A line from the core that nobody typed. */
	notice: { text: string };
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
	view: Pick<View, "lines" | "steps"> & Partial<Pick<View, "documents">>,
	now = Date.now(),
): ChatMessage[] {
	const all = [
		...view.lines.map((line) => ({ at: Number(line.key), line })),
		...view.steps.map((step) => ({ at: Number(step.key), step })),
		...(view.documents ?? []).map((d) => ({ at: Number(d.key), doc: d })),
	].sort((a, b) => a.at - b.at);
	const out: ChatMessage[] = [];
	for (const item of all) {
		if ("doc" in item) {
			const part: ChatPart = { type: "data-document", data: item.doc.document };
			const last = out.at(-1);
			if (last?.role === "assistant") last.parts.push(part);
			else out.push({ id: item.doc.key, role: "assistant", parts: [part] });
			continue;
		}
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
					: item.line.kind === "notice"
						? { type: "data-notice", data: { text: item.line.text } }
						: item.line.text === WITHHELD
							? { type: "data-withheld", data: {} }
							: {
									type: "text",
									text: item.line.text,
									state: "done",
									// the person's own app that wrote it, for its label
									...("source" in item.line && item.line.source
										? {
												providerMetadata: {
													mandate: { source: item.line.source },
												},
											}
										: {}),
								};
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

/** A run of tool calls in a row, which the chat shows as one line: the latest step, the rest folded. */
export type ToolRun = {
	type: "tool-run";
	at: number;
	parts: DynamicToolUIPart[];
	/** Pages the run's calls read: cards under its line, which don't break the run. */
	documents: DocumentRef[];
};

/**
 * A message's parts with each run of tool calls gathered into one, so a new call takes the place
 * of the one before rather than adding a line. An ask waiting for your OK stays on its own: it
 * needs you, so it never folds away. `at` is where the run starts, a key that never moves.
 */
export function groupParts(
	parts: ChatPart[],
): ({ part: ChatPart; at: number } | ToolRun)[] {
	const out: ({ part: ChatPart; at: number } | ToolRun)[] = [];
	parts.forEach((part, at) => {
		const last = out.at(-1);
		if (part.type === "dynamic-tool" && part.state !== "approval-requested") {
			if (last && "type" in last) last.parts.push(part);
			else out.push({ type: "tool-run", at, parts: [part], documents: [] });
			return;
		}
		// a page a call read stays with that call's run, under its one line
		if (part.type === "data-document" && last && "type" in last) {
			last.documents.push(part.data);
			return;
		}
		out.push({ part, at });
	});
	return out;
}

/** Everything an agent message said, for what it points to. */
export const replyText = (m: ChatMessage) =>
	m.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n");

/** A run's calls as steps, as the panel's timeline draws them. */
export function runSteps(
	run: Pick<ToolRun, "parts">,
): { key: string; tool: string; status: ToolStatus }[] {
	return run.parts.map((p) => ({
		key: p.toolCallId,
		tool: p.toolName,
		status:
			p.state === "output-available"
				? "completed"
				: p.state === "output-error"
					? "failed"
					: p.state === "output-denied"
						? "denied"
						: "running",
	}));
}

/** How many of a run's different things show by name before "N more". */
const RUN_NAMED = 2;

/**
 * A finished run in one line: what it did, each kind once, in order ("Read a web page · Searched
 * the web · 2 more"). A kind done more than once says how often.
 */
export function runSummary(
	steps: { tool: string; status: ToolStatus }[],
): string {
	const seen = new Map<string, number>();
	for (const s of steps) {
		const label = stepLabel(s);
		seen.set(label, (seen.get(label) ?? 0) + 1);
	}
	const kinds = [...seen].map(([label, n]) =>
		n > 1 ? `${label} ×${n}` : label,
	);
	const more = kinds.length - RUN_NAMED;
	return [
		...kinds.slice(0, RUN_NAMED),
		...(more > 0 ? [`${more} more`] : []),
	].join(" · ");
}
