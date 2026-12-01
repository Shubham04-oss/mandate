import { agentName } from "#/lib/activity.ts";
import {
	type Agent,
	ApiError,
	type Grant,
	type GrantPrincipal,
	type Me,
	type NewGrant,
	type TeamRef,
} from "#/lib/api/index.ts";

/** The core's browser session tools (core/src/tools/session.rs); "Use a browser" grants each one. */
export const sessionTools = [
	"web.session.open",
	"web.session.read",
	"web.session.act",
	"web.session.handoff",
	"web.session.close",
] as const;

/**
 * The core's own tools, each tile granting one or more of its tool ids (core/src/tools).
 * ponytail: the core has no endpoint that lists its tools, so the web app names them; noted for the
 * lead.
 */
export const catalog = [
	{
		id: "web.read_page",
		tools: ["web.read_page"],
		// the Oryxa Tools board's tiles: reading is the agent's own blue; a change is gold
		icon: "globe",
		tone: "read",
		title: "Read a web page",
		meta: "Reads as you",
		about:
			"Opens a page and reads it. Pages on your allowed sites open straight away; any other page asks first.",
		note: "Pages off your allowed sites still ask first.",
	},
	{
		id: "web.submit_form",
		tools: ["web.submit_form"],
		icon: "pencil",
		tone: "change",
		title: "Submit a form",
		meta: "Always asks first",
		about: "Fills in and sends a form on a site. It always asks first.",
		note: "It still asks first each time.",
	},
	{
		id: "web.session",
		tools: sessionTools,
		icon: "laptop",
		tone: "change",
		title: "Use a browser",
		meta: "Asks before it acts",
		about:
			"Opens a live browser your agent drives; you can watch and take over.",
		// session.rs: an open off the read allowlist and every act are External, so they ask
		note: "Pages off your allowed sites ask before they open, and anything it does on a page (click, type, send) asks first.",
	},
] as const;

/** An app's logo on Composio's public CDN; unknown slugs get its grey placeholder. */
export const logoUrl = (slug: string) =>
	`https://logos.composio.dev/api/${encodeURIComponent(slug)}`;

/** The app a Composio grant id names (`composio.<app>` or `composio.<app>.<action>`), else null. */
export function composioApp(tool: string): string | null {
	const [prefix, app, action, extra] = tool.split(".");
	if (prefix !== "composio" || !app || extra !== undefined || action === "")
		return null;
	return app;
}

/** An action id's words: `composio.gmail.send_email` is "Send email". */
export function actionWords(tool: string): string {
	const action = tool.split(".")[2] ?? "";
	const words = action.replaceAll("_", " ").trim();
	return words ? words[0].toUpperCase() + words.slice(1) : tool;
}

/** What a tool is called on Home's agents card; a Composio one by its app and action. */
export function toolTitle(tool: string): string {
	const own = catalog.find((t) =>
		(t.tools as readonly string[]).includes(tool),
	);
	if (own) return own.title;
	const app = composioApp(tool);
	if (!app) return tool;
	return tool === `composio.${app}`
		? `All of ${app}`
		: `${app} · ${actionWords(tool)}`;
}

/** The grants that name this app or one of its actions. */
export function appGrants(grants: Grant[], app: string): Grant[] {
	return grants.filter((g) => composioApp(g.tool) === app);
}

/** An app's actions in the allow list's two columns: reads, then writes with destructive ones last. */
export function actionColumns<T extends { name: string; column: string }>(
	actions: T[],
	filter = "",
): { read: T[]; write: T[] } {
	const q = filter.trim().toLowerCase();
	const shown = actions.filter((a) => !q || a.name.toLowerCase().includes(q));
	return {
		read: shown.filter((a) => a.column === "read"),
		write: [
			...shown.filter((a) => a.column === "write"),
			...shown.filter((a) => a.column === "destructive"),
		],
	};
}

/**
 * What an app's allow list lets run without asking, as a sentence for its summary lines; null when
 * every action asks. Only shown: a destructive action always asks, so a tick on one isn't counted.
 */
export function unaskedSummary(
	actions: { id: string; column: string }[],
	allowed: string[],
): string | null {
	const on = new Set(allowed);
	const ticked = actions.filter(
		(a) => a.column !== "destructive" && on.has(a.id),
	);
	if (ticked.length === 0) return null;
	const changes = ticked.filter((a) => a.column === "write").length;
	const runs = (n: number) => (n === 1 ? "runs" : "run");
	if (changes > 0)
		return `${ticked.length} of ${actions.length} actions ${runs(ticked.length)} without asking, including ${changes} ${changes === 1 ? "change" : "changes"}.`;
	const reads = actions.filter((a) => a.column === "read").length;
	return ticked.length === reads
		? "Reads run without asking; changes ask first."
		: `${ticked.length} of ${reads} reads ${runs(ticked.length)} without asking; changes ask first.`;
}

