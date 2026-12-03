import { describe, expect, it } from "vitest";
import { slackOutcome } from "#/lib/slack.ts";
import { browserLine } from "./browser-page.tsx";
import { fitScreen } from "./live-view.tsx";
import { retryDelay } from "./use-live-view.ts";

describe("the live browser view", () => {
	it("fits the remote screen inside its box without stretching it, centred", () => {
		expect(fitScreen({ width: 960, height: 540 })).toEqual({
			scale: 0.5,
			left: 0,
			top: 0,
		});
		// a taller box: as wide as it can be, with room above and below
		expect(fitScreen({ width: 960, height: 740 })).toEqual({
			scale: 0.5,
			left: 0,
			top: 100,
		});
		expect(fitScreen({ width: 0, height: 0 }).scale).toBe(0);
	});

	it("says who's at the wheel", () => {
		expect(browserLine("open", "Atlas")).toBe("Atlas is driving");
		expect(browserLine("human", "Atlas")).toBe("You're in control");
		expect(browserLine("closed", "Atlas")).toBe("This browser has closed");
	});
});

describe("coming back from Slack", () => {
	it("reads each outcome the core redirects with, and nothing else", () => {
		expect(slackOutcome({ installed: "slack" })?.ok).toBe(true);
		expect(slackOutcome({ linked: "slack" })?.text).toBe(
			"Your Slack account is linked.",
		);
		expect(slackOutcome({ error: "team" })).toMatchObject({ ok: false });
		expect(slackOutcome({ error: "something else" })).toBeNull();
		expect(slackOutcome({})).toBeNull();
	});
});

describe("reconnecting the live view", () => {
	it("waits longer after each drop, then stops so a broken stream can't loop", () => {
		expect([1, 2, 3].map(retryDelay)).toEqual([1000, 2000, 4000]);
		expect(retryDelay(4)).toBeNull();
		expect(retryDelay(0)).toBeNull();
	});
});
