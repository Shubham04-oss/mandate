import { describe, expect, it } from "vitest";
import {
	browserIds,
	closeAll,
	closeTab,
	documentIds,
	frontTab,
	openBrowser,
	openDocument,
	parseTab,
	readPanelSearch,
	togglePanel,
} from "./panels.ts";

describe("the tabs beside the chat, in the address", () => {
	it("keeps known panels and well-formed tab keys, each once, and a front tab that's open", () => {
		expect(
			readPanelSearch({
				panel: "browser",
				tabs: ["b:a1", "b:a1", "d:../x", 7, "d:d2", "x:zz"],
				tab: "d:d2",
			}),
		).toEqual({ panel: "browser", tabs: ["b:a1", "d:d2"], tab: "d:d2" });
		expect(readPanelSearch({ panel: "nope", tab: "b:zz" })).toEqual({});
	});

	it("reads an older link: a bare id is a browser, a document panel becomes its tab", () => {
		expect(parseTab("a1")).toEqual({ kind: "browser", id: "a1" });
		expect(readPanelSearch({ panel: "document", doc: "d1" })).toEqual({
			panel: "browser",
			tabs: ["d:d1"],
			tab: "d:d1",
		});
	});

	it("opens browsers and documents as tabs, each once, the asked one in front", () => {
		const a = openBrowser({}, ["s1"]);
		expect(a).toEqual({ panel: "browser", tabs: ["b:s1"], tab: "b:s1" });
		const b = openDocument(a, "d1");
		expect(b).toEqual({
			panel: "browser",
			tabs: ["b:s1", "d:d1"],
			tab: "d:d1",
		});
		// opening it again only brings it forward
		expect(openDocument({ ...b, tab: "b:s1" }, "d1").tabs).toEqual([
			"b:s1",
			"d:d1",
		]);
		expect(frontTab(b)).toEqual({ kind: "document", id: "d1" });
		expect(browserIds(b)).toEqual(["s1"]);
		expect(documentIds(b)).toEqual(["d1"]);
	});

	it("keeps at most ten tabs, dropping the oldest", () => {
		let s = {};
		for (let i = 0; i < 12; i++) s = openDocument(s, `d${i}`);
		expect(readPanelSearch(s as Record<string, unknown>).tabs).toHaveLength(10);
		expect((s as { tabs: string[] }).tabs[0]).toBe("d:d2");
	});

	it("closes a tab to its neighbour, the panel with the last one, and all at once", () => {
		const s = {
			panel: "browser" as const,
			tabs: ["b:a", "d:b", "d:c"],
			tab: "d:b",
		};
		expect(closeTab(s, "d:b")).toMatchObject({
			tabs: ["b:a", "d:c"],
			tab: "d:c",
		});
		expect(closeTab(s, "b:a")).toMatchObject({
			tabs: ["d:b", "d:c"],
			tab: "d:b",
		});
		const none = { panel: undefined, tab: undefined, tabs: undefined };
		expect(
			closeTab({ panel: "browser", tabs: ["d:a"], tab: "d:a" }, "d:a"),
		).toEqual(none);
		expect(closeAll(s)).toEqual(none);
	});

	it("toggles a panel, keeping the tabs for next time", () => {
		const s = { panel: "browser" as const, tabs: ["b:a"], tab: "b:a" };
		expect(togglePanel(s, "browser")).toEqual({
			panel: undefined,
			tabs: ["b:a"],
			tab: "b:a",
		});
		expect(togglePanel(s, "apps").panel).toBe("apps");
		expect(frontTab(togglePanel(s, "apps"))).toBeNull();
	});
});
