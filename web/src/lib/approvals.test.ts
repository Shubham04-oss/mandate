import { describe, expect, it } from "vitest";
import type { Approval } from "./api/index.ts";
import {
	approvalRows,
	arrowTab,
	choiceLines,
	effectLine,
	inTab,
	outcome,
	timeLeft,
} from "./approvals.ts";
import { whenText } from "./schedules.ts";

const ask = (over: Partial<Approval> = {}): Approval => ({
	id: "apv_1",
	agent: {
		id: "agt_1",
		name: "Support bot",
		kind: "team",
		owner: null,
		enabled: true,
	},
	tool: "web.submit_form",
	args: { url: "https://help.acme.com/tickets/1" },
	effect: "write",
	requested_by: { id: "mem_1", name: "Priya Shah", email: null },
	requested_at: "2026-11-27T10:00:00Z",
	expires_at: "2026-11-27T11:00:00Z",
	state: "pending",
	decided_by: null,
	decided_at: null,
	can_decide: true,
	conversation: null,
	...over,
});

describe("the approvals tabs", () => {
	const mine = ask({
		id: "mine",
		requested_by: { id: "me", name: "Me", email: null },
	});
	const old = ask({ id: "old", requested_at: "2026-11-27T09:00:00Z" });
	const done = ask({
		id: "done",
		state: "approved",
		requested_by: { id: "me", name: "Me", email: null },
	});

	it("lists what's waiting and what was decided, newest first", () => {
		expect(
			inTab("waiting", [old, mine], [done], "me").map((a) => a.id),
		).toEqual(["mine", "old"]);
		expect(inTab("decided", [old], [done], "me").map((a) => a.id)).toEqual([
			"done",
		]);
	});

	it("lists only what you asked for under Sent by you, waiting or decided", () => {
		expect(
			inTab("mine", [old, mine], [done], "me")
				.map((a) => a.id)
				.sort(),
		).toEqual(["done", "mine"]);
	});
});

describe("time left on an ask", () => {
	const now = Date.parse("2026-11-27T10:00:00Z");
	it("counts minutes under an hour, whole hours above, and Ended once past", () => {
		expect(timeLeft("2026-11-27T10:44:10Z", now)).toBe("45 min left");
		expect(timeLeft("2026-11-27T12:30:00Z", now)).toBe("2 h left");
		expect(timeLeft("2026-11-27T09:59:00Z", now)).toBe("Ended");
	});
});

describe("what an ask would do", () => {
	it("says it plainly for each effect", () => {
		expect(effectLine(ask({ effect: "read" }))).toContain(
			"Priya Shah's access",
		);
		// a read off the allowlist can carry data out in its address: never "nothing changes"
		expect(effectLine(ask({ effect: "read" }))).toContain(
			"can send data to that site",
		);
		expect(effectLine(ask({ effect: "read" }))).not.toContain(
			"Nothing changes",
		);
		expect(effectLine(ask({ effect: "external" }))).toContain(
			"outside your organization",
		);
		expect(effectLine(ask({ effect: null }))).toContain("no longer describes");
	});

	it("words reading a page as a fetch, not as sending something out", () => {
		// the core marks a page off the read allowlist "external" (core/src/tools/browser.rs)
		for (const tool of ["web.read_page", "web.session.open"]) {
			const line = effectLine(
				ask({
					tool,
					effect: "external",
					args: { url: "https://example.org/" },
				}),
			);
			expect(line).toMatch(/^Opens example\.org and reads it\./);
			expect(line).not.toContain("outside your organization");
			// its address can still carry data to that site, so the warning stays
			expect(line).toContain("can carry data to that site");
		}
		expect(
			effectLine(ask({ tool: "web.read_page", effect: "external", args: {} })),
		).toMatch(/^Opens a web page and reads it\./);
	});

	it("keeps the sends-outside line for actions that send", () => {
		for (const tool of ["web.submit_form", "slack.reply", "gmail.send"])
			expect(effectLine(ask({ tool, effect: "external" }))).toBe(
				"Sends something outside your organization.",
			);
	});

	it("says what each choice leads to", () => {
		const lines = choiceLines(ask(), false);
		expect(lines.approve).toBe(
			"Support bot goes ahead once: submit a form on help.acme.com.",
		);
		expect(lines.deny).toBe(
			"Nothing happens, and Priya Shah is told you said no.",
		);
	});

	it("doesn't tell you about yourself when you asked", () => {
		expect(choiceLines(ask(), true).deny).toBe("Nothing happens.");
	});

	it("says how a decided ask ended", () => {
		expect(
			outcome(
				ask({
					state: "denied",
					decided_by: { id: "x", name: "Ada", email: null },
				}),
			),
		).toBe("Denied by Ada");
		expect(outcome(ask({ state: "expired" }))).toBe("No one decided in time");
	});
});

