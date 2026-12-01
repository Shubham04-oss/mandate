import { agentName, describeApproval } from "#/lib/activity.ts";
import type { Approval, MemberRequest, PendingItem } from "#/lib/api/index.ts";
import { type WaitingRow, waitingRows } from "#/lib/pending.ts";
import { nameOf } from "#/lib/requests.ts";

/** The type chips; none chosen is All. */
export type NeedsYouType = "approvals" | "questions" | "handoffs";
/** What waits on the person themself, and what's only for their information. */
export type NeedsYouTab = "you" | "fyi";
/**
 * `view=fyi` rather than `tab`, which the app frame keeps for the side panel's tabs. `open` is the
 * approval a channel card's link names (`/approvals/{id}`).
 */
export type NeedsYouSearch = {
	type?: NeedsYouType;
	view?: "fyi";
	open?: string;
};

const types: NeedsYouType[] = ["approvals", "questions", "handoffs"];

// the core's ids: letters, digits, `-` and `_` (a UUID for an approval)
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The page's address: a known type chip and the second tab; anything else opens the whole list. */
export function readNeedsYouSearch(
	search: Record<string, unknown>,
): NeedsYouSearch {
	const type = types.find((t) => t === search.type);
	const open = typeof search.open === "string" ? search.open : "";
	return {
		...(type ? { type } : {}),
		...(search.view === "fyi" ? { view: "fyi" as const } : {}),
		...(ID.test(open) ? { open } : {}),
	};
}

/** One row of the page: an approval, or one of the pending page's rows with its request. */
export type NeedsYouItem = { key: string; tab: NeedsYouTab; at: string } & (
	| { type: "approvals"; approval: Approval }
	| {
			type: "questions" | "handoffs";
			row: WaitingRow;
			/** The question's words and asker; null for a handoff, or when the box didn't load. */
			request: MemberRequest | null;
	  }
);

/**
 * Everything waiting, from the three endpoints, newest first and each once (Step C's core
 * `/v1/inbox` replaces this). Approvals you can decide, questions to answer and browsers handed to
 * you need you; your own asks waiting on approvers, drafts your agent is writing and questions it
 * asked teammates are for your information. Which pending items wait on whom is `waitingRows`'s.
 */
export function needsYouItems({
	approvals,
	pending,
	inbox,
	sent,
}: {
	/** Waiting approvals, as the app frame loads them for Home's count. */
	approvals: Approval[];
	pending: PendingItem[];
	/** Asked of you, or null when they couldn't be loaded. */
	inbox: MemberRequest[] | null;
	sent: MemberRequest[] | null;
}): NeedsYouItem[] {
	const { you, agent } = waitingRows({ pending, inbox, sent });
	const asked = new Map(pending.map((p) => [p.id, p.created_at]));
	// the inbox's ids and the sent box's never meet: the core refuses asking yourself
	const words = new Map(
		[...(sent ?? []), ...(inbox ?? [])].map((r) => [r.id, r]),
	);
	const fromRow =
		(tab: NeedsYouTab) =>
		(row: WaitingRow): NeedsYouItem => {
			const type = row.kind === "Browser" ? "handoffs" : "questions";
			const request = type === "questions" ? (words.get(row.id) ?? null) : null;
			return {
				key: `${type}:${row.id}`,
				tab,
				at: asked.get(row.id) ?? request?.created_at ?? row.expires_at,
				type,
				row,
				request,
			};
		};
	const all: NeedsYouItem[] = [
		...approvals
			.filter((a) => a.state === "pending")
			.map(
				(a): NeedsYouItem => ({
					key: `approvals:${a.id}`,
					tab: a.can_decide ? "you" : "fyi",
					at: a.requested_at,
					type: "approvals",
					approval: a,
				}),
			),
		...you.map(fromRow("you")),
		...agent.map(fromRow("fyi")),
	];
	// a repeat in one endpoint's list (a refresh racing a page) shows once, where it first came
	const seen = new Set<string>();
	return all
		.filter((i) => {
			if (seen.has(i.key)) return false;
			seen.add(i.key);
			return true;
		})
		.sort(
			(a, b) =>
				Date.parse(b.at) - Date.parse(a.at) || a.key.localeCompare(b.key),
		);
}

/** A tab's items, narrowed to one type when a chip is on. */
export const inView = (
	items: NeedsYouItem[],
	tab: NeedsYouTab,
	type?: NeedsYouType,
) => items.filter((i) => i.tab === tab && (!type || i.type === type));

export const tabCounts = (
	items: NeedsYouItem[],
): Record<NeedsYouTab, number> => ({
	you: inView(items, "you").length,
	fyi: inView(items, "fyi").length,
});

/** A row's words: what it's for, who asked through which agent, and how it stands. */
export function rowLine(item: NeedsYouItem): {
	title: string;
	who: string;
	status: string;
	expires_at: string;
} {
	if (item.type === "approvals") {
		const a = item.approval;
		return {
			title: describeApproval(a),
			who: `${a.requested_by.name} · ${agentName(a.agent)}`,
			status: a.can_decide ? "" : "Waiting for an approver",
			expires_at: a.expires_at,
		};
	}
	const { row, request: r } = item;
	const who =
		item.type === "handoffs"
			? `Your agent · ${row.who}`
			: row.action.to === "cancel"
				? `Your agent asked ${row.name || "a teammate"}`
				: r
					? `${nameOf(r.from)} · ${nameOf(r.agent, "an agent")}`
					: row.who;
	return {
		title: row.title,
		who,
		status: row.status,
		expires_at: row.expires_at,
	};
}
