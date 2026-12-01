import {
	agentName,
	feedOutcome,
	foldActivity,
	phrase,
} from "#/lib/activity.ts";
import type {
	Activity,
	Conversation,
	ConversationState,
} from "#/lib/api/index.ts";
import { type Step, thinkingLabel } from "#/lib/conversation.ts";
import type { HomeScope } from "#/lib/preferences.ts";

/** Me is what agents did for you; Whole org is everything the core shows an owner or admin. */
export const inScope = (items: Activity[], scope: HomeScope, me: string) =>
	scope === "org" ? items : items.filter((a) => a.member.id === me);

export type DayCounts = { actions: number; asks: number; refused: number };

/** Today's audit rows by decision: runs, asks for an OK, and refusals (a withheld reply among them). */
export function todayCounts(items: Activity[], now = new Date()): DayCounts {
	const day = now.toDateString();
	const counts = { actions: 0, asks: 0, refused: 0 };
	for (const a of items) {
		if (new Date(a.at).toDateString() !== day) continue;
		if (a.decision === "run") counts.actions++;
		else if (a.decision === "ask") counts.asks++;
		else counts.refused++;
	}
	return counts;
}

/** "Good morning, Ada": the first name only, or none when the core has no name. */
export function greeting(name: string, now = new Date()): string {
	const h = now.getHours();
	const part = h < 12 ? "morning" : h < 17 ? "afternoon" : "evening";
	const first = name.trim().split(/\s+/)[0];
	return first ? `Good ${part}, ${first}` : `Good ${part}`;
}

/** Asks across the org still waiting for someone's OK, one per ask. */
export const orgWaiting = (items: Activity[]) =>
	foldActivity(items).filter((e) => feedOutcome(e) === "needs-you").length;

const times = (n: number) =>
	n === 1 ? "once" : n === 2 ? "twice" : `${n} times`;
const plural = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

/** Tools whose runs read best counted ("read 3 pages"); any other is "did it N times". */
const counted: Record<string, [verb: string, one: string, many: string]> = {
	"web.read_page": ["read", "page", "pages"],
	"web.submit_form": ["submitted", "form", "forms"],
	"web.search": ["ran", "search", "searches"],
	"composio.gmail.send_email": ["sent", "email", "emails"],
};

/** What an agent did with one tool, and how many of those runs you approved. */
function didClause(tool: string, n: number, mine: number): string {
	const c = counted[tool];
	const did = c
		? `${c[0]} ${plural(n, c[1], c[2])}`
		: `${phrase(tool).did} ${times(n)}`;
	if (mine === 0) return did;
	if (mine < n) return `${did} (${mine} you approved)`;
	return c
		? `${did} you approved`
		: `${did} (you approved ${n > 1 ? "them" : "it"})`;
}

