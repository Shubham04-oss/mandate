import { describe, expect, it } from "vitest";
import { activityRow, describeApproval, handledToday } from "./activity.ts";
import type { Activity, Agent, Approval, Person } from "./api/index.ts";

const ada: Person = { id: "m1", name: "Ada", email: "ada@x.io" };
const raya: Person = { id: "m2", name: "Raya", email: "raya@x.io" };
const bot: Agent = {
	id: "a1",
	name: "Ops bot",
	kind: "team",
	owner: { id: "t1", name: "Ops" },
	enabled: true,
};
const entry = (over: Partial<Activity>): Activity => ({
	id: "e1",
	at: new Date().toISOString(),
	agent: bot,
	member: ada,
	tool: "slack.reply",
	decision: "run",
	...over,
});

describe("activityRow", () => {
	it("says when a trigger or a schedule started the call", () => {
		expect(activityRow(entry({ started_by: "trigger" })).detail).toBe(
			"For Ada · Started by a trigger",
		);
		expect(
			activityRow(
				entry({
					decision: "refuse",
					reason: "no_grant",
					started_by: "schedule",
				}),
			).detail,
		).toBe("no_grant · Started by a schedule");
		expect(activityRow(entry({ started_by: null })).detail).toBe("For Ada");
	});

	it("describes a run as done, for the member", () => {
		expect(activityRow(entry({}))).toMatchObject({
			kind: "done",
			title: "Ops bot replied in Slack",
			detail: "For Ada",
		});
	});

	it("describes a refusal as an attempt, with the reason", () => {
		expect(
			activityRow(
				entry({
					decision: "refuse",
					tool: "web.submit_form",
					reason: "No forms here",
				}),
			),
		).toMatchObject({
			kind: "refused",
			title: "Ops bot tried to submit a form",
			detail: "No forms here",
		});
		expect(activityRow(entry({ decision: "refuse" })).detail).toBe(
			"Policy refused it",
		);
	});

	it("says how an ask ended, not that it was done", () => {
		const ask = (outcome: Activity["outcome"]) =>
			activityRow(entry({ decision: "ask", tool: "web.submit_form", outcome }));
		expect(ask("denied")).toMatchObject({
			kind: "refused",
			title: "Ops bot asked to submit a form",
			detail: "Denied",
		});
		expect(ask("approved")).toMatchObject({
			kind: "approved",
			detail: "Approved",
		});
		expect(ask("expired")).toMatchObject({ kind: "refused" });
		expect(ask("pending")).toMatchObject({
			kind: "waiting",
			detail: "Waiting for approval",
		});
		// an ask from before outcomes were recorded may have ended long ago: it must not look pending
		expect(ask(null)).toMatchObject({
			kind: "asked",
			detail: "Asked for approval",
		});
	});

	it("shows the time for today and the date before that, as Activity does", () => {
		const now = new Date(2026, 10, 27, 12, 0);
		const at = (d: Date) =>
			activityRow(entry({ at: d.toISOString() }), "24", now).when;
		expect(at(new Date(2026, 10, 27, 9, 5))).toBe("09:05");
		// an ask that expired on 25 Nov read "22:04" on Home, as if it were today
		expect(at(new Date(2026, 10, 25, 22, 4))).not.toContain("22:04");
		expect(at(new Date(2026, 10, 25, 22, 4))).toMatch(/25/);
	});

	it("names who approved a run that needed it", () => {
		expect(activityRow(entry({ approved_by: raya }))).toMatchObject({
			kind: "approved",
			title: "Ops bot replied in Slack",
			detail: "Approved by Raya",
		});
	});

	it("shows a name, not an id, for an agent the core has no name for", () => {
		const unnamed = (kind: Agent["kind"]) =>
			activityRow(
				entry({ agent: { ...bot, id: "op-a616", name: "op-a616", kind } }),
			).title;
		expect(unnamed("personal")).toBe("Personal agent replied in Slack");
		expect(unnamed(null)).toBe("An agent replied in Slack");
	});

	it("reads a Composio action by its app and action, not its id", () => {
		const gmail = (decision: Activity["decision"], action: string) =>
			activityRow(entry({ decision, tool: `composio.gmail.${action}` })).title;
		expect(gmail("run", "fetch_emails")).toBe(
			"Ops bot used Gmail: Fetch emails",
		);
		expect(gmail("refuse", "send_email")).toBe(
			"Ops bot tried to use Gmail: Send email",
		);
		expect(gmail("ask", "send_email")).toBe(
			"Ops bot asked to use Gmail: Send email",
		);
	});

	it("says an agent asked a teammate", () => {
		expect(activityRow(entry({ tool: "ask_member" })).title).toBe(
			"Ops bot asked a teammate",
		);
	});

	it("says a reply the output guard held back was withheld, and why", () => {
		const withheld = (reason: string) =>
			activityRow(entry({ decision: "refuse", tool: "guard.output", reason }));
		expect(withheld("guard_blocked")).toMatchObject({
			kind: "refused",
			title: "A reply was withheld by the safety check",
			detail: "From Ops bot to Ada",
		});
		expect(withheld("guard_error")).toMatchObject({
			kind: "refused",
			title: "A reply was withheld: the safety check didn't answer",
			detail: "From Ops bot to Ada",
		});
	});

	it("falls back to the tool's name for tools it doesn't know", () => {
		expect(activityRow(entry({ tool: "crm.export" })).title).toBe(
			"Ops bot used crm.export",
		);
	});
});

