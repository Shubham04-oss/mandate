import { describe, expect, it } from "vitest";
import type { MemberRequest } from "./api/index.ts";
import {
	held,
	nameOf,
	needsAnswer,
	ordered,
	requestMark,
	requestStatus,
	shownRequest,
	withLinked,
} from "./requests.ts";

const req = (over: Partial<MemberRequest> = {}): MemberRequest => ({
	id: "req_1",
	state: "waiting",
	from: { id: "mem_priya", name: "Priya" },
	to: { id: "mem_ada", name: "Ada" },
	agent: { id: "agt_priya", name: "Priya's agent" },
	question: "Is the deck final?",
	created_at: "2026-11-30T09:00:00Z",
	expires_at: "2026-12-01T09:00:00Z",
	...over,
});

describe("requests between teammates", () => {
	it("marks gold only what waits on you, and your agent's draft as under way", () => {
		expect(requestMark(req(), "inbox")).toBe("needs-you");
		expect(requestMark(req(), "sent")).toBe("working");
		expect(requestMark(req({ state: "working" }), "inbox")).toBe("working");
		expect(requestMark(req({ state: "answered" }), "inbox")).toBe("done");
		expect(requestMark(req({ state: "declined" }), "sent")).toBe("failed");
	});

	it("says where it stands from the side of whoever looks", () => {
		expect(requestStatus(req(), "inbox")).toBe("Needs your answer");
		expect(requestStatus(req(), "sent")).toBe("Waiting for Ada");
		expect(requestStatus(req({ state: "working" }), "sent")).toBe(
			"Ada's agent is drafting",
		);
		expect(requestStatus(req({ state: "expired" }), "sent")).toBe(
			"No answer in time",
		);
	});

	it("puts open requests first, newest first, and counts only those waiting on you", () => {
		const old = req({ id: "a", created_at: "2026-11-29T09:00:00Z" });
		const done = req({
			id: "b",
			state: "answered",
			created_at: "2026-11-30T10:00:00Z",
		});
		const fresh = req({ id: "c", created_at: "2026-11-30T09:30:00Z" });
		const drafting = req({ id: "d", state: "working" });
		expect(ordered([old, done, fresh]).map((r) => r.id)).toEqual([
			"c",
			"a",
			"b",
		]);
		expect(needsAnswer([old, done, fresh, drafting])).toBe(2);
	});

	it("names a removed member plainly rather than by an empty name", () => {
		expect(nameOf({ name: null })).toBe("A teammate");
		expect(nameOf({ name: "  " }, "your teammate")).toBe("your teammate");
	});
});

describe("a draft held for the asked member (ORY-212)", () => {
	const draft = { text: "Friday.", audience: "asker" as const };

	it("waits on them, gold, and counts as theirs to act on", () => {
		const r = req({ state: "working", draft });
		expect(held(r)).toBe(true);
		expect(requestMark(r, "inbox")).toBe("needs-you");
		expect(requestStatus(r, "inbox")).toBe("Your agent's draft waits for you");
		expect(needsAnswer([r, req({ state: "working" }), req()])).toBe(2);
	});

	it("holds nothing once settled, or while the agent still drafts", () => {
		expect(held(req({ state: "working" }))).toBe(false);
		expect(held(req({ state: "answered", draft }))).toBe(false);
	});
});

describe("a linked request", () => {
	const a = req({ id: "req_a" });
	const b = req({ id: "req_b" });

	it("never shows another request when the link's isn't in the list", () => {
		expect(shownRequest([a, b], "req_gone", "req_gone")).toBeNull();
		expect(shownRequest([a, b], "req_b", "req_b")).toBe(b);
	});

	it("falls back to the first only when nothing was linked", () => {
		expect(shownRequest([a, b], null)).toBe(a);
		expect(shownRequest([a, b], "req_gone")).toBe(a);
		expect(shownRequest([], null)).toBeNull();
	});

	it("adds an older linked request to the box it belongs in", () => {
		const old = req({ id: "req_old" });
		expect(withLinked([a], [], old, "mem_ada").inbox).toEqual([a, old]);
		expect(withLinked([a], [], old, "mem_priya").sent).toEqual([old]);
		expect(withLinked([a], [], a, "mem_ada")).toEqual({ inbox: [a], sent: [] });
		expect(withLinked([a], null, null, "mem_ada")).toEqual({
			inbox: [a],
			sent: null,
		});
	});
});
