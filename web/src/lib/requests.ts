import type { Mark } from "#/components/icons/status-mark.tsx";
import type { MemberRequest, RequestState } from "#/lib/api/index.ts";

export type RequestTab = "inbox" | "sent";

/** The longest answer, in characters: the core's MAX_ANSWER_CHARS (core/src/pending/requests.rs). */
export const MAX_ANSWER = 4000;

export const isOpen = (state: RequestState) =>
	state === "waiting" || state === "working";

/** Someone's name, or a plain stand-in when the core only has their id (a removed member). */
export const nameOf = (n: { name: string | null }, otherwise = "A teammate") =>
	n.name?.trim() ? n.name : otherwise;

/** Open questions first, newest first within each, as the person works down the list. */
export function ordered(items: MemberRequest[]): MemberRequest[] {
	return [...items].sort(
		(a, b) =>
			Number(isOpen(b.state)) - Number(isOpen(a.state)) ||
			b.created_at.localeCompare(a.created_at),
	);
}

/** The row's mark: gold only where the person is the one who has to act. */
export function requestMark(r: MemberRequest, tab: RequestTab): Mark {
	if (isOpen(r.state)) {
		// handed to your agent: it's drafting, you approve the words later
		if (tab === "inbox" && r.state === "waiting") return "needs-you";
		return "working";
	}
	return r.state === "answered" || r.state === "done" ? "done" : "failed";
}

/** How a request stands, in a word or two, from the side of whoever is looking. */
export function requestStatus(r: MemberRequest, tab: RequestTab): string {
	switch (r.state) {
		case "waiting":
			return tab === "inbox"
				? "Needs your answer"
				: `Waiting for ${nameOf(r.to)}`;
		case "working":
			return tab === "inbox"
				? "Your agent is drafting"
				: `${nameOf(r.to)}'s agent is drafting`;
		case "answered":
		case "done":
			return "Answered";
		case "declined":
			return "Declined";
		case "expired":
			return "No answer in time";
		case "cancelled":
			return "Cancelled";
		case "failed":
			return "Couldn't be delivered";
	}
}

/** The questions waiting on the person themself, for the menu's count. */
export const needsAnswer = (inbox: MemberRequest[]) =>
	inbox.filter((r) => r.state === "waiting").length;

/** The boxes with a linked request added when the lists (at most 100 each) don't hold it. */
export function withLinked(
	inbox: MemberRequest[] | null,
	sent: MemberRequest[] | null,
	linked: MemberRequest | null,
	me: string,
): { inbox: MemberRequest[] | null; sent: MemberRequest[] | null } {
	const known = [...(inbox ?? []), ...(sent ?? [])].some(
		(r) => r.id === linked?.id,
	);
	if (!linked || known) return { inbox, sent };
	return linked.from.id === me
		? { inbox, sent: [...(sent ?? []), linked] }
		: { inbox: [...(inbox ?? []), linked], sent };
}

/** The request to show: the picked one, else the first; never another in place of a link's. */
export function shownRequest(
	list: MemberRequest[],
	picked: string | null,
	chosen?: string,
): MemberRequest | null {
	const hit = list.find((r) => r.id === picked);
	if (hit) return hit;
	if (chosen && picked === chosen) return null;
	return list[0] ?? null;
}
