import { describe, expect, it } from "vitest";
import type { ToolApp } from "./api/index.ts";
import { actionsLabel, appName, appTiles, curatedApps } from "./apps.ts";

const app = (slug: string, over: Partial<ToolApp> = {}): ToolApp => ({
	slug,
	name: slug[0].toUpperCase() + slug.slice(1),
	logo: null,
	description: `${slug}: the vendor's own marketing text`,
	actions: 10,
	connectable: true,
	state: null,
	...over,
});

const composio = app("composio", { name: "Composio" });

describe("the curated apps", () => {
	it("is a short list of distinct apps, each in our own words", () => {
		expect(curatedApps.length).toBeGreaterThanOrEqual(15);
		expect(curatedApps.length).toBeLessThanOrEqual(25);
		const slugs = curatedApps.map((a) => a.slug);
		expect(new Set(slugs).size).toBe(slugs.length);
		for (const a of curatedApps) {
			expect(a.about.length).toBeGreaterThan(0);
			// one line on a tile in the three-column grid
			expect(a.about.length).toBeLessThanOrEqual(26);
		}
		expect(slugs).not.toContain("composio");
	});
});

describe("the app tiles", () => {
	it("opens on the curated list in its own order, whatever order Composio sends", () => {
		const items = [app("slack"), app("twitter"), composio, app("gmail")];
		const tiles = appTiles({ enabled: [], items }, false);
		expect(tiles.map((t) => t.slug)).toEqual(curatedApps.map((a) => a.slug));
		const gmail = tiles.find((t) => t.slug === "gmail");
		expect(gmail).toMatchObject({
			name: "Gmail",
			about: curatedApps.find((a) => a.slug === "gmail")?.about,
			actions: 10,
		});
	});

	it("shows a curated app the page didn't carry, its action count unknown", () => {
		const tiles = appTiles({ enabled: [], items: [] }, false);
		const linear = tiles.find((t) => t.slug === "linear");
		expect(linear).toMatchObject({ actions: null, state: null });
	});

	it("leads with the org's own apps, once each, without their vendor text", () => {
		const on = { mode: "org", connected: true } as const;
		const tiles = appTiles(
			{
				enabled: [app("twitter", { state: on }), app("notion", { state: on })],
				items: [app("notion", { state: null })],
			},
			false,
		);
		expect(tiles.slice(0, 2).map((t) => t.slug)).toEqual(["twitter", "notion"]);
		expect(tiles.filter((t) => t.slug === "notion")).toHaveLength(1);
		expect(tiles[0]).toMatchObject({ name: "Twitter", about: null, state: on });
		expect(tiles[1].state).toEqual(on);
	});

	it("never shows Composio itself, enabled or found", () => {
		const on = { mode: "member", connected: false } as const;
		const shown = [
			...appTiles({ enabled: [{ ...composio, state: on }], items: [] }, false),
			...appTiles({ enabled: [], items: [composio] }, true),
		];
		expect(shown.map((t) => t.slug)).not.toContain("composio");
	});

	it("searches past the curated list, showing a found app without its vendor text", () => {
		const tiles = appTiles(
			{ enabled: [], items: [app("twitter"), app("gmail"), composio] },
			true,
		);
		expect(tiles.map((t) => t.slug)).toEqual(["twitter", "gmail"]);
		expect(tiles[0]).toMatchObject({ name: "Twitter", about: null });
		expect(tiles[1].about).toBe(
			curatedApps.find((a) => a.slug === "gmail")?.about,
		);
	});
});

describe("an app's name", () => {
	it("is ours for an app we curate, and the slug capitalised for the rest", () => {
		expect(appName("github")).toBe("GitHub");
		expect(appName("googledrive")).toBe("Google Drive");
		expect(appName("acmecrm")).toBe("Acmecrm");
	});
});

describe("an app's action count", () => {
	it("says the count, and where to find the actions when the page didn't carry it", () => {
		expect(actionsLabel(12)).toBe("12 actions");
		expect(actionsLabel(1)).toBe("1 action");
		expect(actionsLabel(0)).toBe("0 actions");
		expect(actionsLabel(null)).toBe("See actions");
	});
});
