/**
 * The agent page's side panels, opened from its right sidebar beside the chat. Which one is open,
 * and the tabs open in it, live in the address, so a reload, Back and a shared link keep them.
 * A new tool adds its id here and its panel in components/agent/panels.tsx.
 */
export const panels = ["browser", "apps"] as const;
export type Panel = (typeof panels)[number];

/** What a tab shows: the agent's browser, or a document it read. */
export type TabKind = "browser" | "document";
export type Tab = { kind: TabKind; id: string };

export type PanelSearch = {
	/** `browser`: the tabs beside the chat (browsers and documents); `apps`: the Apps view. */
	panel?: Panel;
	/** The tab in front, as a key (`b:<id>` or `d:<id>`). */
	tab?: string;
	/** Every open tab's key, in the order they were opened. */
	tabs?: string[];
};

/** A tab's key in the address: its kind's letter and its id. */
export const tabKey = (t: Tab) =>
	`${t.kind === "document" ? "d" : "b"}:${t.id}`;

// the core's ids: letters, digits, `-` and `_` (a UUID for a browser session or document)
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A key back into its tab; a bare id (an older link) is a browser. Anything else is dropped. */
export function parseTab(key: unknown): Tab | null {
	if (typeof key !== "string") return null;
	const [head, rest] = key.includes(":") ? key.split(":", 2) : ["b", key];
	if (!ID.test(rest ?? "")) return null;
	if (head === "b") return { kind: "browser", id: rest };
	if (head === "d") return { kind: "document", id: rest };
	return null;
}

/** At most this many tabs: a tidy strip, as a browser keeps one. */
const MAX_TABS = 10;

/** The panel state from the address, dropping anything malformed. */
export function readPanelSearch(search: Record<string, unknown>): PanelSearch {
	const out: PanelSearch = {};
	const raw = Array.isArray(search.tabs) ? search.tabs : [];
	const tabs = [
		...new Set(raw.map(parseTab).flatMap((t) => (t ? [tabKey(t)] : []))),
	];
	// an older document link (`?panel=document&doc=<id>`) opens it as a tab
	const legacy =
		typeof search.doc === "string" ? parseTab(`d:${search.doc}`) : null;
	if (legacy && !tabs.includes(tabKey(legacy))) tabs.push(tabKey(legacy));
	if (tabs.length) out.tabs = tabs.slice(-MAX_TABS);
	if (search.panel === "document" && legacy) out.panel = "browser";
	else if (panels.includes(search.panel as Panel))
		out.panel = search.panel as Panel;
	const front = parseTab(search.tab);
	if (legacy && search.panel === "document") out.tab = tabKey(legacy);
	else if (front && out.tabs?.includes(tabKey(front))) out.tab = tabKey(front);
	return out;
}

/** Adds tabs (each once, the oldest dropped past the limit) and shows them, `front` in front. */
function open(s: PanelSearch, add: Tab[], front?: Tab): PanelSearch {
	const keys = [...new Set([...(s.tabs ?? []), ...add.map(tabKey)])].slice(
		-MAX_TABS,
	);
	const wanted = front ? tabKey(front) : s.tab;
	return {
		...s,
		panel: "browser",
		tabs: keys.length ? keys : undefined,
		tab: wanted && keys.includes(wanted) ? wanted : keys[0],
	};
}

/** Opens the tabs with these browsers added; the asked one (or the one already in front) shows. */
export const openBrowser = (
	s: PanelSearch,
	ids: string[],
	front?: string,
): PanelSearch =>
	open(
		s,
		ids.map((id) => ({ kind: "browser", id })),
		front ? { kind: "browser", id: front } : undefined,
	);

/** Opens a document as a tab, in front; opening it again just brings it forward. */
export const openDocument = (s: PanelSearch, id: string): PanelSearch => {
	const t: Tab = { kind: "document", id };
	return open(s, [t], t);
};

/** Closes the panel and every tab in it: back to the chat alone. */
export const closeAll = (s: PanelSearch): PanelSearch => ({
	...s,
	panel: s.panel === "browser" ? undefined : s.panel,
	tab: undefined,
	tabs: undefined,
});

/** Closes one tab; its neighbour comes to the front, and the panel closes with the last tab. */
export function closeTab(s: PanelSearch, key: string): PanelSearch {
	const tabs = (s.tabs ?? []).filter((t) => t !== key);
	if (tabs.length === 0) return closeAll(s);
	const at = (s.tabs ?? []).indexOf(key);
	return {
		...s,
		tabs,
		tab: s.tab === key ? tabs[Math.min(at, tabs.length - 1)] : s.tab,
	};
}

/** Opens a panel, or closes it when it's the one already open; the tabs stay listed. */
export const togglePanel = (s: PanelSearch, panel: Panel): PanelSearch => ({
	...s,
	panel: s.panel === panel ? undefined : panel,
});

/** The tab in front, if the tabs are showing. */
export const frontTab = (s: PanelSearch): Tab | null =>
	s.panel === "browser" && s.tab ? parseTab(s.tab) : null;

/** The browser sessions among the open tabs, for reading their state. */
export const browserIds = (s: PanelSearch): string[] =>
	(s.tabs ?? []).flatMap((k) => {
		const t = parseTab(k);
		return t?.kind === "browser" ? [t.id] : [];
	});

/** The documents among the open tabs, for their titles. */
export const documentIds = (s: PanelSearch): string[] =>
	(s.tabs ?? []).flatMap((k) => {
		const t = parseTab(k);
		return t?.kind === "document" ? [t.id] : [];
	});
