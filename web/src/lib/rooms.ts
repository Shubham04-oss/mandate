/**
 * A room's or a DM's thread as the page draws it (ORY-238): day dividers, and a run of messages
 * from one author collapsed under their first.
 */
import { ApiError, type Message } from "#/lib/api/index.ts";

export type ThreadItem =
	| { kind: "day"; key: string; label: string }
	| { kind: "message"; message: Message; continued: boolean };

/** A day's divider: Today, Yesterday, else the date. */
export function dayLabel(iso: string, now = new Date()): string {
	const at = new Date(iso);
	const yesterday = new Date(now);
	yesterday.setDate(now.getDate() - 1);
	if (at.toDateString() === now.toDateString()) return "Today";
	if (at.toDateString() === yesterday.toDateString()) return "Yesterday";
	return at.toLocaleDateString([], {
		weekday: "short",
		day: "numeric",
		month: "short",
	});
}

/** The thread oldest first, a divider before each day, consecutive messages by one author joined. */
export function threadItems(
	messages: Message[],
	now = new Date(),
): ThreadItem[] {
	const items: ThreadItem[] = [];
	let prev: Message | null = null;
	for (const m of messages) {
		const day = new Date(m.created_at).toDateString();
		const newDay = !prev || new Date(prev.created_at).toDateString() !== day;
		if (newDay)
			items.push({ kind: "day", key: day, label: dayLabel(m.created_at, now) });
		const same =
			!newDay &&
			prev !== null &&
			prev.author.kind === m.author.kind &&
			prev.author.id === m.author.id;
		items.push({ kind: "message", message: m, continued: same });
		prev = m;
	}
	return items;
}

/** The core doesn't serve rooms yet (ORY-236 not deployed): a quiet empty state, not an error. */
export const notServed = (e: unknown) =>
	e instanceof ApiError && e.status === 404;

/** What Atlas is asked from a room or a DM: the question, and where it came from. */
export const askAbout = (question: string, about: string) =>
	`${question.trim()}\n\nAbout ${about}`;

/** What Atlas offers to start with beside a room or a DM, before anything is asked there. */
export const panelStarters = (kind: "room" | "dm", about: string): string[] =>
	kind === "room"
		? [`Catch me up on ${about}`, "What here is waiting on me?"]
		: [`Catch me up with ${about}`, `What does ${about} need from me?`];

/** Your words as you wrote them, without the "About …" line `askAbout` adds for Atlas. */
export const withoutAbout = (text: string, about: string) => {
	const tail = `\n\nAbout ${about}`;
	return text.endsWith(tail) ? text.slice(0, -tail.length) : text;
};