describe("handledToday", () => {
	const now = new Date("2026-11-21T15:00:00");
	it("counts what ran today: an approved action once, a denied or waiting ask not at all", () => {
		const items = [
			entry({ at: "2026-11-21T09:00:00", decision: "run" }),
			// An approved action: its ask, then the run it allowed.
			entry({
				at: "2026-11-21T10:00:00",
				decision: "ask",
				outcome: "approved",
			}),
			entry({ at: "2026-11-21T10:01:00", decision: "run" }),
			entry({ at: "2026-11-21T10:30:00", decision: "ask", outcome: "denied" }),
			entry({ at: "2026-11-21T10:40:00", decision: "ask", outcome: "pending" }),
			entry({ at: "2026-11-21T11:00:00", decision: "refuse" }),
			entry({ at: "2026-11-20T11:00:00", decision: "run" }),
		];
		expect(handledToday(items, now)).toBe(2);
	});
});

describe("describeApproval", () => {
	const approval = (tool: string, args: Record<string, unknown>) =>
		({ tool, args }) as Approval;
	it("names the host or channel", () => {
		expect(
			describeApproval(
				approval("web.submit_form", { url: "https://help.acme.com/t/1" }),
			),
		).toBe("Submit a form on help.acme.com");
		expect(
			describeApproval(approval("slack.reply", { channel: "#deals" })),
		).toBe("Reply in #deals");
	});

	it("copes with a bad or missing URL", () => {
		expect(
			describeApproval(approval("web.read_page", { url: "not a url" })),
		).toBe("Read a page");
	});

	it("names the agent tools the core added, in a sentence and on an ask", () => {
		expect(
			activityRow(entry({ decision: "run", tool: "web.search" })).title,
		).toContain("searched the web");
		expect(describeApproval(approval("memory.forget", {}))).toBe(
			"Forget something",
		);
	});

	it("names a Composio action's app on an ask", () => {
		expect(
			describeApproval(approval("composio.gmail.send_email", { to: "x" })),
		).toBe("Gmail: Send email");
	});

	it("copes with what the core sends as null: a removed tool and a deleted agent", () => {
		const gone: Approval = {
			id: "apv_1",
			agent: { id: "a9", name: "a9", kind: null, owner: null, enabled: false },
			tool: "crm.export",
			args: {},
			effect: null,
			requested_by: { id: "m3", name: "m3", email: null },
			requested_at: "2026-11-25T08:00:00Z",
			expires_at: "2026-11-25T09:00:00Z",
			state: "pending",
			decided_by: null,
			decided_at: null,
			can_decide: false,
			conversation: null,
		};
		expect(describeApproval(gone)).toBeTypeOf("string");
		expect(
			activityRow(entry({ agent: gone.agent, member: gone.requested_by })),
		).toMatchObject({ title: "An agent replied in Slack" });
	});
});
