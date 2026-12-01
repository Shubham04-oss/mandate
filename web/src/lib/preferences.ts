import { useSyncExternalStore } from "react";

/**
 * Settings the web app owns and keeps on this device only (theme lives in ./theme.ts). The core
 * never sees them, and another device keeps its own.
 */
type Pref<T> = {
	key: string;
	parse: (stored: string | null) => T;
	store: (value: T) => string;
	/** What changes on the page right away, beyond re-rendering its readers. */
	apply?: (value: T) => void;
};

export const reduceMotion: Pref<boolean> = {
	key: "mandate.reduce-motion",
	parse: (v) => v === "1",
	store: (v) => (v ? "1" : "0"),
	apply: (on) => document.documentElement.classList.toggle("reduce-motion", on),
};

export type Clock = "system" | "12" | "24";

export const clock: Pref<Clock> = {
	key: "mandate.clock",
	parse: (v) => (v === "12" || v === "24" ? v : "system"),
	store: (v) => v,
};

/** The left rail shows its labels. */
export const sidebarExpanded: Pref<boolean> = {
	key: "mandate.sidebar",
	parse: (v) => v === "1",
	store: (v) => (v ? "1" : "0"),
};

/** The left sidebar on the agent page, which has a sidebar on each side: collapsed until opened. */
export const agentSidebarExpanded: Pref<boolean> = {
	key: "mandate.agent-sidebar",
	parse: (v) => v === "1",
	store: (v) => (v ? "1" : "0"),
};

/**
 * Whether one of the left sidebar's groups (Your teams, Agents) is open: open until closed, then
 * remembered for that person on this device.
 */
export const sidebarGroupOpen = (
	group: "teams" | "agents",
	viewer: string,
): Pref<boolean> => ({
	key: `mandate.sidebar-group.${group}.${viewer}`,
	parse: (v) => v !== "0",
	store: (v) => (v ? "1" : "0"),
});

/** Whether the agent page's right sidebar (its tools) is open; never open with the left one. */
export const toolsExpanded: Pref<boolean> = {
	key: "mandate.tools-rail",
	parse: (v) => v === "1",
	store: (v) => (v ? "1" : "0"),
};

/** Whether the right sidebar's Activity list is open: closed until asked for, then remembered. */
export const activityOpen: Pref<boolean> = {
	key: "mandate.activity",
	parse: (v) => v === "1",
	store: (v) => (v ? "1" : "0"),
};

/** Whose day Home shows: the person's own, or the whole org's (owners and admins only). */
export type HomeScope = "me" | "org";

export const homeScope: Pref<HomeScope> = {
	key: "mandate.home-scope",
	parse: (v) => (v === "org" ? "org" : "me"),
	store: (v) => v,
};

/** When Home was last opened on this device, for "While you were away"; null before the first. */
export const lastVisit: Pref<string | null> = {
	key: "mandate.last-visit",
	parse: (v) => (v && Number.isFinite(Date.parse(v)) ? v : null),
	store: (v) => v ?? "",
};

export const desktopNotifications: Pref<boolean> = {
	key: "mandate.notify",
	parse: (v) => v === "1",
	store: (v) => (v ? "1" : "0"),
};

const listeners = new Set<() => void>();

export function readPref<T>(pref: Pref<T>): T {
	try {
		return pref.parse(window.localStorage.getItem(pref.key));
	} catch {
		return pref.parse(null);
	}
}

// ponytail: with browser storage off a choice isn't kept, and the control springs back.
export function writePref<T>(pref: Pref<T>, value: T) {
	try {
		window.localStorage.setItem(pref.key, pref.store(value));
	} catch {
		// nothing to keep it in
	}
	pref.apply?.(value);
	for (const fn of listeners) fn();
}

function subscribe(fn: () => void) {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

/** True when the person or their device asked for calm motion. */
export function calmMotion(): boolean {
	return (
		readPref(reduceMotion) ||
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

/** How a scroll the page starts moves: smoothly, unless motion should stay calm. */
export const scrollBehavior = (): ScrollBehavior =>
	calmMotion() ? "auto" : "smooth";

/** A device setting that re-renders its readers when it changes anywhere on the page. */
export function usePref<T extends string | boolean>(pref: Pref<T>): T {
	return useSyncExternalStore(
		subscribe,
		() => readPref(pref),
		() => pref.parse(null),
	);
}

/** Runs in the page head with the theme script, so a calm page never starts animating. */
export const motionScript = `(() => {
	let on = false;
	try { on = window.localStorage.getItem("${reduceMotion.key}") === "1"; } catch {}
	document.documentElement.classList.toggle("reduce-motion", on);
})();`;

/** A time of day the way this person chose to read it. */
export function formatTime(iso: string, choice: Clock): string {
	return new Date(iso).toLocaleTimeString([], {
		hour: "numeric",
		minute: "2-digit",
		...(choice === "system" ? {} : { hour12: choice === "12" }),
	});
}

/** When something happened: the time today, the date before that. */
export function formatWhen(
	iso: string,
	choice: Clock,
	now = new Date(),
): string {
	const at = new Date(iso);
	return at.toDateString() === now.toDateString()
		? formatTime(iso, choice)
		: at.toLocaleDateString([], { day: "numeric", month: "short" });
}
