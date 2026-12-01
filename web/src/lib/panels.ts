/**
 * The agent page's side panels, opened from its right sidebar beside the chat. Which one is open,
 * and the browser's tabs, live in the address, so a reload, Back and a shared link keep them.
 * A new tool adds its id here and its panel in components/agent/panels.tsx.
 */
export const panels = ["browser", "apps", "document"] as const;
export type Panel = (typeof panels)[number];

export type PanelSearch = {
	panel?: Panel;
	/** The browser tab in front: a browser session's id. */
	tab?: string;
	/** Every open browser tab, in the order they were opened. */
	tabs?: string[];
	/** The document the document panel shows: a document's id. */
	doc?: string;
};

// the core's ids: letters, digits, `-` and `_` (a UUID for a browser session)
const id = (v: unknown): v is string =>
	typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);

/** The panel state from the address, dropping anything malformed. */
export function readPanelSearch(search: Record<string, unknown>): PanelSearch {
	const out: PanelSearch = {};
	if (panels.includes(search.panel as Panel)) out.panel = search.panel as Panel;
	const tabs = (Array.isArray(search.tabs) ? search.tabs : []).filter(id);
	if (tabs.length) out.tabs = [...new Set(tabs)].slice(0, 10);
	if (id(search.tab) && out.tabs?.includes(search.tab)) out.tab = search.tab;
	if (id(search.doc)) out.doc = search.doc;
	// the document panel shows one document, so it needs one
	if (out.panel === "document" && !out.doc) delete out.panel;
	return out;
}

/** Opens the document panel on this document; the browser's tabs stay listed for later. */
export const openDocument = (s: PanelSearch, doc: string): PanelSearch => ({
	...s,
	panel: "document",
	doc,
});

/** Opens the browser panel with these tabs added, the first new one (or the asked one) in front. */
export function openBrowser(
	s: PanelSearch,
	ids: string[],
	front?: string,
): PanelSearch {
	const tabs = [...new Set([...(s.tabs ?? []), ...ids])];
	return {
		...s,
		panel: "browser",
		tabs: tabs.length ? tabs : undefined,
		tab: front ?? s.tab ?? tabs[0],
	};
}

/** Closes one tab; its neighbour comes to the front, and the panel closes with the last tab. */
export function closeTab(s: PanelSearch, tab: string): PanelSearch {
	const tabs = (s.tabs ?? []).filter((t) => t !== tab);
	if (tabs.length === 0)
		return {
			...s,
			panel: s.panel === "browser" ? undefined : s.panel,
			tab: undefined,
			tabs: undefined,
		};
	const at = (s.tabs ?? []).indexOf(tab);
	return {
		...s,
		tabs,
		tab: s.tab === tab ? tabs[Math.min(at, tabs.length - 1)] : s.tab,
	};
}

/** Opens a panel, or closes it when it's the one already open; the browser's tabs stay listed. */
export const togglePanel = (s: PanelSearch, panel: Panel): PanelSearch => ({
	...s,
	panel: s.panel === panel ? undefined : panel,
});
