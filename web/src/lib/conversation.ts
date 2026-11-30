import type {
	Approval,
	ApprovalState,
	Conversation,
	ConversationEvent,
	ConversationState,
	ToolStatus,
} from "#/lib/api/index.ts";

/** What the conversation reads like: your words, your agent's words, and anything that went wrong. */
export type Line =
	| { key: string; kind: "you" | "agent"; text: string }
	| { key: string; kind: "error"; text: string };

/** One thing your agent did, for the panel beside the conversation. */
export type Step = {
	key: string;
	tool: string;
	status: ToolStatus;
	/** Set when the call waited for someone's OK; its state follows the decision. */
	approval?: Approval & { state: ApprovalState };
};

export type View = {
	lines: Line[];
	steps: Step[];
	/** From the stream; null until it says something about the state. */
	state: ConversationState | null;
};

export const emptyView: View = { lines: [], steps: [], state: null };

const open = (s: Step) => s.status === "requested" || s.status === "running";

function lastIndex<T>(items: T[], match: (item: T) => boolean): number {
	for (let i = items.length - 1; i >= 0; i--)
		if (match(items[i] as T)) return i;
	return -1;
}

/** Folds one event into the view. Events arrive once each, in order (the stream drops repeats). */
export function applyEvent(view: View, e: ConversationEvent): View {
	const key = String(e.id);
	switch (e.kind) {
		case "message":
			return {
				...view,
				lines: [
					...view.lines,
					{ key, kind: e.role === "user" ? "you" : "agent", text: e.text },
				],
				state: e.role === "user" ? "working" : view.state,
			};
		case "tool": {
			// The core sends no call id: a status after "requested" belongs to the latest open call of
			// that tool.
			const at =
				e.status === "requested"
					? -1
					: lastIndex(view.steps, (s) => s.tool === e.name && open(s));
			const steps =
				at < 0
					? [...view.steps, { key, tool: e.name, status: e.status }]
					: view.steps.map((s, i) =>
							i === at ? { ...s, status: e.status } : s,
						);
			return {
				...view,
				steps,
				state: view.state === "waiting" ? "waiting" : "working",
			};
		}
		case "approval_wait": {
			const approval = e.approval;
			const at = lastIndex(
				view.steps,
				(s) => s.tool === approval.tool && open(s) && !s.approval,
			);
			const steps =
				at < 0
					? [
							...view.steps,
							{
								key,
								tool: approval.tool,
								status: "requested" as const,
								approval,
							},
						]
					: view.steps.map((s, i) => (i === at ? { ...s, approval } : s));
			return { ...view, steps, state: "waiting" };
		}
		case "approval_done":
			return {
				...view,
				steps: view.steps.map((s) =>
					s.approval?.id === e.approval_id
						? { ...s, approval: { ...s.approval, state: e.state } }
						: s,
				),
				state: "working",
			};
		case "error":
			// The core ends a failed turn with `error` and no `done`, so the error ends it here.
			return {
				...view,
				lines: [...view.lines, { key, kind: "error", text: e.message }],
				state: "idle",
			};
		case "done":
			return { ...view, state: "idle" };
	}
}

/** An approval as it stands now: a pending one past its time can no longer be decided. */
export function approvalState(
	a: Pick<Approval, "state" | "expires_at">,
	now = Date.now(),
): ApprovalState {
	return a.state === "pending" && Date.parse(a.expires_at) <= now
		? "expired"
		: a.state;
}

/** The approvals asked for since you last wrote; an older turn's never hold this one up. */
export function currentAsks(view: Pick<View, "lines" | "steps">) {
	const you = lastIndex(view.lines, (l) => l.kind === "you");
	const since = you < 0 ? 0 : Number(view.lines[you]?.key);
	return view.steps.flatMap((s) =>
		s.approval && Number(s.key) > since ? [s.approval] : [],
	);
}

/** A wait whose latest ask has run out waits for no one: it reads expired. */
export function shownState(
	state: ConversationState,
	view: Pick<View, "lines" | "steps">,
	now = Date.now(),
): ConversationState {
	const last = currentAsks(view).at(-1);
	return state === "waiting" && last && approvalState(last, now) === "expired"
		? "expired"
		: state;
}

