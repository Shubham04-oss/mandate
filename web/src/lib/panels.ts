/**
 * The agent's tools panel beside the chat (ORY-234): whether it is open, whether it is wide, and the
 * view in front. It lives in the address, so a reload, Back and a shared link keep it.
 */

/** What a view in the wide panel shows: a browser, a document, the teammates, code, or the agent's settings. */
export type View =
	| { kind: "browser"; id: string }
	| { kind: "document"; id: string }
	| { kind: "team" }
	| { kind: "code"; id: string }
	| { kind: "agent" };

export type PanelSearch = {
	/** `tools`: the panel is open. */
	panel?: "tools";
	/** The panel takes the room and the chat narrows: the viewer. */
	wide?: boolean;
	/** The view in front, as a key (`b:<id>`, `d:<id>`, `t`, `c:<id>` or `a`). Not `tab`, which the
	 * team page's own tabs use in the same address. */
	view?: string;
	/** Browsers and documents opened from the chat, kept until the chat's own lists name them. */
	tabs?: string[];
	/** The teammate whose thread shows. */
	mate?: string;
};

const PREFIX = {
	browser: "b",
	document: "d",
	code: "c",
} as const;

/** A view's key in the address. */
export const tabKey = (v: View) =>
	v.kind === "team"
		? "t"
		: v.kind === "agent"
			? "a"
			: `${PREFIX[v.kind]}:${v.id}`;

// the core's ids: letters, digits, `-` and `_` (a UUID for a browser session or document)
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A key back into its view; a bare id (an older link) is a browser. Anything else is dropped. */
export function parseTab(key: unknown): View | null {
	if (typeof key !== "string") return null;
	if (key === "t") return { kind: "team" };
	if (key === "a") return { kind: "agent" };
	const [head, rest] = key.includes(":") ? key.split(":", 2) : ["b", key];
	if (!ID.test(rest ?? "")) return null;
	if (head === "b") return { kind: "browser", id: rest };
	if (head === "d") return { kind: "document", id: rest };
	if (head === "c") return { kind: "code", id: rest };
	return null;
}

/** At most this many opened tabs: a tidy strip. */
const MAX_TABS = 10;

const opened = (keys: string[]) =>
	[
		...new Set(
			keys.flatMap((k) => {
				const v = parseTab(k);
				return v?.kind === "browser" || v?.kind === "document"
					? [tabKey(v)]
					: [];
			}),
		),
	].slice(-MAX_TABS);

/**
 * The panel state from the address, dropping anything malformed. Older links still open: the
 * browser panel (`panel=browser`) and a document (`panel=document&doc=<id>`) open wide on their
 * tab, and the Apps panel opens the tools.
 */
export function readPanelSearch(search: Record<string, unknown>): PanelSearch {
	const out: PanelSearch = {};
	const legacy =
		search.panel === "document" && typeof search.doc === "string"
			? parseTab(`d:${search.doc}`)
			: null;
	const tabs = opened([
		...(Array.isArray(search.tabs) ? search.tabs : []),
		...(legacy ? [tabKey(legacy)] : []),
	]);
	if (tabs.length) out.tabs = tabs;
	const front = legacy ?? parseTab(search.view);
	if (front) out.view = tabKey(front);
	if (typeof search.mate === "string" && ID.test(search.mate))
		out.mate = search.mate;
	const open =
		search.panel === "tools" ||
		search.panel === "apps" ||
		search.panel === "browser" ||
		legacy !== null;
	if (!open) return out;
	out.panel = "tools";
	const wide =
		search.wide === true ||
		search.wide === "true" ||
		// the old browser panel was the viewer: its tabs open wide
		(search.panel === "browser" && front !== null) ||
		legacy !== null;
	if (wide) out.wide = true;
	return out;
}

/** Opens the panel, or closes it with everything in it: back to the chat alone. */
export const togglePanel = (s: PanelSearch): PanelSearch =>
	s.panel
		? {
				...s,
				panel: undefined,
				wide: undefined,
				view: undefined,
				tabs: undefined,
				mate: undefined,
			}
		: { ...s, panel: "tools" };

/** Widens the panel into the viewer, or narrows it back to the tools; the agent's settings close with it. */
export const setWide = (s: PanelSearch, wide: boolean): PanelSearch => ({
	...s,
	panel: "tools",
	wide: wide || undefined,
	view: !wide && s.view === "a" ? undefined : s.view,
});

/** Shows a view wide, in front; a browser or document joins the opened tabs. */
export function openView(s: PanelSearch, v: View): PanelSearch {
	const key = tabKey(v);
	const tabs = opened([...(s.tabs ?? []), key]);
	return {
		...s,
		panel: "tools",
		wide: true,
		view: key,
		tabs: tabs.length ? tabs : undefined,
	};
}

/** Opens a document wide, in front; opening it again just brings it forward. */
export const openDocument = (s: PanelSearch, id: string): PanelSearch =>
	openView(s, { kind: "document", id });

/** The teammates' threads in the panel, at its width; a teammate's thread in front if named. */
export const openTeam = (s: PanelSearch, mate?: string): PanelSearch => ({
	...s,
	panel: "tools",
	view: "t",
	mate: mate ?? s.mate,
});

/** Back from the threads to all the tools, at the panel's normal width. */
export const closeTeam = (s: PanelSearch): PanelSearch => ({
	...s,
	view: undefined,
	wide: undefined,
});

/** The view in front, if one is named. */
export const frontView = (s: PanelSearch): View | null =>
	s.view ? parseTab(s.view) : null;

/** The views opened from the chat of one kind, by id. */
export const openedIds = (
	s: PanelSearch,
	kind: "browser" | "document",
): string[] =>
	(s.tabs ?? []).flatMap((k) => {
		const v = parseTab(k);
		return v?.kind === kind ? [v.id] : [];
	});
