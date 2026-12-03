import { describe, expect, it } from "vitest";
import type { MemberRequest } from "#/lib/api/index.ts";
import {
	cantSend,
	chatRequests,
	nextSendTo,
	type SendTo,
	teammatesOf,
} from "./threads.ts";

const req = (over: Partial<MemberRequest> & { id: string }): MemberRequest => ({
	state: "waiting",
	from: { id: "me", name: "Shubham" },
	to: { id: "kabir", name: "Kabir" },
	agent: { id: "atlas", name: "Atlas" },
	question: "?",
	created_at: "2026-12-03T10:00:00Z",
	expires_at: "2026-12-04T10:00:00Z",
	...over,
});

describe("teammate threads", () => {
	it("keeps the questions this chat's agent asked since the chat began", () => {
		const sent = [
			req({ id: "a" }),
			req({ id: "b", created_at: "2026-12-01T10:00:00Z" }),
			req({ id: "c", agent: { id: "scout", name: "Scout" } }),
		];
		expect(
			chatRequests(sent, { agent: "atlas", since: "2026-12-02T00:00:00Z" }).map(
				(r) => r.id,
			),
		).toEqual(["a"]);
	});

	it("threads each teammate's questions and answers in order, with their agent's ask that waits on you", () => {
		const mates = teammatesOf(
			[
				req({
					id: "q2",
					question: "Late fee?",
					created_at: "2026-12-03T11:00:00Z",
				}),
				req({
					id: "q1",
					state: "answered",
					question: "Paid?",
					answer: { text: "No", audience: "asker", by: "kabir" },
				}),
				req({
					id: "p1",
					to: { id: "priya", name: "Priya" },
					question: "Lead?",
				}),
			],
			[
				req({
					id: "w1",
					from: { id: "kabir", name: "Kabir" },
					to: { id: "me", name: "Shubham" },
					agent: { id: "tally", name: "Tally" },
					question: "Mention the fee?",
					created_at: "2026-12-03T12:00:00Z",
				}),
				// someone the agent never asked stays out
				req({ id: "w2", from: { id: "meera", name: "Meera" } }),
			],
		);
		expect(mates.map((m) => m.name)).toEqual(["Kabir", "Priya"]);
		expect(mates[0].lines.map((l) => [l.who, l.text])).toEqual([
			["us", "Paid?"],
			["them", "No"],
			["us", "Late fee?"],
			["status", "Waiting for Kabir"],
			["their-agent", "Mention the fee?"],
		]);
		expect(mates[0].agent).toEqual({ id: "tally", name: "Tally" });
		expect(mates[0].waiting?.id).toBe("w1");
		expect(mates[1].waiting).toBeNull();
	});

	it("goes round Auto, the person and their agent", () => {
		const seen: SendTo[] = ["auto"];
		for (let i = 0; i < 3; i++) seen.push(nextSendTo(seen[seen.length - 1]));
		expect(seen).toEqual(["auto", "person", "agent", "auto"]);
	});

	it("sends only an answer to a question that waits on you; never to their agent", () => {
		const [mate] = teammatesOf([req({ id: "q" })], []);
		expect(cantSend("auto", mate)).toMatch(/hasn't asked you/);
		const asking = {
			...mate,
			waiting: req({ id: "w" }),
			agent: { id: "t", name: "Tally" },
		};
		expect(cantSend("auto", asking)).toBeNull();
		expect(cantSend("person", asking)).toBeNull();
		expect(cantSend("agent", asking)).toMatch(/no way to message Tally/);
	});
});
