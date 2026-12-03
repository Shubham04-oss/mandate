import type { Activity, Approval } from "#/lib/api/index.ts";
import { appName } from "#/lib/apps.ts";
import { actionWords, composioApp } from "#/lib/grants.ts";
import { type Clock, formatTime, formatWhen } from "#/lib/preferences.ts";
import { runStateWords } from "#/lib/run-state.ts";
import { lower, toolWords } from "#/lib/tool-words.ts";

/** How a tool reads in a sentence, for what happened and for what was only tried. */
const phrases: Record<
	string,
	{ did: string; tried: string; asked: string; wants: string }
> = {
	"slack.reply": {
		did: "replied in Slack",
		tried: "tried to reply in Slack",
		asked: "asked to reply in Slack",
		wants: "Reply in Slack",
	},
	"web.read_page": {
		did: "read a page",
		tried: "tried to read a page",
		asked: "asked to read a page",
		wants: "Read a page",
	},
	"web.submit_form": {
		did: "submitted a form",
		tried: "tried to submit a form",
		asked: "asked to submit a form",
		wants: "Submit a form",
	},
};

/**
 * A Composio action by its app and action, e.g. "Gmail: Send email".
 * ponytail: an app we don't curate shows its slug capitalised; these pages don't load the apps.
 */
function composioTitle(tool: string): string | null {
	const app = composioApp(tool);
	if (!app || tool === `composio.${app}`) return null;
	return `${appName(app)}: ${actionWords(tool)}`;
}

export const phrase = (tool: string) => {
	const w = toolWords[tool];
	if (phrases[tool]) return phrases[tool];
	if (w)
		return {
			did: lower(w.done),
			tried: `tried to ${lower(w.title)}`,
			asked: `asked to ${lower(w.title)}`,
			wants: w.title,
		};
	const app = composioTitle(tool);
	const name = app ?? tool;
	return {
		did: `used ${name}`,
		tried: `tried to use ${name}`,
		asked: `asked to use ${name}`,
		wants: app ?? `Use ${tool}`,
	};
};

/** An agent's name, or a plain one when the core only has its id (an unnamed or deleted agent). */
export function agentName(a: Activity["agent"]): string {
	if (a.name !== a.id) return a.name;
	return a.kind === "personal" ? "Personal agent" : "An agent";
}

/** How an ask ended, as a row's detail and mark. */
const asked: Record<
	NonNullable<Activity["outcome"]> | "unknown",
	{ detail: string; kind: ActivityRow["kind"] }
> = {
	approved: { detail: "Approved", kind: "approved" },
	denied: { detail: "Denied", kind: "refused" },
	expired: { detail: "Expired before anyone decided", kind: "refused" },
	pending: { detail: runStateWords["waiting-you"], kind: "waiting" },
	// recorded before outcomes were: it may have ended long ago, so it must not look pending
	unknown: { detail: "Asked for approval", kind: "asked" },
};

export type ActivityRow = {
	id: string;
	kind:
		| "done"
		| "refused"
		| "approved"
		| "waiting"
		| "waiting-others"
		| "asked";
	title: string;
	detail: string;
	when: string;
};

/** One activity entry as a row on Home's "Recent" panel, its time in the person's chosen format. */
/** What started an unattended run's call, for its row. */
const startedBy = {
	schedule: "Started by a schedule",
	trigger: "Started by a trigger",
};

export function activityRow(
	a: Activity,
	clock: Clock = "system",
	now = new Date(),
	/** The viewer's member id, so their own approval reads "You approved". */
	me?: string,
): ActivityRow {
	const row = baseRow(a, clock, now, me);
	const origin = a.started_by ? startedBy[a.started_by] : null;
	return origin
		? { ...row, detail: row.detail ? `${row.detail} · ${origin}` : origin }
		: row;
}

