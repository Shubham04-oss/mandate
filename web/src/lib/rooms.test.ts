import { describe, expect, it } from "vitest";
import { ApiError, type Message } from "#/lib/api/index.ts";
import {
	askAbout,
	dayLabel,
	notServed,
	threadItems,
	withoutAbout,
} from "#/lib/rooms.ts";

const now = new Date(2026, 11, 3, 15, 0);
const at = (day: number, hh: number) =>
	new Date(2026, 11, day, hh, 0).toISOString();
const msg = (
	id: string,
	author: string,
	created_at: string,
	kind: Message["author"]["kind"] = "member",
): Message => ({
	id,
	author: { kind, id: author, name: author },
	text: id,
	created_at,
});

describe("a thread's days", () => {
	it("names today and yesterday, and dates the rest", () => {
		expect(dayLabel(at(3, 9), now)).toBe("Today");
		expect(dayLabel(at(2, 9), now)).toBe("Yesterday");
		expect(dayLabel(at(1, 9), now)).not.toMatch(/Today|Yesterday/);
	});

	it("puts a divider before each day and joins one author's run", () => {
		const items = threadItems(
			[
				msg("a", "ann", at(2, 9)),
				msg("b", "ann", at(3, 9)),
				msg("c", "ann", at(3, 10)),
				// the same id as an agent is someone else
				msg("d", "ann", at(3, 10), "agent"),
				msg("e", "bob", at(3, 11)),
			],
			now,
		);
		expect(
			items.map((i) =>
				i.kind === "day" ? i.label : `${i.message.id}${i.continued ? "+" : ""}`,
			),
		).toEqual(["Yesterday", "a", "Today", "b", "c+", "d", "e"]);
	});
});

describe("rooms not served yet", () => {
	it("is a 404 from the core, nothing else", () => {
		expect(notServed(new ApiError("not_found", "Not found.", 404))).toBe(true);
		expect(notServed(new ApiError("internal", "Oops.", 500))).toBe(false);
		expect(notServed(new Error("boom"))).toBe(false);
	});
});

it("asks Atlas with where the question came from", () => {
	expect(askAbout("  What shipped? ", "#launch")).toBe(
		"What shipped?\n\nAbout #launch",
	);
});

describe("what you asked Atlas, as you see it", () => {
	it("drops the About line askAbout adds, and only that", () => {
		expect(withoutAbout(askAbout("What shipped?", "#launch"), "#launch")).toBe(
			"What shipped?",
		);
		expect(withoutAbout("About #launch", "#launch")).toBe("About #launch");
		expect(withoutAbout(askAbout("Hi", "#a"), "#b")).toBe("Hi\n\nAbout #a");
	});
});
