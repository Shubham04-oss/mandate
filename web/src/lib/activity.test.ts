import { describe, expect, it } from "vitest";
import {
	activityRow,
	describeApproval,
	feedAgents,
	feedOutcome,
	feedPeople,
	feedRow,
	filterFeed,
	foldActivity,
	groupByDay,
	handledToday,
	readActivitySearch,
} from "./activity.ts";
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
			detail: "Waiting for you",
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
		// in the app's own spelling, not its slug's
		expect(
			describeApproval(approval("composio.github.create_release", {})),
		).toBe("GitHub: Create release");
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

describe("foldActivity", () => {
	// newest first, as the core sends them
	const at = (m: number) => new Date(2026, 10, 27, 12, m).toISOString();
	const read = (over: Partial<Activity>) =>
		entry({ tool: "web.read_page", ...over });

	it("folds an ask and the run it allowed into one row that says who approved", () => {
		const feed = foldActivity([
			read({ id: "3", at: at(9), approval_id: "apv_1", approved_by: raya }),
			read({ id: "2", at: at(8), decision: "ask", approval_id: "apv_1" }),
			// the conversation's early ask and the gate's own ask name the same approval
			read({
				id: "1",
				at: at(8),
				decision: "ask",
				approval_id: "apv_1",
				outcome: "approved",
			}),
		]);
		expect(feed).toHaveLength(1);
		expect(feed[0].steps.map((s) => s.id)).toEqual(["3", "2", "1"]);
		expect(feedRow(feed[0], "m9")).toMatchObject({
			kind: "approved",
			title: "Ops bot read a page",
			detail: "Approved by Raya",
		});
		expect(feedRow(feed[0], raya.id).detail).toBe("You approved");
		expect(feedOutcome(feed[0])).toBe("done");
	});

	it("shows a denied ask as one row that says denied", () => {
		const feed = foldActivity([
			entry({ id: "2", at: at(5) }),
			read({
				id: "1",
				decision: "ask",
				approval_id: "apv_2",
				outcome: "denied",
			}),
		]);
		expect(feed).toHaveLength(2);
		expect(feedRow(feed[1], "m9")).toMatchObject({
			kind: "refused",
			title: "Ops bot asked to read a page",
			detail: "Denied",
		});
		expect(feedOutcome(feed[1])).toBe("denied");
	});

	it("folds an ask from before asks named their approval into the run that followed it", () => {
		const legacy = (over: Partial<Activity>) =>
			read({ decision: "ask", outcome: null, ...over });
		const feed = foldActivity([
			read({ id: "4", at: at(50), approval_id: "apv_3", approved_by: raya }),
			// another tool, and another agent's: not this run's ask
			legacy({ id: "3", at: at(40), tool: "web.submit_form" }),
			legacy({ id: "2", at: at(30), agent: { ...bot, id: "a2" } }),
			legacy({ id: "1", at: at(20) }),
		]);
		expect(feed.map((e) => e.steps.map((s) => s.id))).toEqual([
			["4", "1"],
			["3"],
			["2"],
		]);
	});

	it("leaves an ask on its own when the run came more than an hour later", () => {
		const feed = foldActivity([
			read({
				id: "2",
				at: new Date(2026, 10, 27, 14, 0).toISOString(),
				approval_id: "apv_4",
				approved_by: raya,
			}),
			read({
				id: "1",
				at: new Date(2026, 10, 27, 12, 0).toISOString(),
				decision: "ask",
				outcome: null,
			}),
		]);
		expect(feed).toHaveLength(2);
	});

	it("never folds a run nobody approved, a refusal or a withheld reply", () => {
		const feed = foldActivity([
			read({ id: "4", at: at(9) }),
			read({ id: "3", at: at(8), decision: "refuse", reason: "no_grant" }),
			entry({
				id: "2",
				at: at(7),
				decision: "refuse",
				tool: "guard.output",
				reason: "guard_blocked",
			}),
			read({ id: "1", at: at(6), decision: "ask", outcome: null }),
		]);
		expect(feed).toHaveLength(4);
		expect(feedRow(feed[2], "m9").title).toBe(
			"A reply was withheld by the safety check",
		);
		expect(feed.map(feedOutcome)).toEqual([
			"done",
			"denied",
			"denied",
			"other",
		]);
	});

	it("keeps the words for Composio actions and asking a teammate", () => {
		const feed = foldActivity([
			entry({
				id: "2",
				tool: "composio.gmail.send_email",
				approval_id: "apv_5",
				approved_by: ada,
			}),
			entry({
				id: "1",
				tool: "composio.gmail.send_email",
				decision: "ask",
				approval_id: "apv_5",
			}),
			entry({ id: "0", tool: "ask_member" }),
		]);
		expect(feed.map((e) => feedRow(e, ada.id).title)).toEqual([
			"Ops bot used Gmail: Send email",
			"Ops bot asked a teammate",
		]);
		expect(feedRow(feed[0], ada.id).detail).toBe("You approved");
	});

	it("says a pending ask needs someone, and a run for you is for you", () => {
		const [ask] = foldActivity([
			read({ decision: "ask", approval_id: "apv_6", outcome: "pending" }),
		]);
		expect(feedOutcome(ask)).toBe("needs-you");
		// someone else's ask waits on others; your own reads as yours, in the run-state words
		expect(feedRow(ask, "m9")).toMatchObject({
			kind: "waiting-others",
			detail: "Waiting for others",
		});
		expect(feedRow(ask, ada.id)).toMatchObject({
			kind: "waiting",
			detail: "Waiting for you",
		});
		const [run] = foldActivity([entry({})]);
		expect(feedRow(run, ada.id).detail).toBe("For you");
		expect(feedRow(run, "m9").detail).toBe("For Ada");
	});
});