describe("arrowTab", () => {
	const tabs = ["waiting", "decided", "mine"];

	it("moves with the arrow keys, wrapping round", () => {
		expect(arrowTab(tabs, "waiting", "ArrowRight")).toBe("decided");
		expect(arrowTab(tabs, "mine", "ArrowRight")).toBe("waiting");
		expect(arrowTab(tabs, "waiting", "ArrowLeft")).toBe("mine");
	});

	it("ignores every other key", () => {
		expect(arrowTab(tabs, "waiting", "Enter")).toBeNull();
	});
});

describe("an ask's details", () => {
	const now = new Date("2026-12-01T10:00:00Z");

	it("puts the page first, without its scheme", () => {
		expect(
			approvalRows(
				{
					tool: "web.submit_form",
					args: { note: "hi", url: "https://a.io/x" },
				},
				"24",
				now,
			),
		).toEqual([
			["Page", "a.io/x"],
			["note", "hi"],
		]);
	});

	it("lists a form's fields one per line, never as raw JSON", () => {
		const rows = approvalRows({
			tool: "web.submit_form",
			args: {
				url: "https://httpbin.org/forms/post",
				fields: { size: "small", topping: "cheese", custname: "Claude Test" },
			},
		});
		expect(rows).toEqual([
			["Page", "httpbin.org/forms/post"],
			["Fields", "size: small\ntopping: cheese\ncustname: Claude Test"],
		]);
		expect(rows.flat().join(" ")).not.toMatch(/[{}"]/);
	});

	it("keeps a line break inside a field from reading as another field", () => {
		const rows = approvalRows({
			tool: "web.submit_form",
			args: { fields: { note: "hi\ntopping: bacon", "a\u2028b": "c" } },
		});
		expect(rows).toEqual([["Fields", "note: hi ↵ topping: bacon\na ↵ b: c"]]);
	});

	it("words a schedule as Settings does, never as raw JSON", () => {
		const when = { at: "2026-12-20T09:00:00+05:30" };
		const rows = approvalRows(
			{
				tool: "schedule.create",
				args: {
					when,
					title: "Inbox digest",
					prompt: "Summarise my unread mail",
					run_mode: "writes_ask",
				},
			},
			"24",
			now,
		);
		expect(rows).toEqual([
			["Title", "Inbox digest"],
			["When", whenText(when, "24", now)],
			["May do", "Read, ask before changes"],
			["Task", "Summarise my unread mail"],
		]);
		expect(rows.flat().join(" ")).not.toMatch(/[{}]|run_mode|read_only/);
	});

	it("says a schedule without a mode only reads, as the core defaults it", () => {
		const rows = approvalRows(
			{
				tool: "schedule.create",
				args: {
					title: "Standup",
					prompt: "Post the standup",
					when: { cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" },
				},
			},
			"24",
			now,
		);
		expect(rows).toContainEqual(["When", "Weekdays at 09:00 (Asia/Kolkata)"]);
		expect(rows).toContainEqual(["May do", "Read only"]);
	});

	it("names the schedule a removal is about", () => {
		expect(
			approvalRows({ tool: "schedule.cancel", args: { schedule: "sch_1" } }),
		).toEqual([["Schedule", "sch_1"]]);
	});

	it("shows a shape it can't word as the core sent it", () => {
		const rows = approvalRows({
			tool: "schedule.create",
			args: { title: "X", when: { every: "day" }, run_mode: "sometimes" },
		});
		expect(rows).toContainEqual(["When", '{"every":"day"}']);
		expect(rows).toContainEqual(["May do", "sometimes"]);
	});
});
