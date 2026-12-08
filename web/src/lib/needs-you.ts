import { agentName, describeApproval, phrase } from "#/lib/activity.ts";
import type {
	Approval,
	InboxCount,
	InboxItem,
	InboxTab,
	InboxType,
	MemberRequest,
	TeamDigest,
} from "#/lib/api/index.ts";
import { type WaitingRow, waitingRows } from "#/lib/pending.ts";
import { held, isOpen, nameOf } from "#/lib/requests.ts";

/** The type chips; none chosen is All. */
export type NeedsYouType =
	| "approvals"
	| "questions"
	| "handoffs"
	| "runs"
	| "grants";
/** What waits on the person themself, what's only for their information, and what settled. */
export type NeedsYouTab = "you" | "fyi" | "done";
/**
 * `view` rather than `tab`, which the app frame keeps for the side panel's tabs. `open` is the
 * approval a channel card's link names (`/approvals/{id}`), or with `type: "questions"` the
 * question an email names (`/requests/{id}`).
 */
export type NeedsYouSearch = {
	type?: NeedsYouType;
	view?: "fyi" | "done";
	open?: string;
};

/** Each chip's type in the core's inbox. */
export const inboxType: Record<NeedsYouType, InboxType> = {
	approvals: "approval",
	questions: "question",
	handoffs: "handoff",
	runs: "run_failed",
	grants: "grant_ending",
};
export const inboxTab: Record<NeedsYouTab, InboxTab> = {
	you: "needs_you",
	fyi: "fyi",
	done: "done",
};

/** The chip an inbox item falls under; none for a type the page doesn't know yet. */
export const chipOf = (type: InboxType): NeedsYouType | undefined =>
	(Object.keys(inboxType) as NeedsYouType[]).find((c) => inboxType[c] === type);

const types = Object.keys(inboxType) as NeedsYouType[];

// the core's ids: letters, digits, `-` and `_` (a UUID for an approval)
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The page's address: a known type chip and tab; anything else opens the whole list. */
export function readNeedsYouSearch(
	search: Record<string, unknown>,
): NeedsYouSearch {
	const type = types.find((t) => t === search.type);
	const open = typeof search.open === "string" ? search.open : "";
	const view =
		search.view === "fyi" || search.view === "done" ? search.view : undefined;
	return {
		...(type ? { type } : {}),
		...(view ? { view } : {}),
		...(ID.test(open) ? { open } : {}),
	};
}

/** The item's own id: the approval's, request's, browser task's, run's or grant's. */
export const sourceOf = (item: InboxItem) =>
	item.id.slice(item.id.indexOf(":") + 1);

/** The badges per tab, from `/v1/inbox/count`; none while it couldn't be loaded. */
export const tabCounts = (
	count: InboxCount | null,
): Record<NeedsYouTab, number> => ({
	you: count?.needs_you ?? 0,
	fyi: count?.fyi ?? 0,
	done: count?.done ?? 0,
});

/**
 * The waiting approval an item names, from the ones the app frame already holds: the core has no
 * one-approval read, and the inbox carries no arguments.
 */
export const approvalOf = (
	item: InboxItem,
	approvals: Approval[],
): Approval | null =>
	item.type === "approval"
		? (approvals.find((a) => a.id === sourceOf(item)) ?? null)
		: null;

/** Where an item is handled, from the core's link, parsed into the app's own pages only. */
export type Target =
	| { to: "conversation"; id: string }
	| { to: "request"; id: string }
	| { to: "browser"; id: string }
	| { to: "team"; id: string }
	| { to: "activity" }
	| { to: "tools" };