function baseRow(
	a: Activity,
	clock: Clock,
	now: Date,
	me?: string,
): ActivityRow {
	const p = phrase(a.tool);
	const name = agentName(a.agent);
	// the time today, the date before that, as Activity shows it
	const when = formatWhen(a.at, clock, now);
	// The output guard held a reply back (core/src/guard.rs): not a tool the agent tried.
	if (a.tool === "guard.output") {
		return {
			id: a.id,
			kind: "refused",
			title:
				a.reason === "guard_error"
					? "A reply was withheld: the safety check didn't answer"
					: "A reply was withheld by the safety check",
			detail: `From ${name} to ${a.member.name}`,
			when,
		};
	}
	if (a.decision === "refuse") {
		return {
			id: a.id,
			kind: "refused",
			title: `${name} ${p.tried}`,
			detail: a.reason ?? "Policy refused it",
			when,
		};
	}
	if (a.decision === "ask") {
		const ended = asked[a.outcome ?? "unknown"];
		// ponytail: Activity doesn't say who may decide; an ask for someone else waits on others
		const others = a.outcome === "pending" && me && a.member.id !== me;
		return {
			id: a.id,
			title: `${name} ${p.asked}`,
			...(others
				? {
						kind: "waiting-others" as const,
						detail: runStateWords["waiting-others"],
					}
				: ended),
			when,
		};
	}
	// A run that spent an approval says who gave it.
	return {
		id: a.id,
		kind: a.approved_by ? "approved" : "done",
		title: `${name} ${p.did}`,
		detail: a.approved_by
			? a.approved_by.id === me
				? "You approved"
				: `Approved by ${a.approved_by.name}`
			: a.member.id === me
				? "For you"
				: `For ${a.member.name}`,
		when,
	};
}

/** One row of the feed: an ask and the run it allowed, folded together, or one step on its own. */
export type FeedEntry = {
	/** Its newest step's id. */
	id: string;
	/** The step the row tells: the run when there is one, otherwise the newest step. */
	main: Activity;
	/** Every step folded in, newest first. */
	steps: Activity[];
};

// An approval lasts an hour (core/src/store.rs APPROVAL_TTL), so its run follows its ask within one.
const ASK_WINDOW_MS = 60 * 60 * 1000;

/** Whether `ask`, which names no approval, is the one that let `e`'s approved run happen. */
function allowed(e: FeedEntry, ask: Activity): boolean {
	const run = e.main;
	const gap = Date.parse(run.at) - Date.parse(ask.at);
	return (
		run.decision === "run" &&
		!!run.approved_by &&
		!e.steps.some((s) => s.decision === "ask") &&
		run.agent.id === ask.agent.id &&
		run.tool === ask.tool &&
		run.member.id === ask.member.id &&
		gap >= 0 &&
		gap <= ASK_WINDOW_MS
	);
}

/**
 * One row per ask: every step naming the same approval folds into one, and an ask from before
 * asks named their approval folds into the approved run of the same agent, tool and person that
 * followed it within the hour. Expects the core's order, newest first.
 */
export function foldActivity(items: Activity[]): FeedEntry[] {
	const feed: FeedEntry[] = [];
	const byApproval = new Map<string, FeedEntry>();
	for (const a of items) {
		let into = a.approval_id ? byApproval.get(a.approval_id) : undefined;
		if (!into && !a.approval_id && a.decision === "ask") {
			// the closest run after it: the oldest of the newer entries that match
			for (let i = feed.length - 1; i >= 0 && !into; i--)
				if (allowed(feed[i], a)) into = feed[i];
		}
		if (into) {
			into.steps.push(a);
			if (a.decision === "run" && into.main.decision !== "run") into.main = a;
			continue;
		}
		const e: FeedEntry = { id: a.id, main: a, steps: [a] };
		feed.push(e);
		if (a.approval_id) byApproval.set(a.approval_id, e);
	}
	return feed;
}

/** Every step as its own row, for "Show every step". */
export const everyStep = (items: Activity[]): FeedEntry[] =>
	items.map((a) => ({ id: a.id, main: a, steps: [a] }));

/** How a feed row ended, as the outcome filter sorts it. */
export type FeedOutcome = "done" | "needs-you" | "denied" | "other";

export function feedOutcome(e: FeedEntry): FeedOutcome {
	const a = e.main;
	if (a.decision === "run") return "done";
	// a refusal, and a reply the safety check withheld
	if (a.decision === "refuse") return "denied";
	switch (a.outcome) {
		// approved, its run not on this page
		case "approved":
			return "done";
		case "pending":
			return "needs-you";
		case "denied":
		case "expired":
			return "denied";
		default:
			return "other";
	}
}

export type FeedRow = ActivityRow & {
	/** The conversation it happened in, when the core says the viewer can open it. */
	conversationId?: string;
	/** Otherwise the approval it asked for. */
	approvalId?: string;
};

