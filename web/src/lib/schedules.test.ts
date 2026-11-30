import { describe, expect, it, vi } from "vitest";
import { creatorNames, whenText } from "./schedules.ts";

const cron = (c: string) => ({ cron: c, timezone: "Asia/Kolkata" });

describe("when a schedule runs, in words", () => {
	it("names the everyday shapes", () => {
		expect(whenText(cron("0 9 * * 1,2,3,4,5"))).toBe(
			"Weekdays at 09:00 (Asia/Kolkata)",
		);
		expect(whenText(cron("30 18 * * *"))).toBe(
			"Every day at 18:30 (Asia/Kolkata)",
		);
		expect(whenText(cron("15 * * * *"))).toBe(
			"Every hour at :15 (Asia/Kolkata)",
		);
		expect(whenText(cron("0 8 * * 1,4"))).toBe(
			"Mon, Thu at 08:00 (Asia/Kolkata)",
		);
	});

	it("shows the cron itself rather than guess at anything rarer", () => {
		expect(whenText(cron("0 9 1 * *"))).toBe("0 9 1 * * (Asia/Kolkata)");
		expect(whenText(cron("*/15 9-17 * * *"))).toBe(
			"*/15 9-17 * * * (Asia/Kolkata)",
		);
	});

	it("says a one-time run is once", () => {
		expect(whenText({ at: "2026-12-02T09:00:00Z" })).toMatch(/^Once, /);
	});
});

describe("whose schedules they are", () => {
	const person = (id: string) => ({ id, name: id.toUpperCase(), email: null });
	const pages: Record<
		string,
		{ items: ReturnType<typeof person>[]; next: string | null }
	> = {
		"": { items: [person("ann"), person("bob")], next: "bob" },
		bob: { items: [person("cy"), person("dee")], next: "dee" },
		dee: { items: [person("eve")], next: null },
	};
	const page = vi.fn((cursor?: string) => Promise.resolve(pages[cursor ?? ""]));

	it("asks nothing when every schedule is the viewer's", async () => {
		page.mockClear();
		expect(await creatorNames(["ann", "ann"], "ann", page)).toEqual(new Map());
		expect(page).not.toHaveBeenCalled();
	});

	it("reads the members list only until it has found everyone", async () => {
		page.mockClear();
		expect(await creatorNames(["ann", "cy", "bob"], "ann", page)).toEqual(
			new Map([
				["bob", "BOB"],
				["cy", "CY"],
			]),
		);
		expect(page.mock.calls).toEqual([[undefined], ["bob"]]);
	});

	it("stops at the last page, leaving out anyone not on it", async () => {
		page.mockClear();
		expect(await creatorNames(["gone"], "ann", page)).toEqual(new Map());
		expect(page).toHaveBeenCalledTimes(3);
	});
});