const targets: [RegExp, (id: string) => Target][] = [
	[/^\/agent\/([^/?#]+)$/, (id) => ({ to: "conversation", id })],
	[/^\/requests\/([^/?#]+)$/, (id) => ({ to: "request", id })],
	[/^\/browser\/([^/?#]+)$/, (id) => ({ to: "browser", id })],
	[/^\/teams\/([^/?#]+)$/, (id) => ({ to: "team", id })],
];

/** The agent thread a held reply's link names (`/agent-threads/{id}`), which has no page of its own. */
export function threadOf(link: string | null): string | null {
	const id = link?.match(/^\/agent-threads\/([^/?#]+)$/)?.[1];
	return id && ID.test(id) ? id : null;
}

export function targetOf(link: string | null): Target | null {
	if (link === "/activity") return { to: "activity" };
	if (link === "/?settings=tools") return { to: "tools" };
	for (const [re, make] of targets) {
		const id = link?.match(re)?.[1];
		if (id && ID.test(id)) return make(id);
	}
	// an approval's link comes back to this page; anything else unknown links nowhere
	return null;
}

/** How a settled item ended, as the core names it. */
const settledWords: Record<string, string> = {
	approved: "Approved",
	denied: "Denied",
	used: "Approved and done",
	expired: "Expired",
	answered: "Answered",
	declined: "Declined",
	confirmed: "Confirmed",
	released: "Sent",
	done: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
	later_run_started: "A later run started",
	schedule_removed: "Schedule removed",
};

export function settledLine(item: InboxItem): string {
	const r = item.resolution;
	if (!r) return "";
	const how = settledWords[r.how] ?? "Settled";
	return r.by ? `${how} by ${r.by.name}` : how;
}

/** A row's words: what it's for, who it's from, and how it stands. */
export function rowLine(
	item: InboxItem,
	approval: Approval | null = null,
): {
	title: string;
	who: string;
	status: string;
	/** Null when it has no deadline, or has settled. */
	expires_at: string | null;
} {
	const by = [item.agent?.name, item.team?.name].filter(Boolean).join(" · ");
	// a settled item says how it ended in whatever tab the core lists it
	const status =
		item.tab === "done" || item.resolution
			? settledLine(item)
			: item.tab === "fyi" && item.type === "approval"
				? "Waiting for an approver"
				: "";
	const expires_at = item.tab === "done" ? null : item.expires_at;
	if (item.type === "approval") {
		const wants = phrase(item.tool ?? "").wants;
		return {
			title: approval ? describeApproval(approval) : wants,
			who: approval
				? `${approval.requested_by.name} · ${agentName(approval.agent)}`
				: by,
			status,
			expires_at,
		};
	}
	if (item.type === "grant_ending")
		return {
			title: `${item.tab === "done" ? "A grant ended" : "A grant ends soon"}: ${phrase(item.tool ?? "").wants}`,
			who: by,
			status,
			expires_at,
		};
	// the core's summary names the raw tool id (web.read_page); say the tool in words instead
	if (item.type === "standing_suggestion")
		return {
			title: `Always allow: ${phrase(item.tool ?? "").wants}`,
			who: by,
			status: status || (item.tab === "fyi" ? "Waiting for an admin" : ""),
			expires_at,
		};
	if (item.type === "admin_access")
		return {
			title: `${item.by?.name ?? "An admin"} opened your chat to read it`,
			who: by,
			status,
			expires_at,
		};
	// the core's summary leads with a raw UTC date
	if (item.type === "team_digest" && item.digest)
		return {
			title: `What ${item.team?.name ?? "your team"} did on ${dayWords(item.digest.day)}`,
			who: by,
			status,
			expires_at,
		};
	return { title: item.summary, who: by, status, expires_at };
}

/** A digest's UTC day as "Monday, December 7". */
export const dayWords = (day: string) =>
	new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
		weekday: "long",
		month: "long",
		day: "numeric",
		timeZone: "UTC",
	});

// as the core words them (core/src/team_digest.rs `summary`)
const digestWords: [keyof Omit<TeamDigest, "day">, string, string][] = [
	["calls_run", "call run", "calls run"],
	["asks_approved", "ask approved", "asks approved"],
	["asks_denied", "ask denied", "asks denied"],
	["asks_expired", "ask expired", "asks expired"],
	["requests_answered", "request answered", "requests answered"],
	["refused", "call refused", "calls refused"],
	["withheld", "message withheld", "messages withheld"],
];

/** A team's day in words, naming only what happened. */
export function digestLine(d: TeamDigest): string {
	const parts = digestWords
		.filter(([k]) => d[k] > 0)
		.map(([k, one, many]) => `${d[k]} ${d[k] === 1 ? one : many}`);
	return parts.length ? `${parts.join(", ")}.` : "A quiet day: nothing ran.";
}

/**
 * An opened question as a row of the Pending page, so its detail and action are today's: one asked
 * of you, or one your agent asked a teammate (`me` is the signed-in person).
 */
export function questionRow(r: MemberRequest, me: string): WaitingRow | null {
	const { you, agent } =
		r.to.id === me
			? waitingRows({ pending: [], inbox: [r], sent: null })
			: waitingRows({
					pending:
						r.state === "waiting" || r.state === "working"
							? [
									{
										id: r.id,
										kind: "member_request",
										state: r.state,
										created_at: r.created_at,
										expires_at: r.expires_at,
									},
								]
							: [],
					inbox: null,
					sent: [r],
				});
	return you[0] ?? agent[0] ?? null;
}

/**
 * A question a link names, as the core's inbox would list it (core/src/api/inbox.rs `questions`):
 * so one the panel's first page doesn't hold (your agent's, settled, or further down) still opens
 * in a row of its own (ORY-279).
 */
export function linkedQuestion(r: MemberRequest, me: string): InboxItem {
	const askedMe = r.to.id === me;
	const auto = r.answer?.path === "auto";
	const tab: InboxTab =
		askedMe && (r.state === "waiting" || held(r))
			? "needs_you"
			: isOpen(r.state) || (askedMe && r.state === "answered" && auto)
				? "fyi"
				: "done";
	const summary =
		tab === "needs_you"
			? held(r)
				? "Your agent drafted an answer for you to review"
				: // the person can read this one, so its row says what was asked
					r.question
			: tab === "fyi"
				? askedMe
					? auto
						? "Your agent answered a teammate's question"
						: "Your agent is drafting an answer"
					: "Your agent asked a teammate a question"
				: askedMe
					? "A question to you"
					: "A question your agent asked";
	return {
		id: `question:${r.id}`,
		type: "question",
		tab,
		created_at: r.created_at,
		expires_at: r.expires_at,
		agent: { id: r.agent.id, name: nameOf(r.agent, "An agent") },
		owner: { id: r.from.id, name: nameOf(r.from) },
		team: null,
		summary,
		tool: null,
		grant: null,
		link: `/requests/${r.id}`,
		resolution: isOpen(r.state)
			? null
			: {
					how: r.state,
					// only an answer has someone who settled it: the asked member
					by:
						r.state === "answered" && r.answer
							? { id: r.to.id, name: nameOf(r.to) }
							: null,
					at: null,
				},
	};
}
