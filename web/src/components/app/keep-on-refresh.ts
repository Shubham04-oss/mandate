import { ApiError } from "#/lib/api/index.ts";

/** The part of a loader's context this needs; name the params and deps when the loader reads them. */
export type RefreshCtx<P extends object = object, D = unknown> = {
	cause: "preload" | "enter" | "stay";
	params: P;
	/** What the loader reads from the address's search, when it has `loaderDeps`. */
	deps?: D;
};

/**
 * Wraps a loader so a failed re-run of the page you're on (the live refresh, a Back to the same
 * page) keeps showing what loaded last instead of the error screen. A lost session and a missing
 * page still throw, as does any failure on the way in. Only an outage keeps old data (no answer, 429,
 * 5xx): a 4xx such as revoked access, or a redirect, still throws so it can't be masked.
 */
export function keepOnFailedRefresh<C extends RefreshCtx, T>(
	load: (ctx: C) => Promise<T>,
): (ctx: C) => Promise<T> {
	// Only the last load, keyed by params and deps, so another conversation or search never shows
	// this one's data.
	let last: { key: string; data: T } | null = null;
	return async (ctx) => {
		const key = JSON.stringify([ctx.params, ctx.deps ?? null]);
		try {
			const data = await load(ctx);
			last = { key, data };
			return data;
		} catch (e) {
			const outage =
				e instanceof ApiError &&
				(e.status === 0 || e.status === 429 || e.status >= 500);
			const kept = ctx.cause === "stay" && last?.key === key && outage;
			if (kept && last) return last.data;
			throw e;
		}
	};
}
