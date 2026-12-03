import { describe, expect, it } from "vitest";
import {
	closeTeam,
	frontView,
	openDocument,
	openedIds,
	openTeam,
	openView,
	type PanelSearch,
	parseTab,
	readPanelSearch,
	setWide,
	tabKey,
	togglePanel,
} from "./panels.ts";

/** What the address keeps: TanStack writes search values as JSON, so `true` comes back as is. */
const roundTrip = (s: PanelSearch) =>
	readPanelSearch(JSON.parse(JSON.stringify(s)) as Record<string, unknown>);

describe("the tools panel in the address", () => {
	it("keeps open, wide, the front view, opened tabs and the teammate, and drops the malformed", () => {
		expect(
			readPanelSearch({
				panel: "tools",
				wide: "true",
				tabs: ["b:a1", "b:a1", "d:../x", 7, "d:d2", "c:0", "x:zz"],
				view: "c:0",
				mate: "mem_1",
			}),
		).toEqual({
			panel: "tools",
			wide: true,
			tabs: ["b:a1", "d:d2"],
			view: "c:0",
			mate: "mem_1",
		});
		expect(
			readPanelSearch({ panel: "nope", wide: true, mate: "../x" }),
		).toEqual({});
	});

	it("comes back the same from the address after each change", () => {
		const steps: PanelSearch[] = [];
		let s: PanelSearch = {};
		s = togglePanel(s);
		steps.push(s);
		s = openView(s, { kind: "browser", id: "s1" });
		steps.push(s);
		s = openTeam(s, "mem_2");
		steps.push(s);
		s = setWide(s, false);
		steps.push(s);
		for (const step of steps) expect(roundTrip(step)).toEqual(roundTrip(step));
		expect(roundTrip(s)).toEqual({
			panel: "tools",
			view: "t",
			tabs: ["b:s1"],
			mate: "mem_2",
		});
	});

	it("still opens older links: the browser panel and a document wide, Apps as the tools", () => {
		expect(parseTab("a1")).toEqual({ kind: "browser", id: "a1" });
		expect(readPanelSearch({ panel: "document", doc: "d1" })).toEqual({
			panel: "tools",
			wide: true,
			tabs: ["d:d1"],
			view: "d:d1",
		});
		expect(
			readPanelSearch({ panel: "browser", tabs: ["b:s1"], view: "b:s1" }),
		).toEqual({ panel: "tools", wide: true, tabs: ["b:s1"], view: "b:s1" });
		expect(readPanelSearch({ panel: "apps" })).toEqual({ panel: "tools" });
		// a browser panel with nothing in front opens the tools at their normal width
		expect(readPanelSearch({ panel: "browser" })).toEqual({ panel: "tools" });
	});

	it("names every kind of view by a key that reads back", () => {
		for (const v of [
			{ kind: "browser", id: "s1" },
			{ kind: "document", id: "d1" },
			{ kind: "team" },
			{ kind: "code", id: "2" },
			{ kind: "agent" },
		] as const)
			expect(parseTab(tabKey(v))).toEqual(v);
	});

	it("opens a view wide in front, keeping only browsers and documents as opened tabs", () => {
		const a = openDocument({}, "d1");
		expect(a).toEqual({
			panel: "tools",
			wide: true,
			view: "d:d1",
			tabs: ["d:d1"],
		});
		const b = openView(a, { kind: "code", id: "0" });
		expect(b.tabs).toEqual(["d:d1"]);
		expect(frontView(b)).toEqual({ kind: "code", id: "0" });
		// opening it again only brings it forward
		expect(openDocument(b, "d1").tabs).toEqual(["d:d1"]);
		expect(
			openedIds(openView(b, { kind: "browser", id: "s1" }), "browser"),
		).toEqual(["s1"]);
	});

	it("closes everything with the panel, and goes back from the threads at normal width", () => {
		const wide = openTeam(openView({}, { kind: "browser", id: "s1" }), "m1");
		expect(togglePanel(wide)).toEqual({
			panel: undefined,
			wide: undefined,
			view: undefined,
			tabs: undefined,
			mate: undefined,
		});
		const back = closeTeam(wide);
		expect(back.wide).toBeUndefined();
		expect(back.view).toBeUndefined();
		expect(back.panel).toBe("tools");
		expect(setWide({}, true)).toEqual({ panel: "tools", wide: true });
	});

	it("opens the agent's settings wide, and closes them when the panel narrows", () => {
		const open = openView(
			{ panel: "tools", tabs: ["b:s1"] },
			{ kind: "agent" },
		);
		expect(open).toEqual({
			panel: "tools",
			wide: true,
			view: "a",
			tabs: ["b:s1"],
		});
		expect(roundTrip(open)).toEqual(open);
		const back = setWide(open, false);
		expect(back.wide).toBeUndefined();
		expect(back.view).toBeUndefined();
		expect(back.tabs).toEqual(["b:s1"]);
		// another view in front stays when the panel narrows
		expect(setWide({ ...open, view: "b:s1" }, false).view).toBe("b:s1");
	});
});

describe("the panel's address next to a page's own tabs", () => {
	it("keeps its view under its own key, leaving a page's `tab` alone", () => {
		expect(readPanelSearch({ tab: "members" })).toEqual({});
		expect(
			readPanelSearch({ tab: "members", panel: "tools", view: "t" }),
		).toEqual({
			panel: "tools",
			view: "t",
		});
	});
});
