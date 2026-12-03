import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clock,
	desktopNotifications,
	formatTime,
	motionScript,
	readPref,
	reduceMotion,
	scrollBehavior,
	sidebarCollapsed,
	sidebarGroupOpen,
	sidebarMainAgent,
	sidebarView,
	writePref,
} from "./preferences.ts";

// Browser storage and the <html> class list, without a browser.
function page(stored: Record<string, string> = {}) {
	const store = new Map(Object.entries(stored));
	const classes = new Set<string>();
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => store.set(k, v),
		},
	});
	vi.stubGlobal("document", {
		documentElement: {
			classList: {
				toggle: (c: string, on: boolean) =>
					on ? classes.add(c) : classes.delete(c),
			},
		},
	});
	return { store, calm: () => classes.has("reduce-motion") };
}

afterEach(() => vi.unstubAllGlobals());

describe("device settings", () => {
	it("read their defaults when nothing is kept, or something unknown is", () => {
		page({ "mandate.clock": "13" });
		expect(readPref(clock)).toBe("system");
		expect(readPref(reduceMotion)).toBe(false);
		expect(readPref(desktopNotifications)).toBe(false);
		// the sidebar starts full, not as the strip
		expect(readPref(sidebarCollapsed)).toBe(false);
	});

	it("keep the sidebar full or as the strip", () => {
		const p = page();
		writePref(sidebarCollapsed, true);
		expect(p.store.get("mandate.sidebar-strip")).toBe("1");
		expect(readPref(sidebarCollapsed)).toBe(true);
		writePref(sidebarCollapsed, false);
		expect(readPref(sidebarCollapsed)).toBe(false);
	});

	it("read back what was written", () => {
		const p = page();
		writePref(clock, "12");
		writePref(desktopNotifications, true);
		expect(p.store.get("mandate.clock")).toBe("12");
		expect(readPref(clock)).toBe("12");
		expect(readPref(desktopNotifications)).toBe(true);
	});

	it("fall back to defaults when storage is off", () => {
		vi.stubGlobal("window", {
			localStorage: {
				getItem: () => {
					throw new Error("blocked");
				},
			},
		});
		expect(readPref(clock)).toBe("system");
	});
});

describe("the sidebar's groups", () => {
	it("start open, and stay as each person left them on this device", () => {
		const p = page();
		const adaTeams = sidebarGroupOpen("teams", "mem_ada");
		expect(readPref(adaTeams)).toBe(true);
		expect(readPref(sidebarGroupOpen("pins", "mem_ada"))).toBe(true);
		writePref(adaTeams, false);
		expect(readPref(sidebarGroupOpen("teams", "mem_ada"))).toBe(false);
		// another group, and another person on the same device, keep their own
		expect(readPref(sidebarGroupOpen("pins", "mem_ada"))).toBe(true);
		expect(readPref(sidebarGroupOpen("teams", "mem_rohan"))).toBe(true);
		writePref(adaTeams, true);
		expect(readPref(adaTeams)).toBe(true);
		expect(p.store.size).toBe(1);
	});
});

describe("the sidebar's view and main agent", () => {
	it("start on Personal with no pick, and are kept per person on this device", () => {
		const p = page({ "mandate.sidebar-view.mem_ada": "everyone" });
		// an unknown view reads as Personal
		expect(readPref(sidebarView("mem_ada"))).toBe("personal");
		expect(readPref(sidebarMainAgent("mem_ada"))).toBe("");
		writePref(sidebarView("mem_ada"), "team");
		writePref(sidebarMainAgent("mem_ada"), "agt_ops");
		expect(readPref(sidebarView("mem_ada"))).toBe("team");
		expect(readPref(sidebarMainAgent("mem_ada"))).toBe("agt_ops");
		expect(p.store.get("mandate.sidebar-view.mem_ada")).toBe("team");
		// another person on the same device keeps their own
		expect(readPref(sidebarView("mem_rohan"))).toBe("personal");
		expect(readPref(sidebarMainAgent("mem_rohan"))).toBe("");
	});
});

describe("reduce motion", () => {
	it("calms the page as soon as it is turned on, and lets go when off", () => {
		const p = page();
		writePref(reduceMotion, true);
		expect(p.calm()).toBe(true);
		writePref(reduceMotion, false);
		expect(p.calm()).toBe(false);
	});

	it("is applied by the page-head script from what was kept", () => {
		const on = page({ "mandate.reduce-motion": "1" });
		new Function(motionScript)();
		expect(on.calm()).toBe(true);

		const off = page();
		new Function(motionScript)();
		expect(off.calm()).toBe(false);
	});
});

describe("formatTime", () => {
	const afternoon = new Date(2026, 0, 1, 14, 30).toISOString();

	it("shows the afternoon as the chosen clock reads it", () => {
		expect(formatTime(afternoon, "24")).toBe("14:30");
		expect(formatTime(afternoon, "12")).toMatch(/^2:30\s?PM$/i);
	});
});

describe("a scroll the page starts", () => {
	const device = (calm: boolean, stored: Record<string, string> = {}) =>
		vi.stubGlobal("window", {
			matchMedia: () => ({ matches: calm }),
			localStorage: { getItem: (k: string) => stored[k] ?? null },
		});

	it("glides, unless the person or their device asked for calm motion", () => {
		device(false);
		expect(scrollBehavior()).toBe("smooth");
		device(true);
		expect(scrollBehavior()).toBe("auto");
		device(false, { "mandate.reduce-motion": "1" });
		expect(scrollBehavior()).toBe("auto");
	});
});
