import { describe, expect, it } from "vitest";
import {
	closeTab,
	openBrowser,
	openDocument,
	readPanelSearch,
	togglePanel,
} from "./panels.ts";

describe("the agent page's panels in the address", () => {
	it("keeps only a known panel, real ids, and a front tab that's open", () => {
		expect(
			readPanelSearch({
				panel: "browser",
				tabs: ["a1", "a1", "../x", 7, "b2"],
				tab: "b2",
			}),
		).toEqual({ panel: "browser", tabs: ["a1", "b2"], tab: "b2" });
		expect(readPanelSearch({ panel: "nope", tab: "zz" })).toEqual({});
	});

	it("opens the browser with new tabs added once, the asked one in front", () => {
		const s = openBrowser({ tabs: ["a"], tab: "a" }, ["b", "a"], "b");
		expect(s).toEqual({ panel: "browser", tabs: ["a", "b"], tab: "b" });
		expect(openBrowser({}, [])).toMatchObject({
			panel: "browser",
			tab: undefined,
		});
	});

	it("closes a tab to its neighbour, and the panel with the last one", () => {
		const s = { panel: "browser" as const, tabs: ["a", "b", "c"], tab: "b" };
		expect(closeTab(s, "b")).toMatchObject({ tabs: ["a", "c"], tab: "c" });
		expect(closeTab(s, "a")).toMatchObject({ tabs: ["b", "c"], tab: "b" });
		expect(closeTab({ panel: "browser", tabs: ["a"], tab: "a" }, "a")).toEqual({
			panel: undefined,
			tab: undefined,
			tabs: undefined,
		});
	});

	it("toggles a panel, keeping the browser's tabs for next time", () => {
		const s = { panel: "browser" as const, tabs: ["a"], tab: "a" };
		expect(togglePanel(s, "browser")).toEqual({
			panel: undefined,
			tabs: ["a"],
			tab: "a",
		});
		expect(togglePanel(s, "apps").panel).toBe("apps");
	});

	it("opens a document by its id, and never a document panel without one", () => {
		const s = openDocument({ panel: "browser", tabs: ["a"], tab: "a" }, "d1");
		expect(s).toEqual({ panel: "document", doc: "d1", tabs: ["a"], tab: "a" });
		expect(readPanelSearch({ panel: "document", doc: "d1" })).toEqual({
			panel: "document",
			doc: "d1",
		});
		expect(readPanelSearch({ panel: "document" })).toEqual({});
		expect(readPanelSearch({ panel: "document", doc: "../x" })).toEqual({});
	});
});