/** The allow list with one action ticked or unticked, sorted as the core returns it. */
export function toggled(allowed: string[], id: string, on: boolean): string[] {
	const next = new Set(allowed);
	if (on) next.add(id);
	else next.delete(id);
	return [...next].sort();
}

/**
 * The live grants that name this agent itself, soonest to end first. Only shown, never decided on:
 * grants to its owner or team may reach it too, and the core alone resolves them.
 */
export function agentGrants(agentId: string, grants: Grant[]): Grant[] {
	return grants
		.filter(
			(g) =>
				g.state === "active" &&
				g.principal.kind === "agent" &&
				g.principal.id === agentId,
		)
		.sort((a, b) => a.expires_at.localeCompare(b.expires_at));
}

/** One grant as a line in Home's Access view. */
export type AccessRow = {
	id: string;
	kind: "approved" | "expired";
	title: string;
	detail: string;
};

/** Every grant as a line: live ones soonest to end first, then the latest to have ended. */
export function accessRows(
	grants: Grant[],
	names: Directory,
	day: (iso: string) => string,
): AccessRow[] {
	const live = grants
		.filter((g) => g.state === "active")
		.sort((a, b) => a.expires_at.localeCompare(b.expires_at));
	const ended = grants
		.filter((g) => g.state !== "active")
		.sort((a, b) => b.expires_at.localeCompare(a.expires_at));
	const rows = [...live, ...ended].map(
		(g): AccessRow => ({
			id: g.id,
			kind: g.state === "active" ? "approved" : "expired",
			title: `${principalName(g.principal, names)} · ${toolTitle(g.tool)}`,
			detail:
				g.state === "active"
					? `Until ${day(g.expires_at)} · allowed by ${g.granted_by.name}`
					: `Ended ${day(g.expires_at)}`,
		}),
	);
	// "Use a browser" is five grants made together; one line says it.
	const seen = new Set<string>();
	return rows.filter((r) => {
		const key = `${r.kind}|${r.title}|${r.detail}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

export const MAX_DAYS = 90;
export const expiryChoices = [1, 7, 30, 90] as const;

/** When a grant made now for `days` ends, never past the core's 90-day limit. */
export function expiresAt(days: number, now = new Date()): string {
	const d = Math.min(Math.max(Math.round(days), 1), MAX_DAYS);
	// A minute short of the limit, so a clock a little ahead of the core's isn't refused.
	const margin = d === MAX_DAYS ? 60_000 : 0;
	return new Date(now.getTime() + d * 86_400_000 - margin).toISOString();
}

export type Access = "manage" | "not_admin";

/**
 * Whether to show the grant controls. Only admins see them, and a 403 from the core means the same.
 * This only shapes the page: the core decides every grant change on its own.
 */
export function grantsAccess(
	me: Pick<Me, "is_admin">,
	error?: unknown,
): Access {
	if (!me.is_admin) return "not_admin";
	if (error instanceof ApiError && error.status === 403) return "not_admin";
	return "manage";
}

/** Live grants first, soonest to end at the top, then the expired. */
const liveFirst = (a: Grant, b: Grant) =>
	a.state === b.state
		? a.expires_at.localeCompare(b.expires_at)
		: a.state === "active"
			? -1
			: 1;

/** Expired first, then soonest to end: the grant that gives out first. */
const weakestFirst = (a: Grant, b: Grant) =>
	a.state === b.state
		? a.expires_at.localeCompare(b.expires_at)
		: a.state === "expired"
			? -1
			: 1;

/**
 * A tile's grants as rows, one per principal, so the five browser grants show and go as one. Each
 * row leads with its weakest grant (an expired one, else the soonest to end), so a row whose grants
 * end at different times shows when it first stops working, and offers Allow again once any part
 * has lapsed. Rows are ordered live first, soonest to end.
 * ponytail: a row missing a tool outright (a revoke that failed during rollback) still leads with a
 * live grant; it shows as a row to remove, and Allow again completes it.
 */
export function toolRows(grants: Grant[], tools: readonly string[]): Grant[][] {
	const rows = new Map<string, Grant[]>();
	for (const g of grants.filter((g) => tools.includes(g.tool))) {
		const key = principalKey(g.principal);
		rows.set(key, [...(rows.get(key) ?? []), g]);
	}
	return [...rows.values()]
		.map((row) => row.sort(weakestFirst))
		.sort((a, b) => liveFirst(a[0], b[0]));
}

type GrantCalls = {
	create: (grant: NewGrant) => Promise<Grant>;
	revoke: (id: string) => Promise<void>;
};

/**
 * Grants each tool to one principal, one call each since the core takes one tool per grant. A tool
 * they already have a live grant for (from `existing`) is renewed, revoked and made again, so all
 * of a tile's grants end together on the date chosen. A conflict with no live grant to renew counts
 * as allowed; if every tool conflicts so, it is thrown. Any other failure revokes the grants made
 * here, then is thrown.
 * ponytail: a renewal's old grant is already revoked if a later call fails; the row then shows
 * what is left, and Allow again completes it.
 */
export async function allowAll(
	calls: GrantCalls,
	tools: readonly string[],
	grant: Omit<NewGrant, "tool">,
	existing: Grant[] = [],
): Promise<void> {
	const made: string[] = [];
	let conflict: ApiError | null = null;
	const who = principalKey(grant.principal);
	try {
		for (const tool of tools) {
			try {
				made.push((await calls.create({ ...grant, tool })).id);
			} catch (e) {
				if (!(e instanceof ApiError && e.code === "conflict")) throw e;
				const old = existing.find(
					(g) =>
						g.tool === tool &&
						g.state === "active" &&
						principalKey(g.principal) === who,
				);
				if (!old) {
					conflict = e;
					continue;
				}
				await calls.revoke(old.id);
				made.push((await calls.create({ ...grant, tool })).id);
			}
		}
	} catch (e) {
		// ponytail: a revoke that fails here leaves its grant, which shows as a row to remove.
		await Promise.allSettled(made.map((id) => calls.revoke(id)));
		throw e;
	}
	if (made.length === 0 && conflict) throw conflict;
}

/** Revokes every grant of a row; one already gone counts as revoked. Throws the first failure. */
export async function revokeAll(
	calls: Pick<GrantCalls, "revoke">,
	ids: string[],
): Promise<void> {
	const results = await Promise.allSettled(ids.map((id) => calls.revoke(id)));
	for (const r of results)
		if (
			r.status === "rejected" &&
			!(r.reason instanceof ApiError && r.reason.status === 404)
		)
			throw r.reason;
}

/** Who a grant is for, by kind and id; a grant names its principal by id only. */
export type Directory = Map<string, string>;

export const principalKey = (p: GrantPrincipal) => `${p.kind}:${p.id}`;

/** Who a grant is for; an agent the viewer can't list (another member's) is never shown by id. */
export function principalName(p: GrantPrincipal, names: Directory): string {
	return names.get(principalKey(p)) ?? (p.kind === "agent" ? "An agent" : p.id);
}

/** Names for the teams and agents the viewer can list, keyed as grants name them. */
export function knownNames(teams: TeamRef[], agents: Agent[]): Directory {
	return new Map([
		...teams.map(
			(t) => [principalKey({ kind: "team", id: t.id }), t.name] as const,
		),
		...agents.map(
			(a) => [principalKey({ kind: "agent", id: a.id }), agentName(a)] as const,
		),
	]);
}

export const kindLabel: Record<GrantPrincipal["kind"], string> = {
	member: "Person",
	team: "Team",
	agent: "Agent",
};

/** One field of a trigger's config form, read from the type's JSON Schema. */
export type ConfigField = {
	name: string;
	title: string;
	description: string;
	kind: "text" | "number" | "boolean";
	required: boolean;
};

/**
 * The simple fields of a trigger type's config schema: text, numbers and yes/no, required ones
 * first. Anything nested is left out; Composio checks the config when the trigger is set.
 */
export function configFields(schema: unknown): ConfigField[] {
	if (!schema || typeof schema !== "object") return [];
	const s = schema as { properties?: unknown; required?: unknown };
	const props =
		s.properties && typeof s.properties === "object"
			? (s.properties as Record<string, Record<string, unknown>>)
			: {};
	const required = new Set(
		Array.isArray(s.required) ? s.required.map(String) : [],
	);
	const out: ConfigField[] = [];
	for (const [name, p] of Object.entries(props)) {
		const type = p && typeof p === "object" ? p.type : undefined;
		const kind =
			type === "string"
				? "text"
				: type === "number" || type === "integer"
					? "number"
					: type === "boolean"
						? "boolean"
						: null;
		if (!kind) continue;
		out.push({
			name,
			title: typeof p.title === "string" ? p.title : name,
			description: typeof p.description === "string" ? p.description : "",
			kind,
			required: required.has(name),
		});
	}
	return out.sort((a, b) => Number(b.required) - Number(a.required));
}

/** A trigger's config in one short line: `labelIds INBOX, query from:clients`. */
export function configSummary(config: Record<string, unknown>): string {
	const line = Object.entries(config)
		.filter(
			([, v]) => ["string", "number", "boolean"].includes(typeof v) && v !== "",
		)
		.map(([k, v]) => `${k} ${String(v)}`)
		.join(", ");
	return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}