/** "a", "a and b", "a, b, and c". */
function joined(parts: string[]): string {
	if (parts.length < 3) return parts.join(" and ");
	return `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
}

type Tally = {
	label: string;
	entries: number;
	done: Map<string, { n: number; mine: number }>;
	approved: number;
	asked: number;
	waiting: number;
	denied: number;
	expired: number;
	refused: number;
	withheld: number;
};

/** An agent as the summary names it: never by its id, and whose it is when it isn't yours. */
function agentInSentence(a: Activity["agent"], me: string): string {
	const name = agentName(a);
	const other =
		a.kind === "personal" && a.owner && a.owner.id !== me ? a.owner.name : null;
	return other ? `${name} (${other}'s agent)` : name;
}

function sentence(t: Tally): string {
	const parts = [...t.done].map(([tool, d]) => didClause(tool, d.n, d.mine));
	if (t.approved)
		parts.push(`had ${plural(t.approved, "ask", "asks")} approved`);
	if (t.asked) parts.push(`asked for an OK ${times(t.asked)}`);
	if (t.waiting)
		parts.push(`is waiting for ${plural(t.waiting, "approval", "approvals")}`);
	if (t.denied) parts.push(`was denied ${times(t.denied)}`);
	if (t.expired) parts.push(`had ${plural(t.expired, "ask", "asks")} expire`);
	if (t.refused) parts.push(`was refused ${times(t.refused)}`);
	if (t.withheld)
		parts.push(`had ${plural(t.withheld, "reply", "replies")} withheld`);
	return `${t.label} ${joined(parts)}.`;
}

// More than this many agents and the rest are one line; Activity has every row.
const MAX_AGENTS = 3;

/**
 * "While you were away": what each agent did since `since` (the start of today on a first visit),
 * one sentence per agent, busiest first, from the folded feed and with no model call. Null when
 * nothing happened. Expects the core's order, newest first.
 */
export function awaySummary(
	items: Activity[],
	{ since, me, now }: { since: string | null; me: string; now: Date },
): string | null {
	const start = since
		? Date.parse(since)
		: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const tallies = new Map<string, Tally>();
	for (const e of foldActivity(items)) {
		const a = e.main;
		const t = Date.parse(a.at);
		if (!(t > start && t <= now.getTime())) continue;
		let tally = tallies.get(a.agent.id);
		if (!tally) {
			tally = {
				label: agentInSentence(a.agent, me),
				entries: 0,
				done: new Map(),
				approved: 0,
				asked: 0,
				waiting: 0,
				denied: 0,
				expired: 0,
				refused: 0,
				withheld: 0,
			};
			tallies.set(a.agent.id, tally);
		}
		tally.entries++;
		if (a.decision === "run") {
			const d = tally.done.get(a.tool) ?? { n: 0, mine: 0 };
			d.n++;
			if (a.approved_by?.id === me) d.mine++;
			tally.done.set(a.tool, d);
		} else if (a.decision === "refuse") {
			// the output guard held a reply back (core/src/guard.rs): not a tool the agent tried
			if (a.tool === "guard.output") tally.withheld++;
			else tally.refused++;
		} else if (a.outcome === "pending") tally.waiting++;
		else if (a.outcome === "denied") tally.denied++;
		else if (a.outcome === "expired") tally.expired++;
		// approved, its run not on this page
		else if (a.outcome === "approved") tally.approved++;
		else tally.asked++;
	}
	if (tallies.size === 0) return null;
	// busiest first; a tie keeps the order they were last active in
	const ranked = [...tallies.values()].sort((a, b) => b.entries - a.entries);
	const told = ranked.slice(0, MAX_AGENTS).map(sentence);
	const rest = ranked.slice(MAX_AGENTS);
	if (rest.length) {
		const more = rest.reduce((sum, t) => sum + t.entries, 0);
		told.push(
			`${plural(rest.length, "other agent", "other agents")} did ${plural(more, "more thing", "more things")}.`,
		);
	}
	return told.join(" ");
}

const running = (c: Conversation) =>
	c.state === "working" || c.state === "waiting";
// A chat the list calls idle but that moved this recently may still be running: its stream says.
const RECENT_MS = 5 * 60_000;
// The core allows five streams a person; the chat page may hold one more.
const MAX_WATCHED = 3;

/** The chats Working now listens to: running ones first, then any touched in the last few minutes. */
export function workingCandidates(
	list: Conversation[],
	now = Date.now(),
): Conversation[] {
	return list
		.filter(
			(c) =>
				!c.archived &&
				c.state !== "failed" &&
				(running(c) || now - Date.parse(c.updated_at) < RECENT_MS),
		)
		.sort(
			(a, b) =>
				Number(running(b)) - Number(running(a)) ||
				Date.parse(b.updated_at) - Date.parse(a.updated_at),
		)
		.slice(0, MAX_WATCHED);
}

/** What a running chat is doing, in the chat's own words. */
export function stepWords(
	state: ConversationState,
	steps: Pick<Step, "tool" | "status">[],
): string {
	return state === "waiting" ? "Waiting for your OK" : thinkingLabel(steps);
}

/**
 * When the turn under way began, in ms. A first turn began with the chat. The core sends no time
 * for a later one, so it counts from when Home first saw it (`seenAt`), or the list's last update.
 * ponytail: a later turn that was already running when Home opened reads shorter than it is.
 */
export function turnStart(
	c: Pick<Conversation, "created_at" | "updated_at">,
	yourMessages: number,
	seenAt?: number,
): number {
	if (yourMessages <= 1) return Date.parse(c.created_at);
	return seenAt ?? Date.parse(c.updated_at);
}

/** "42 s", "3 min", "1 h 5 min". */
export function elapsed(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s} s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m} min`;
	const h = Math.floor(m / 60);
	return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}
