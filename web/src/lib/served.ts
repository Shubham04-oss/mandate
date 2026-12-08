import { ApiError } from "#/lib/api/index.ts";

const KEY = "oryxa.unserved";

// Storage is missing on the server and can throw when blocked; either way the tab simply asks again.
function remembered(): Set<string> {
	try {
		const list: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
		return new Set(
			Array.isArray(list)
				? list.filter((r): r is string => typeof r === "string")
				: [],
		);
	} catch {
		return new Set();
	}
}

// Routes the core answered 404: not served by this core yet (rooms and DMs, ORY-236; channels
// where no Slack app is set up), so they are asked once per tab, even across a reload, and the
// console stays clean.
// ponytail: a route the core starts serving stays unasked until a new tab; move to a capability
// list from the core if that ever matters.
const unserved = remembered();

/** `load`'s answer, or null when it failed; a 404 also stops later asks for `route`. */
export async function ifServed<T>(
	route: string,
	load: () => Promise<T>,
): Promise<T | null> {
	if (unserved.has(route)) return null;
	try {
		return await load();
	} catch (e) {
		if (e instanceof ApiError && e.status === 404) {
			unserved.add(route);
			try {
				sessionStorage.setItem(KEY, JSON.stringify([...unserved]));
			} catch {}
		}
		return null;
	}
}

/** Whether the core answered `route` 404, so a null from `ifServed` means "not set up here". */
export function isUnserved(route: string): boolean {
	return unserved.has(route);
}

/** Forgets every 404, for tests. */
export function resetServed() {
	unserved.clear();
	try {
		sessionStorage.removeItem(KEY);
	} catch {}
}
