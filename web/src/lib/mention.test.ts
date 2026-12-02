import { describe, expect, it } from "vitest";
import type { Agent, DirectoryNode } from "#/lib/api/index.ts";
import {
	insertPick,
	mentionAt,
	outgoing,
	type Pick,
	pickable,
} from "./mention.ts";

describe("mentionAt", () => {
	it("finds the @ being typed, with spaces in the name", () => {
		expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
		expect(mentionAt("hi @pri sh", 10)).toEqual({ start: 3, query: "pri sh" });
	});

	it("ignores an email, a finished word and text past the caret", () => {
		expect(mentionAt("mail ana@x.org", 14)).toBeNull();
		expect(mentionAt("@ana  next", 10)).toBeNull();
		expect(mentionAt("@ ana", 5)).toBeNull();
		expect(mentionAt("say hi @ana", 3)).toBeNull();
		expect(mentionAt(`@${"a".repeat(65)}`, 66)).toBeNull();
	});
});

const bot = (id: string, enabled = true): Agent => ({
	id,
	name: id,
	kind: "team",
	owner: { id: "t1", name: "Support" },
	enabled,
});

describe("pickable", () => {
	const found: DirectoryNode[] = [
		{ kind: "member", id: "m1", name: "Priya Shah" },
		{ kind: "agent", id: "bot-ok", name: "Helpdesk" },
		{ kind: "agent", id: "bot-paused", name: "Pager" },
		{ kind: "agent", id: "bot-other", name: "Ledger" },
		{ kind: "agent", id: "priya-agent", name: "Atlas" },
		{ kind: "team", id: "t1", name: "Support" },
	];

	it("offers people and only the bots the core lists as usable and on", () => {
		const usable: Agent[] = [
			bot("bot-ok"),
			bot("bot-paused", false),
			{ ...bot("mine"), kind: "personal" },
		];
		expect(pickable(found, usable).map((n) => n.id)).toEqual(["m1", "bot-ok"]);
	});

	it("offers no agent before the core's list is known", () => {
		expect(pickable(found, []).map((n) => n.id)).toEqual(["m1"]);
	});
});

describe("insertPick", () => {
	it("replaces the query with the name and puts the caret after it", () => {
		expect(insertPick("hi @pri can you", 3, 7, "Priya Shah")).toEqual({
			text: "hi @Priya Shah can you",
			caret: 15,
		});
	});
});

describe("outgoing", () => {
	const priya: Pick = { kind: "member", id: "m1", name: "Priya Shah" };
	const kenji: Pick = { kind: "member", id: "m2", name: "Kenji" };
	const helpdesk: Pick = { kind: "agent", id: "b1", name: "Helpdesk" };

	it("sends plain words to the composer's own agent or bot", () => {
		expect(outgoing("  summarise this  ", [])).toEqual({
			message: "summarise this",
		});
		expect(outgoing("   ", [])).toBeNull();
	});

	it("asks a picked person through your own agent, by id", () => {
		expect(outgoing("@Priya Shah can you review the deck?", [priya])).toEqual({
			message: "Ask @Priya Shah (member:m1): can you review the deck?",
			own: true,
		});
		expect(
			outgoing("@Priya Shah, @Kenji is the launch on?", [priya, kenji]),
		).toEqual({
			message:
				"Ask @Priya Shah (member:m1) and @Kenji (member:m2): is the launch on?",
			own: true,
		});
	});

	it("chats with a picked bot, without its @", () => {
		expect(outgoing("@Helpdesk reset the queue", [helpdesk])).toEqual({
			message: "reset the queue",
			agent: "b1",
		});
		expect(outgoing("@Helpdesk ping @Kenji", [helpdesk, kenji])).toEqual({
			message: "ping @Kenji (member:m2)",
			agent: "b1",
		});
	});

	it("forgets a pick whose name was deleted, and needs words besides names", () => {
		expect(outgoing("just a note", [priya])).toEqual({
			message: "just a note",
		});
		expect(outgoing("@Priya Shah ", [priya])).toBeNull();
		expect(outgoing("@Helpdesk", [helpdesk])).toBeNull();
	});

	it("drops a deleted shorter pick whose name starts a longer one", () => {
		const ana = { kind: "member" as const, id: "a", name: "Ana" };
		const anaShah = { kind: "member" as const, id: "b", name: "Ana Shah" };
		expect(outgoing("@Ana Shah hi", [ana, anaShah])).toEqual({
			message: "Ask @Ana Shah (member:b): hi",
			own: true,
		});
		const anaBot = { kind: "agent" as const, id: "bot", name: "Ana" };
		expect(outgoing("@Ana Shah hi", [anaBot, anaShah])).toEqual({
			message: "Ask @Ana Shah (member:b): hi",
			own: true,
		});
		expect(outgoing("@Anand hi", [ana])).toEqual({ message: "@Anand hi" });
	});

	it("names a person picked twice once, and keeps $ in names as written", () => {
		expect(outgoing("@Kenji hi", [kenji, kenji])).toEqual({
			message: "Ask @Kenji (member:m2): hi",
			own: true,
		});
		const cash = { kind: "member" as const, id: "c", name: "Ca$& Lee" };
		expect(outgoing("@Ca$& Lee hi", [cash])).toEqual({
			message: "Ask @Ca$& Lee (member:c): hi",
			own: true,
		});
	});
});

describe("mentionAt after a pick", () => {
	it("treats a picked name as finished, not as a new query", () => {
		expect(mentionAt("@Ana Shah tell", 14, ["Ana Shah"])).toBeNull();
		expect(mentionAt("@Ana Shah tell @Ke", 18, ["Ana Shah"])).toEqual({
			start: 15,
			query: "Ke",
		});
		expect(mentionAt("@Anand", 6, ["Ana"])).toEqual({
			start: 0,
			query: "Anand",
		});
	});
});
