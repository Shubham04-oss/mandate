import { describe, expect, it } from "vitest";
import type { MemberRequest } from "./api/index.ts";
import {
	nameOf,
	needsAnswer,
	ordered,
	requestMark,
	requestStatus,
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
