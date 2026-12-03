/** Where a document came from, as a person reads it: the site's host, or the browser's. */
export function documentHost(url: string | null): string | null {
	if (!url) return null;
	try {
		return new URL(url).host.replace(/^www\./, "");
	} catch {
		// a browser session's read keeps its host only
		return url;
	}
}