describe("feedRow", () => {
	it("opens the conversation any step names, else the approval, else nothing", () => {
		const [both] = foldActivity([
			entry({ id: "2", approval_id: "apv_1", approved_by: raya }),
			entry({
				id: "1",
				decision: "ask",
				approval_id: "apv_1",
				conversation: "cnv_1",
			}),
		]);
		expect(feedRow(both, "m9")).toMatchObject({
			conversationId: "cnv_1",
			approvalId: undefined,
		});
		const [ask] = foldActivity([
			entry({ decision: "ask", approval_id: "apv_2", conversation: null }),
		]);
		expect(feedRow(ask, "m9")).toMatchObject({
			conversationId: undefined,
			approvalId: "apv_2",
		});
		const [run] = foldActivity([entry({})]);
		expect(feedRow(run, "m9")).toMatchObject({
			conversationId: undefined,
			approvalId: undefined,
		});
	});

	it("shows only the time, since the day heads the group", () => {
		const now = new Date(2026, 10, 27, 12, 0);
		const [old] = foldActivity([
			entry({ at: new Date(2026, 10, 20, 9, 5).toISOString() }),
		]);
		expect(feedRow(old, "m9", "24", now).when).toBe("09:05");
	});
});

describe("groupByDay", () => {
	it("heads today and yesterday by name and earlier days by date", () => {
		const now = new Date(2026, 10, 27, 12, 0);
		const feed = foldActivity([
			entry({ id: "4", at: new Date(2026, 10, 27, 9).toISOString() }),
			entry({ id: "3", at: new Date(2026, 10, 27, 8).toISOString() }),
			entry({ id: "2", at: new Date(2026, 10, 26, 23).toISOString() }),
			entry({ id: "1", at: new Date(2026, 10, 20, 8).toISOString() }),
		]);
		const days = groupByDay(feed, now);
		expect(days.map((d) => [d.label, d.entries.map((e) => e.id)])).toEqual([
			["Today", ["4", "3"]],
			["Yesterday", ["2"]],
			[expect.stringMatching(/20/), ["1"]],
		]);
		expect(new Set(days.map((d) => d.key)).size).toBe(3);
	});
});

describe("filterFeed", () => {
	const ops = { ...bot, id: "a2", name: "Ops" };
	const feed = foldActivity([
		entry({ id: "4", member: raya }),
		entry({ id: "3", agent: ops, decision: "refuse" }),
		entry({
			id: "2",
			decision: "ask",
			approval_id: "apv_1",
			outcome: "pending",
		}),
		entry({
			id: "1",
			decision: "ask",
			approval_id: "apv_2",
			outcome: "denied",
		}),
	]);
	const ids = (f: Parameters<typeof filterFeed>[1]) =>
		filterFeed(feed, f).map((e) => e.id);

	it("filters by agent, outcome and person, together", () => {
		expect(ids({})).toEqual(["4", "3", "2", "1"]);
		expect(ids({ agent: "a2" })).toEqual(["3"]);
		expect(ids({ outcome: "done" })).toEqual(["4"]);
		expect(ids({ outcome: "needs-you" })).toEqual(["2"]);
		expect(ids({ outcome: "denied" })).toEqual(["3", "1"]);
		expect(ids({ person: raya.id })).toEqual(["4"]);
		expect(ids({ person: ada.id, outcome: "denied", agent: bot.id })).toEqual([
			"1",
		]);
	});

	it("lists each agent and person once, for the filters' choices", () => {
		expect(feedAgents(feed).map((a) => a.id)).toEqual([bot.id, "a2"]);
		expect(feedPeople(feed).map((p) => p.id)).toEqual([raya.id, ada.id]);
	});
});

describe("readActivitySearch", () => {
	it("keeps the filters it knows and drops the rest", () => {
		expect(
			readActivitySearch({
				agent: "agt_1",
				outcome: "done",
				person: "mem_ada",
				steps: true,
			}),
		).toEqual({
			agent: "agt_1",
			outcome: "done",
			person: "mem_ada",
			steps: true,
		});
		expect(
			readActivitySearch({
				agent: 7,
				outcome: "everything",
				person: "x".repeat(200),
				steps: "yes",
			}),
		).toEqual({});
	});
});
