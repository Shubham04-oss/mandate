import { type FeedEntry, feedOutcome } from "#/lib/activity.ts";
import { type NeedsYouType, readNeedsYouSearch } from "#/lib/needs-you.ts";

/**
 * The right panel beside any page (ORY-246): what needs you and what your agents did, one toggle
 * apart. It lives in the address, so a link, a reload and Back keep it.
 */
export type Side = "needs" | "activity";

export type SideSearch = {
	side?: Side;
	/** Needs you narrowed to a type, from a link (an email's or a card's). */
	type?: NeedsYouType;
	/** The item a link names: an approval, or a question with `type: "questions"`. */
	open?: string;
};

export function readSideSearch(search: Record<string, unknown>): SideSearch {
	const side =
		search.side === "needs" || search.side === "activity"
			? search.side
			: undefined;
	if (!side) return {};
	const { type, open } = readNeedsYouSearch(search);
	return {
		side,
		...(side === "needs" && type ? { type } : {}),
		...(side === "needs" && open ? { open } : {}),
	};
}

/** Opens Needs you in the panel over the page you're on, at an item a link names. */
export const toNeedsYou =
	(at: { type?: NeedsYouType; open?: string } = {}) =>
	<T extends object>(prev: T) => ({
		...prev,
		side: "needs" as const,
		type: at.type,
		open: at.open,
	});

/** Opens Activity in the panel over the page you're on. */
export const toActivity = <T extends object>(prev: T) => ({
	...prev,
	side: "activity" as const,
	type: undefined,
	open: undefined,
});

/** Activity's filters: plain words above the feed, each shown only when something matches it. */
export type FeedFilter = "all" | "attention" | "tools" | "approvals";

export const feedFilters: { key: FeedFilter; label: string }[] = [
	{ key: "all", label: "All" },
	{ key: "attention", label: "Needs attention" },
	{ key: "tools", label: "Tools" },
	{ key: "approvals", label: "Approvals" },
];

const asked = (e: FeedEntry) =>
	!!e.main.approved_by || e.steps.some((s) => s.decision === "ask");

/** A refusal, a failure, a withheld reply, or an ask that waits on you. */
export const warns = (e: FeedEntry) =>
	!!e.main.failed || ["denied", "needs-you"].includes(feedOutcome(e));

export function feedMatches(e: FeedEntry, f: FeedFilter): boolean {
	if (f === "attention") return warns(e);
	if (f === "approvals") return asked(e);
	// a tool the agent used, or tried, on its own: not a withheld reply or a team bot's change
	if (f === "tools")
		return (
			!asked(e) &&
			e.main.tool !== "guard.output" &&
			(e.main.decision === "run" || e.main.decision === "refuse")
		);
	return true;
}

/** Whether a row's words hold the search, ignoring case. */
export const rowMatches = (row: { title: string; detail: string }, q: string) =>
	`${row.title}\n${row.detail}`.toLowerCase().includes(q.trim().toLowerCase());

/** A plain run on its own: one that can fold in with its neighbours. */
const plainRun = (e: FeedEntry) =>
	e.main.decision === "run" && !e.main.failed && !e.main.approved_by;

/**
 * Consecutive plain runs by one agent with one tool fold into one row; a warning or an ask never
 * folds. Expects one day's entries, newest first.
 */
export function foldRuns(entries: FeedEntry[]): FeedEntry[][] {
	const rows: FeedEntry[][] = [];
	for (const e of entries) {
		const last = rows.at(-1);
		const prev = last?.[0];
		if (
			last &&
			prev &&
			plainRun(prev) &&
			plainRun(e) &&
			prev.main.agent.id === e.main.agent.id &&
			prev.main.tool === e.main.tool
		)
			last.push(e);
		else rows.push([e]);
	}
	return rows;
}
