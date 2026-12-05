import { ApiError } from "#/lib/api/index.ts";

// Routes the core answered 404: not served by this core yet (rooms and DMs, ORY-236), so they are
// asked once per page load, not on every refresh, and the console stays clean.
const unserved = new Set<string>();

/** `load`'s answer, or null when it failed; a 404 also stops later asks for `route`. */
export async function ifServed<T>(
	route: string,
	load: () => Promise<T>,
): Promise<T | null> {
	if (unserved.has(route)) return null;
	try {
		return await load();
	} catch (e) {
		if (e instanceof ApiError && e.status === 404) unserved.add(route);
		return null;
	}
}

/** Forgets every 404, for tests. */
export function resetServed() {
	unserved.clear();
}
