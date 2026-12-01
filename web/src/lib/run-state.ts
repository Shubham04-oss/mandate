import type { Approval } from "#/lib/api/index.ts";
import { elapsed, type Step, thinkingLabel } from "#/lib/conversation.ts";

/** How a run stands, in the same six words on every surface (chat header, Home, Activity). */
export type RunState =
	| "running"
	| "waiting-you"
	| "waiting-others"
	| "done"
	| "failed"
	| "stopped";

export const runStateWords: Record<RunState, string> = {
	running: "Running",
	"waiting-you": "Waiting for you",
	"waiting-others": "Waiting for others",
	done: "Done",
	failed: "Failed",
	stopped: "Stopped",
};

export type RunStatus = {
	state: RunState;
	label: string;
	/** The current step while running, or why it stopped; null when there's nothing to add. */
	detail: string | null;
	/** How long the turn has run, when the caller knows. */
	elapsed: string | null;
};

/**
 * A conversation's state from the API (or its stream) as a run state. `asks` are the asks the turn
 * holds on, oldest first: the latest decides whether it waits for you or for others.
 */
export function runState(
	state: string | null | undefined,
	opts: {
		steps?: Pick<Step, "tool" | "status">[];
		ms?: number;
		asks?: Pick<Approval, "can_decide">[];
		/** Who it waits for, when the API says. */
		waitingOn?: string | null;
	} = {},
): RunStatus {
	const of = (s: RunState, detail: string | null = null): RunStatus => ({
		state: s,
		label: runStateWords[s],
		detail,
		elapsed: null,
	});
	switch (state) {
		case "working":
			return {
				...of("running", thinkingLabel(opts.steps ?? [])),
				elapsed: opts.ms === undefined ? null : elapsed(opts.ms),
			};
		case "waiting": {
			// ponytail: with no asks to go on (the list, not the stream), it reads as yours, as before
			if (opts.asks?.at(-1)?.can_decide !== false) return of("waiting-you");
			const s = of("waiting-others");
			return opts.waitingOn
				? { ...s, label: `Waiting for ${opts.waitingOn}` }
				: s;
		}
		case "idle":
			return of("done");
		case "failed":
			return of("failed");
		case "expired":
			return of("stopped", "No one gave the OK in time");
		default:
			// a state this page doesn't know claims nothing: not running, not done
			return of("stopped");
	}
}

/** "Running: Reading a web page", "Waiting for you": the label and its detail on one line. */
export const runLine = (s: RunStatus) =>
	s.detail ? `${s.label}: ${s.detail}` : s.label;