/** The turn hasn't ended: it's working, or holding on an ask, so its open steps aren't cut off. */
export const turnGoing = (state: ConversationState) =>
	state === "working" || state === "waiting";

const tools: Record<
	string,
	{ doing: string; done: string; denied: string; failed: string }
> = {
	"web.read_page": {
		doing: "Reading a web page",
		done: "Read a web page",
		denied: "Didn't read a web page",
		failed: "Couldn't read a web page",
	},
	"web.submit_form": {
		doing: "Submitting a form",
		done: "Submitted a form",
		denied: "Didn't submit the form",
		failed: "Couldn't submit the form",
	},
};

/** A tool's plain name, for a step that hasn't run yet. */
export function toolTitle(tool: string): string {
	if (tool === "web.read_page") return "Read a web page";
	if (tool === "web.submit_form") return "Submit a form";
	// A Composio action, `composio.<app>.<action>`: its action in words.
	const [prefix, , action] = tool.split(".");
	if (prefix === "composio" && action) {
		const words = action.replaceAll("_", " ");
		return words[0].toUpperCase() + words.slice(1);
	}
	return tool;
}

/** How a step reads in the panel, in your agent's voice. */
export function stepLabel(step: Pick<Step, "tool" | "status">): string {
	const t = tools[step.tool];
	if (!t) return step.tool;
	switch (step.status) {
		case "requested":
		case "running":
			return t.doing;
		case "completed":
			return t.done;
		case "denied":
			return t.denied;
		case "failed":
			return t.failed;
	}
}

/** What your agent is doing right now: its latest open step, or thinking between steps. */
export function thinkingLabel(steps: Pick<Step, "tool" | "status">[]): string {
	const step =
		steps[
			lastIndex(
				steps,
				(s) => s.status === "requested" || s.status === "running",
			)
		];
	return step ? stepLabel(step) : "Thinking";
}

/**
 * Whether a chat line is new rather than replayed: decided the first time the line is seen, from
 * whether the stream's replay had settled by then, and kept after that.
 */
export function seenLive(
	seen: Map<string, boolean>,
	key: string,
	settled: boolean,
): boolean {
	if (!seen.has(key)) seen.set(key, settled);
	return seen.get(key) ?? false;
}

/** The core's notice when its output guard holds a message back (core/src/guard.rs). */
export const WITHHELD = "This message was withheld by the output guard.";

/** Your chats in groups by when they last moved: today, yesterday, then earlier; newest first. */
export function chatGroups(
	chats: Conversation[],
	now = new Date(),
): { label: "Today" | "Yesterday" | "Earlier"; chats: Conversation[] }[] {
	const today = new Date(now).setHours(0, 0, 0, 0);
	const yesterday = today - 86_400_000;
	const sorted = [...chats].sort((a, b) =>
		b.updated_at.localeCompare(a.updated_at),
	);
	const at = (c: Conversation) => Date.parse(c.updated_at);
	return [
		{ label: "Today" as const, chats: sorted.filter((c) => at(c) >= today) },
		{
			label: "Yesterday" as const,
			chats: sorted.filter((c) => at(c) >= yesterday && at(c) < today),
		},
		{
			label: "Earlier" as const,
			chats: sorted.filter((c) => at(c) < yesterday),
		},
	].filter((g) => g.chats.length > 0);
}

/** One stretch of the chat: a line, or the steps your agent took between two lines. */
export type Moment =
	| { kind: "line"; key: string; line: Line }
	| { kind: "steps"; key: string; steps: Step[] };

/**
 * Lines and steps in the order they happened, steps run together into one stretch so they read
 * as one beat under the words they belong to. Both are keyed by their event's place in the log.
 */
export function timeline(view: Pick<View, "lines" | "steps">): Moment[] {
	const all = [
		...view.lines.map((line) => ({ at: Number(line.key), line })),
		...view.steps.map((step) => ({ at: Number(step.key), step })),
	].sort((a, b) => a.at - b.at);
	const out: Moment[] = [];
	for (const item of all) {
		const last = out.at(-1);
		if ("line" in item)
			out.push({ kind: "line", key: item.line.key, line: item.line });
		else if (last?.kind === "steps") last.steps.push(item.step);
		else out.push({ kind: "steps", key: item.step.key, steps: [item.step] });
	}
	return out;
}
