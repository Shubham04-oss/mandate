import {
	ApiError,
	type MemberRequest,
	type PendingItem,
} from "#/lib/api/index.ts";
import { nameOf, waitsOnMe } from "#/lib/requests.ts";

/** Where a row's one action goes: a page to open, or cancelling the ask. */
export type WaitingAction =
	| { to: "browser"; session: string }
	| { to: "request"; request: string }
	| { to: "conversation"; conversation: string }
	| { to: "cancel"; id: string };

/** One thing that's waiting, as the Pending page lists it. */
export type WaitingRow = {
	id: string;
	kind: "Browser" | "Request";
	title: string;
	/** Who asked, whom your agent asked, or the site; empty when the core didn't say. */
	who: string;
	/** The same person or site, bare, for the action's label; empty when unknown. */
	name: string;
	/** Where it stands, when the group's heading doesn't already say it. */
	status: string;
	expires_at: string;
	action: WaitingAction;
};

type Handoff = PendingItem & { session: string };

/**
 * Browser handoffs the person can take over. The core names the session only to its opener, and
 * the rest of the list is the person's own asks, which wait on others, not on them.
 */
export const handoffs = (items: PendingItem[]): Handoff[] =>
	items.filter(
		(i): i is Handoff => i.kind === "tool_task" && Boolean(i.session),
	);

const soonest = (a: WaitingRow, b: WaitingRow) =>
	Date.parse(a.expires_at) - Date.parse(b.expires_at);

/**
 * Everything waiting, in two groups: on you (a browser to take over, a question to answer) and on
 * your agent (a draft it's writing for you, the questions it asked teammates). Your own asks come
 * from the core's pending list, which says what's still open; the sent box only gives their words.
 */
export function waitingRows({
	pending,
	inbox,
	sent,
}: {
	pending: PendingItem[];
	/** Asked of you, or null when they couldn't be loaded. */
	inbox: MemberRequest[] | null;
	sent: MemberRequest[] | null;
}): { you: WaitingRow[]; agent: WaitingRow[] } {
	const you: WaitingRow[] = handoffs(pending).map((h) => ({
		id: h.id,
		kind: "Browser",
		title: "Your agent handed you the browser",
		who: h.host || "A site",
		name: h.host || "a site",
		status: "",
		expires_at: h.expires_at,
		action: { to: "browser", session: h.session },
	}));
	const agent: WaitingRow[] = [];
	for (const r of inbox ?? []) {
		const row = {
			id: r.id,
			kind: "Request" as const,
			title: r.question,
			who: `${nameOf(r.from)} asks`,
			name: nameOf(r.from),
			expires_at: r.expires_at,
		};
		// a draft held for you waits on you, not on your agent
		if (waitsOnMe(r))
			you.push({
				...row,
				status: r.state === "working" ? "Your agent's draft waits for you" : "",
				action: { to: "request", request: r.id },
			});
		else if (r.state === "working")
			agent.push({
				...row,
				status: "Your agent is drafting",
				action: r.conversation
					? { to: "conversation", conversation: r.conversation }
					: { to: "request", request: r.id },
			});
	}
	const words = new Map((sent ?? []).map((r) => [r.id, r]));
	for (const p of pending) {
		if (p.kind !== "member_request") continue;
		const r = words.get(p.id);
		agent.push({
			id: p.id,
			kind: "Request",
			title: r?.question ?? "A question your agent asked",
			who: r ? `To ${nameOf(r.to)}` : "",
			name: r ? nameOf(r.to) : "",
			status:
				p.state === "working"
					? `${r ? `${nameOf(r.to)}'s` : "Their"} agent is drafting`
					: "Waiting for an answer",
			expires_at: p.expires_at,
			action: { to: "cancel", id: p.id },
		});
	}
	return { you: you.sort(soonest), agent: agent.sort(soonest) };
}

const fallback = "Something went wrong. Try again.";

/** Why cancelling an ask didn't happen, in plain words. */
export function cancelError(e: unknown): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 409)
		return "It was already answered, declined or ended, so there's nothing to cancel.";
	if (e.status === 404) return "This request is no longer here.";
	return e.message || fallback;
}
