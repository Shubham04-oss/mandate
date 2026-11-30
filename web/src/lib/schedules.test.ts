import { describe, expect, it } from "vitest";
import { whenText } from "./schedules.ts";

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
