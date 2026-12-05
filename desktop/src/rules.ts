/**
 * What the Mac app's window may do. Pure, so every rule is tested without Electron. The window
 * shows Mandate's web app and nothing else of its own: the core decides everything, as in a browser.
 */

/** The web app the window shows. */
export const defaultAppUrl = "https://app.oryxa.in";

/** What the window does with a navigation that its page starts or that a server redirects to. */
export type Navigation = "allow" | "browser" | "block";

/** What the window does when its page asks for a new window. */
export type NewWindow = "here" | "browser" | "block";

/** The only permissions the page gets: Mandate's alerts, copy buttons and full screen video. */
const allowedPermissions = new Set([
	"notifications",
	"clipboard-sanitized-write",
	"fullscreen",
]);

function parse(url: string): URL | undefined {
	try {
		return new URL(url);
	} catch {
		return undefined;
	}
}

function isLocal(url: URL): boolean {
	return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

/**
 * The web app's origin: MANDATE_APP_URL when set, for a local web app in development, else
 * app.oryxa.in. Plain http only for this computer, so a session cookie never crosses the network.
 */
export function appOrigin(override: string | undefined): string {
	if (!override) return defaultAppUrl;
	const url = parse(override);
	if (
		!url ||
		(url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url)))
	)
		throw new Error(
			"MANDATE_APP_URL must be an https address, or http on localhost",
		);
	return url.origin;
}

export function isApp(url: string, origin: string): boolean {
	return parse(url)?.origin === origin;
}

/**
 * A navigation inside the window. Mandate's own pages stay. Sign-in with SSO, Slack's install and
 * connecting an app leave Mandate by a full-page redirect and come back with a session cookie, so
 * any https page may load here too; the window's title names its site (main.ts). Mail links open
 * the mail app; anything else (http, file:, javascript:, other apps' links) is refused.
 */
// ponytail: SSO and app-connect pages load in the window, which has no address bar; the follow-up
// is sign-in through the default browser with a link back into the app (RFC 8252).
export function navigation(url: string, origin: string): Navigation {
	const target = parse(url);
	if (!target) return "block";
	if (target.origin === origin) return "allow";
	if (target.protocol === "https:") return "allow";
	if (target.protocol === "mailto:") return "browser";
	return "block";
}

/**
 * A link with target=_blank or window.open. Mandate's own pages open in this window, since the
 * app has one window; other https pages and mail links open in the default browser.
 */
export function newWindow(url: string, origin: string): NewWindow {
	const target = parse(url);
	if (!target) return "block";
	if (target.origin === origin) return "here";
	if (target.protocol === "https:" || target.protocol === "mailto:")
		return "browser";
	return "block";
}

/** A permission is granted only to Mandate's own pages, and only from the short list above. */
export function permits(
	permission: string,
	requestingUrl: string,
	origin: string,
): boolean {
	return allowedPermissions.has(permission) && isApp(requestingUrl, origin);
}

/** The window's title: the page's own on Mandate, and the site's name everywhere else. */
export function windowTitle(
	pageTitle: string,
	url: string,
	origin: string,
): string {
	if (isApp(url, origin)) return pageTitle || "Mandate";
	const host = parse(url)?.host;
	return host ? `Mandate · ${host}` : "Mandate";
}

/** The user agent's token the web app reads to draw its sidebar over the window's blur. */
export function userAgent(base: string, version: string): string {
	return `${base} MandateDesktop/${version}`;
}

/** The core behind app.oryxa.in. */
export const defaultApiUrl = "https://api.oryxa.in";

/**
 * The core's origin, for running chats on an AI app on this Mac: MANDATE_API_URL when set, the
 * production core for the production web app, and none otherwise (local AI apps stay off).
 */
export function apiOrigin(
	appOrigin: string,
	override: string | undefined,
): string | undefined {
	if (override) {
		const url = parse(override);
		if (
			!url ||
			(url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url)))
		)
			throw new Error(
				"MANDATE_API_URL must be an https address, or http on localhost",
			);
		return url.origin;
	}
	return appOrigin === defaultAppUrl ? defaultApiUrl : undefined;
}

/**
 * The bridge to local AI apps answers only Mandate's own page in the window's top frame, never
 * an SSO or connect page loaded in the window, nor a frame inside the page.
 */
export function bridgeAllowed(
	frameUrl: string | undefined,
	isTopFrame: boolean,
	origin: string,
): boolean {
	return isTopFrame && frameUrl !== undefined && isApp(frameUrl, origin);
}
