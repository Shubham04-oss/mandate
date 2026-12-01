import { describe, expect, it } from "vitest";
import { railClick } from "./app-shell.tsx";

describe("the right sidebar's Browser button", () => {
	it("brings the browser in front of an open document, adding its tab", () => {
		const doc = { panel: "browser" as const, tabs: ["d:d1"], tab: "d:d1" };
		expect(railClick(doc, "browser", ["s1"])).toEqual({
			panel: "browser",
			tabs: ["d:d1", "b:s1"],
			tab: "b:s1",
		});
	});

	it("closes the tabs when a browser is already in front, and opens them again", () => {
		const s = { panel: "browser" as const, tabs: ["b:s1"], tab: "b:s1" };
		const closed = railClick(s, "browser", ["s1"]);
		expect(closed.panel).toBeUndefined();
		expect(railClick(closed, "browser", ["s1"]).panel).toBe("browser");
	});

	it("toggles Apps like any other panel", () => {
		expect(railClick({}, "apps", []).panel).toBe("apps");
		expect(railClick({ panel: "apps" }, "apps", []).panel).toBeUndefined();
	});
});