/** A feed row: what happened and how it ended, with only the time, as the day heads its group. */
export function feedRow(
	e: FeedEntry,
	me: string,
	clock: Clock = "system",
	now = new Date(),
): FeedRow {
	const row = activityRow(e.main, clock, now, me);
	const conversationId =
		e.steps.find((s) => s.conversation)?.conversation ?? undefined;
	const approvalId = conversationId
		? undefined
		: e.steps.find((s) => s.approval_id)?.approval_id;
	return {
		...row,
		id: e.id,
		when: formatTime(e.main.at, clock),
		conversationId,
		approvalId,
	};
}

/** Rows under a day: "Today", "Yesterday", then the date. */
export type FeedDay = { key: string; label: string; entries: FeedEntry[] };

export function groupByDay(entries: FeedEntry[], now = new Date()): FeedDay[] {
	const yesterday = new Date(now);
	yesterday.setDate(now.getDate() - 1);
	const days: FeedDay[] = [];
	for (const e of entries) {
		const at = new Date(e.main.at);
		const key = at.toDateString();
		let day = days.at(-1);
		if (day?.key !== key) {
			const label =
				key === now.toDateString()
					? "Today"
					: key === yesterday.toDateString()
						? "Yesterday"
						: at.toLocaleDateString([], {
								weekday: "short",
								day: "numeric",
								month: "short",
								...(at.getFullYear() === now.getFullYear()
									? {}
									: { year: "numeric" }),
							});
			day = { key, label, entries: [] };
			days.push(day);
		}
		day.entries.push(e);
	}
	return days;
}

/** The feed's filters, as kept in the address. */
export type ActivitySearch = {
	agent?: string;
	outcome?: Exclude<FeedOutcome, "other">;
	person?: string;
	/** Show every step instead of one row per ask. */
	steps?: true;
};

const outcomes: ActivitySearch["outcome"][] = ["done", "needs-you", "denied"];
// an id from the address, only ever compared with the core's ids
const id = (v: unknown) =>
	typeof v === "string" && v.length > 0 && v.length <= 128 ? v : undefined;

export function readActivitySearch(
	search: Record<string, unknown>,
): ActivitySearch {
	const out: ActivitySearch = {};
	const agent = id(search.agent);
	const person = id(search.person);
	if (agent) out.agent = agent;
	if (outcomes.includes(search.outcome as ActivitySearch["outcome"]))
		out.outcome = search.outcome as ActivitySearch["outcome"];
	if (person) out.person = person;
	if (search.steps === true) out.steps = true;
	return out;
}

export function filterFeed(
	entries: FeedEntry[],
	f: Omit<ActivitySearch, "steps">,
): FeedEntry[] {
	return entries.filter(
		(e) =>
			(!f.agent || e.main.agent.id === f.agent) &&
			(!f.outcome || feedOutcome(e) === f.outcome) &&
			(!f.person || e.main.member.id === f.person),
	);
}

/** Each agent in the feed once, in order of appearance, for the agent filter. */
export const feedAgents = (entries: FeedEntry[]): Activity["agent"][] => [
	...new Map(entries.map((e) => [e.main.agent.id, e.main.agent])).values(),
];

/** Each person the feed's calls were for, once, for the person filter. */
export const feedPeople = (entries: FeedEntry[]): Activity["member"][] => [
	...new Map(entries.map((e) => [e.main.member.id, e.main.member])).values(),
];

/** How many actions agents carried out today, refusals left out. */
export function handledToday(items: Activity[], now = new Date()): number {
	const day = now.toDateString();
	// Only runs did something: an approved ask is followed by its own run, a denied one did nothing.
	return items.filter(
		(a) => a.decision === "run" && new Date(a.at).toDateString() === day,
	).length;
}

/** The host an approval's URL points at, when it has one. */
export const host = (args: Record<string, unknown>) => {
	try {
		return typeof args.url === "string" ? new URL(args.url).host : null;
	} catch {
		return null;
	}
};

/** A short line for a waiting approval, e.g. "Submit a form on help.acme.com". */
export function describeApproval(a: Approval): string {
	if (a.tool === "slack.reply" && typeof a.args.channel === "string")
		return `Reply in ${a.args.channel}`;
	const where = host(a.args);
	const wants = phrase(a.tool).wants;
	return where ? `${wants} on ${where}` : wants;
}
