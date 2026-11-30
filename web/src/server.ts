import {
	createServerEntry,
	createStartHandler,
	defaultStreamHandler,
} from "@tanstack/react-start/server";
import {
	pageCacheControl,
	relayCacheControl,
	withCacheControl,
} from "#/lib/cache-control.ts";
import { ingest, isIngest } from "#/lib/ingest.ts";
import { newNonce, withSecurityHeaders } from "#/lib/security-headers.ts";

const handler = createStartHandler(defaultStreamHandler);

// The core's address is fixed at build time, as in the browser code (src/lib/api/index.ts).
const apiUrl = import.meta.env.VITE_MANDATE_API_URL ?? "";
// PostHog's project key, also fixed at build time; without one /ingest is not found.
const posthogKey = (import.meta.env.VITE_POSTHOG_KEY ?? "").trim();

/**
 * The Worker's entry: TanStack Start's handler, with a nonce for each page's inline scripts and
 * the security and cache headers on every server-rendered response. Static files never reach the
 * Worker; public/_headers gives them nosniff, Referrer-Policy, HSTS and their caching. /ingest goes
 * to PostHog instead (src/lib/ingest.ts), and is never cached.
 */
export default createServerEntry({
	async fetch(request, opts) {
		if (isIngest(new URL(request.url).pathname))
			return withCacheControl(
				await ingest(request, posthogKey),
				relayCacheControl,
			);
		const nonce = newNonce();
		// The router reads the nonce from the request context (src/router.tsx).
		const response = await handler(request, {
			...opts,
			context: { ...opts?.context, nonce },
		});
		return withCacheControl(
			withSecurityHeaders(response, nonce, apiUrl),
			pageCacheControl,
		);
	},
});
