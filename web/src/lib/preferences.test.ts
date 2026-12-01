import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clock,
	desktopNotifications,
	formatTime,
	homeScope,
	lastVisit,
	motionScript,
	readPref,
	reduceMotion,
	scrollBehavior,
	sidebarExpanded,
	sidebarGroupOpen,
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
		expect(readPref(sidebarExpanded)).toBe(false);
	});

	it("keep the sidebar open or closed", () => {
		const p = page();
		writePref(sidebarExpanded, true);
		expect(p.store.get("mandate.sidebar")).toBe("1");
		expect(readPref(sidebarExpanded)).toBe(true);
		writePref(sidebarExpanded, false);
		expect(readPref(sidebarExpanded)).toBe(false);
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
		expect(readPref(sidebarGroupOpen("agents", "mem_ada"))).toBe(true);
		writePref(adaTeams, false);
		expect(readPref(sidebarGroupOpen("teams", "mem_ada"))).toBe(false);
		// another group, and another person on the same device, keep their own
		expect(readPref(sidebarGroupOpen("agents", "mem_ada"))).toBe(true);
		expect(readPref(sidebarGroupOpen("teams", "mem_rohan"))).toBe(true);
		writePref(adaTeams, true);
		expect(readPref(adaTeams)).toBe(true);
		expect(p.store.size).toBe(1);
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

describe("Home's scope", () => {
	it("is the whole org only when that was chosen, and you otherwise", () => {
		expect(homeScope.parse("org")).toBe("org");
		expect(homeScope.parse("me")).toBe("me");
		expect(homeScope.parse(null)).toBe("me");
		expect(homeScope.parse("team_platform")).toBe("me");
	});
});

describe("Home's last visit", () => {
	it("keeps a time it can read and forgets anything else", () => {
		const at = "2026-12-01T09:40:00.000Z";
		expect(lastVisit.parse(lastVisit.store(at))).toBe(at);
		expect(lastVisit.parse(null)).toBeNull();
		expect(lastVisit.parse("")).toBeNull();
		expect(lastVisit.parse("yesterday-ish")).toBeNull();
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
