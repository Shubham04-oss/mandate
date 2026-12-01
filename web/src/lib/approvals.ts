import { agentName, describeApproval, host } from "#/lib/activity.ts";
import type { Approval, RunMode, Schedule } from "#/lib/api/index.ts";
import type { Clock } from "#/lib/preferences.ts";
import { runModeLabel, whenText } from "#/lib/schedules.ts";

/** The tabs on the Approvals page. */
export type ApprovalTab = "waiting" | "decided" | "mine";

/** The tab an arrow key moves to, wrapping round; null for any other key. */
export function arrowTab<T>(tabs: T[], current: T, key: string): T | null {
	const step = key === "ArrowRight" ? 1 : key === "ArrowLeft" ? -1 : 0;
	if (!step) return null;
	return tabs[(tabs.indexOf(current) + step + tabs.length) % tabs.length];
}

/** The asks a tab lists: everything waiting, what was decided, or what you asked for, newest first. */
export function inTab(
	tab: ApprovalTab,
	waiting: Approval[],
	decided: Approval[],
	me: string,
): Approval[] {
	const newest = (list: Approval[]) =>
		[...list].sort((a, b) => b.requested_at.localeCompare(a.requested_at));
	if (tab === "waiting") return newest(waiting);
	if (tab === "decided") return newest(decided);
	return newest(
		[...waiting, ...decided].filter((a) => a.requested_by.id === me),
	);
}

/** How long an ask still waits, as the list says it: "45 min left", "2 h left", or "Ended". */
export function timeLeft(expiresAt: string, now = Date.now()): string {
	const min = Math.ceil((Date.parse(expiresAt) - now) / 60_000);
	if (min <= 0) return "Ended";
	if (min < 60) return `${min} min left`;
	return `${Math.floor(min / 60)} h left`;
}

/** Tools that only open a page and read it, though the core calls a page off its allowlist "external". */
const pageReads = new Set(["web.read_page", "web.session.open"]);

/** What saying yes would let happen, in a line, by the tool's effect as the core reports it. */
export function effectLine(a: Approval): string {
	if (pageReads.has(a.tool))
		// a page's address can carry data to its site, so the approver still checks it
		return `Opens ${host(a.args) ?? "a web page"} and reads it. Its address can carry data to that site, so check the page.`;
	switch (a.effect) {
		case "read":
			// a read asks only for a site off the allowlist, and its address can carry data to that site
			return `Opens a page outside the allowed sites with ${a.requested_by.name}'s access. The address can send data to that site, so check the page.`;
		case "write":
			return "Changes something on a site or in an app.";
		case "external":
			return "Sends something outside your organization.";
		case "delete":
			return "Deletes something. It can't be undone from here.";
		default:
			return "A tool the core no longer describes.";
	}
}

/** What Approve and Deny each lead to, so the choice is plain before it's made; `mine` when the viewer asked. */
export function choiceLines(
	a: Approval,
	mine: boolean,
): { approve: string; deny: string } {
	const agent = agentName(a.agent);
	return {
		approve: `${agent} goes ahead once: ${describeApproval(a).toLowerCase()}.`,
		deny: mine
			? "Nothing happens."
			: `Nothing happens, and ${a.requested_by.name} is told you said no.`,
	};
}

/** What the decider is told once their choice holds. */
export function decidedLine(a: Approval, approved: boolean): string {
	return approved
		? `Approved. ${agentName(a.agent)} will carry on.`
		: "Denied.";
}

/** How a decided ask ended, in a few words. */
export function outcome(a: Approval): string {
	if (a.state === "approved" || a.state === "used")
		return a.decided_by ? `Approved by ${a.decided_by.name}` : "Approved";
	if (a.state === "denied")
		return a.decided_by ? `Denied by ${a.decided_by.name}` : "Denied";
	if (a.state === "expired") return "No one decided in time";
	return "Waiting";
}

/** A value as plain text: strings as they are, anything else as the core sent it. */
const shown = (v: unknown) =>
	typeof v === "string"
		? v
		: typeof v === "object"
			? JSON.stringify(v)
			: String(v);

const isWhen = (v: unknown): v is Schedule["when"] => {
	if (typeof v !== "object" || v === null) return false;
	const w = v as Record<string, unknown>;
	return (
		typeof w.at === "string" ||
		(typeof w.cron === "string" && typeof w.timezone === "string")
	);
};

/** A schedule's fields under the names and words Settings uses; null for any other key. */
function scheduleRow(
	key: string,
	v: unknown,
	clock: Clock,
	now: Date,
): [string, string] | null {
	switch (key) {
		case "title":
			return ["Title", shown(v)];
		case "when":
			return ["When", isWhen(v) ? whenText(v, clock, now) : shown(v)];
		case "run_mode":
			return [
				"May do",
				typeof v === "string" && Object.hasOwn(runModeLabel, v)
					? runModeLabel[v as RunMode]
					: shown(v),
			];
		case "prompt":
			return ["Task", shown(v)];
		case "schedule":
			return ["Schedule", shown(v)];
		default:
			return null;
	}
}

const scheduleOrder = ["Title", "When", "May do", "Task", "Schedule"];

const isRecord = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

// A line break inside a name or value would draw a line that looks like another field.
const oneLine = (s: string) =>
	s.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, " ↵ ");

/** A form's fields as "name: value", one per line, so an approver reads exactly what is sent. */
const fieldLines = (fields: Record<string, unknown>) =>
	Object.entries(fields)
		.map(([k, v]) => `${oneLine(k)}: ${oneLine(shown(v))}`)
		.join("\n");

/**
 * An ask's arguments as label and value rows: the page first, without its scheme; a schedule in
 * Settings' words; anything else as the core sent it.
 */
export function approvalRows(
	a: Pick<Approval, "tool" | "args">,
	clock: Clock = "system",
	now = new Date(),
): [string, string][] {
	if (a.tool === "schedule.create" || a.tool === "schedule.cancel") {
		// the core defaults a missing mode to read_only (core/src/tools/schedule.rs)
		const args =
			a.tool === "schedule.create" && !("run_mode" in a.args)
				? { ...a.args, run_mode: "read_only" }
				: a.args;
		const rank = (k: string) => {
			const i = scheduleOrder.indexOf(k);
			return i === -1 ? scheduleOrder.length : i;
		};
		return Object.entries(args)
			.map(
				([k, v]): [string, string] =>
					scheduleRow(k, v, clock, now) ?? [k, shown(v)],
			)
			.sort(([x], [y]) => rank(x) - rank(y));
	}
	// A page reads better as help.acme.com/upgrade than with its scheme in front.
	const page = (v: unknown) =>
		typeof v === "string" ? v.replace(/^https?:\/\//, "") : shown(v);
	const rows = Object.entries(a.args).map(([k, v]): [string, string] =>
		k === "url"
			? ["Page", page(v)]
			: a.tool === "web.submit_form" && k === "fields" && isRecord(v)
				? ["Fields", fieldLines(v)]
				: [k, shown(v)],
	);
	return rows.sort(([x], [y]) => (x === "Page" ? -1 : y === "Page" ? 1 : 0));
}
