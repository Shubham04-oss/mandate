import { agentName, describeApproval } from "#/lib/activity.ts";
import type { Approval } from "#/lib/api/index.ts";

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

/** What saying yes would let happen, in a line, by the tool's effect as the core reports it. */
export function effectLine(a: Approval): string {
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

/** What Approve and Deny each lead to, so the choice is plain before it's made. */
export function choiceLines(a: Approval): { approve: string; deny: string } {
	const agent = agentName(a.agent);
	return {
		approve: `${agent} goes ahead once: ${describeApproval(a).toLowerCase()}.`,
		deny: `Nothing happens, and ${a.requested_by.name} is told you said no.`,
	};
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
