import { describe, expect, it } from "vitest";
import type { Approval } from "./api/index.ts";
import {
	arrowTab,
	choiceLines,
	effectLine,
	inTab,
	outcome,
	timeLeft,
} from "./approvals.ts";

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

	it("says what each choice leads to", () => {
		const lines = choiceLines(ask());
		expect(lines.approve).toBe(
			"Support bot goes ahead once: submit a form on help.acme.com.",
		);
		expect(lines.deny).toContain("Priya Shah is told you said no");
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
