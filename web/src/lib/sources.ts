/** A web page a reply points to, for the Sources row under it. */
export type Source = { url: string; host: string; title: string | null };

// Markdown links first, so their words become the title, then bare addresses
const MARKDOWN_LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/gi;
const BARE_URL = /https?:\/\/[^\s<>()`"']+/gi;

/** An address as a page someone would recognise, without a trailing full stop or comma. */
function clean(raw: string): URL | null {
	try {
		const url = new URL(raw.replace(/[.,;:!?]+$/, ""));
		return url.protocol === "http:" || url.protocol === "https:" ? url : null;
	} catch {
		return null;
	}
}

/**
 * The web pages a reply links to, in the order it mentions them, each page once. Only http(s), as
 * the reply's links themselves; the text is still the agent's, so nothing here is fetched.
 */
export function sourcesOf(text: string, limit = 8): Source[] {
	const out = new Map<string, Source>();
	const add = (raw: string, title: string | null) => {
		const url = clean(raw);
		if (!url) return;
		const key = url.href.replace(/\/$/, "");
		const seen = out.get(key);
		if (seen) {
			if (!seen.title && title) seen.title = title;
			return;
		}
		out.set(key, {
			url: url.href,
			host: url.host.replace(/^www\./, ""),
			title,
		});
	};
	for (const m of text.matchAll(MARKDOWN_LINK)) add(m[2], m[1].trim());
	for (const m of text.replace(MARKDOWN_LINK, " ").matchAll(BARE_URL))
		add(m[0], null);
	return [...out.values()].slice(0, limit);
}
