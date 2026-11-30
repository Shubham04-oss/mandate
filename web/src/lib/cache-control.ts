/**
 * Cache-Control for what the Worker answers itself. Static files never reach the Worker; their
 * caching is in public/_headers.
 */

/** Pages are checked again on every visit, so a deploy shows at once; each carries its own nonce, so no shared cache keeps one. */
export const pageCacheControl = "private, no-cache";

/** What /ingest relays is never kept. */
export const relayCacheControl = "no-store";

/** The response with its Cache-Control set, copied first since a response's headers may be read-only. */
export function withCacheControl(response: Response, value: string): Response {
	const out = new Response(response.body, response);
	out.headers.set("Cache-Control", value);
	return out;
}
