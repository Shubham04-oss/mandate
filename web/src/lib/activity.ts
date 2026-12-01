import type { Activity, Approval } from "#/lib/api/index.ts";
import { actionWords, composioApp } from "#/lib/grants.ts";
import { type Clock, formatWhen } from "#/lib/preferences.ts";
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
 * ponytail: the app's slug, capitalised, stands in for its name; these pages don't load the apps.
 */
function composioTitle(tool: string): string | null {
	const app = composioApp(tool);
	if (!app || tool === `composio.${app}`) return null;
	return `${app[0].toUpperCase()}${app.slice(1)}: ${actionWords(tool)}`;
}

const phrase = (tool: string) => {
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
	pending: { detail: "Waiting for approval", kind: "waiting" },
	// recorded before outcomes were: it may have ended long ago, so it must not look pending
	unknown: { detail: "Asked for approval", kind: "asked" },
};

export type ActivityRow = {
	id: string;
	kind: "done" | "refused" | "approved" | "waiting" | "asked";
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
): ActivityRow {
	const row = baseRow(a, clock, now);
	const origin = a.started_by ? startedBy[a.started_by] : null;
	return origin
		? { ...row, detail: row.detail ? `${row.detail} · ${origin}` : origin }
		: row;
}

function baseRow(a: Activity, clock: Clock, now: Date): ActivityRow {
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
		return { id: a.id, title: `${name} ${p.asked}`, ...ended, when };
	}
	// A run that spent an approval says who gave it.
	return {
		id: a.id,
		kind: a.approved_by ? "approved" : "done",
		title: `${name} ${p.did}`,
		detail: a.approved_by
			? `Approved by ${a.approved_by.name}`
			: `For ${a.member.name}`,
		when,
	};
}

/** How many actions agents carried out today, refusals left out. */
export function handledToday(items: Activity[], now = new Date()): number {
	const day = now.toDateString();
	// Only runs did something: an approved ask is followed by its own run, a denied one did nothing.
	return items.filter(
		(a) => a.decision === "run" && new Date(a.at).toDateString() === day,
	).length;
}

/** The host an approval's URL points at, when it has one. */
const host = (args: Record<string, unknown>) => {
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
