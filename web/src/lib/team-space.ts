import { type FeedEntry, foldActivity } from "#/lib/activity.ts";
import {
	type Activity,
	type Agent,
	ApiError,
	type Grant,
	type GrantPrincipal,
	type TeamDetail,
} from "#/lib/api/index.ts";
import { errorText, fallback, waitFor } from "#/lib/errors.ts";
import { principalKey, toolTitle } from "#/lib/grants.ts";

/**
 * What a team's space shows (ORY-195, ORY-204). None of it is access control: the core decides
 * what each viewer may see and change, and these only sort its answers.
 */

export const teamTabs = ["overview", "bots", "mandates", "members"] as const;
export type TeamTab = (typeof teamTabs)[number];
export const teamTabLabel: Record<TeamTab, string> = {
	overview: "Overview",
	bots: "Bots",
	mandates: "Mandates",
	members: "Members",
};

/** The tab, kept in the address so a link or Back opens the same one. */
export type TeamSearch = { tab?: Exclude<TeamTab, "overview"> };

export function readTeamSearch(search: Record<string, unknown>): TeamSearch {
	return search.tab === "bots" ||
		search.tab === "mandates" ||
		search.tab === "members"
		? { tab: search.tab }
		: {};
}

/** On; off because its team paused it (its team can resume it); or turned off outside its team. */
export type BotStatus = "active" | "paused" | "off";
export const botStatusLabel: Record<BotStatus, string> = {
	active: "Active",
	paused: "Paused",
	off: "Turned off",
};

export const botStatus = (a: Pick<Agent, "enabled" | "paused">): BotStatus =>
	a.enabled ? "active" : a.paused === false ? "off" : "paused";

/** The bots someone may ask from the team composer: only those that are on, in the team's order. */
export const askableBots = (bots: Agent[]): Agent[] =>
	bots.filter((b) => b.enabled);

/** Why a team's bots can't be shown. */
export function botsError(e: unknown): string {
	if (e instanceof ApiError && e.status === 403 && !e.signedOut)
		return "Only this team's members and org admins can see its bots.";
	return errorText(e);
}

/** Why a bot wasn't created or changed. */
export function botChangeError(e: unknown): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.code === "invalid_input")
		return "Give the bot a name of 1 to 40 characters and a description of at most 280, with no hidden characters.";
	if (e.status === 403 && !e.signedOut)
		return "Only this team's admins and org admins can change its bots.";
	if (e.status === 404)
		return "This bot was removed, or its team no longer exists.";
	if (e.status === 429)
		return `Too many changes. Try again ${waitFor(e.retryAfter)}.`;
	// 409: a bot turned off outside its team, which the core already says plainly.
	return errorText(e);
}

/** The feed rows (one per ask) where one of this team's bots acted or one of its members asked. */
export function teamFeed(
	items: Activity[],
	bots: Pick<Agent, "id">[],
	members: Pick<TeamDetail["members"][number], "id">[],
): FeedEntry[] {
	const botIds = new Set(bots.map((b) => b.id));
	const memberIds = new Set(members.map((m) => m.id));
	return foldActivity(items).filter(
		(e) => botIds.has(e.main.agent.id) || memberIds.has(e.main.member.id),
	);
}

/** The three plain lines a principal's grants fall into. */
export type MandateLine = "alone" | "asks" | "never";
export const mandateLines: MandateLine[] = ["alone", "asks", "never"];
export const mandateLabel: Record<MandateLine, string> = {
	alone: "Runs alone",
	asks: "Asks first",
	never: "Never",
};

/** One tool on a line; "Use a browser" is five grants shown and revoked as one. */
export type MandateItem = {
	key: string;
	title: string;
	/** When it ends (the soonest of its grants), or when it ended. */
	until: string;
	ids: string[];
};

export type Mandates = Record<MandateLine, MandateItem[]>;

/** The line a grant shows on: a live standing grant runs alone, a live one asks, an ended one never. */
const lineOf = (g: Grant): MandateLine =>
	g.state !== "active" ? "never" : g.standing ? "alone" : "asks";

/**
 * One principal's grants in three lines: live ones soonest to end first, ended ones latest first.
 * Only shown: grants to the team reach its bots too, and the core alone resolves them per call.
 */
export function mandatesFor(grants: Grant[], who: GrantPrincipal): Mandates {
	const key = principalKey(who);
	const out: Mandates = { alone: [], asks: [], never: [] };
	const byTitle = new Map<string, MandateItem>();
	for (const g of grants.filter((g) => principalKey(g.principal) === key)) {
		const line = lineOf(g);
		const title = toolTitle(g.tool);
		const item = byTitle.get(`${line}|${title}`);
		if (item) {
			item.ids.push(g.id);
			if (g.expires_at < item.until) item.until = g.expires_at;
			continue;
		}
		const made = {
			key: `${line}|${title}`,
			title,
			until: g.expires_at,
			ids: [g.id],
		};
		byTitle.set(made.key, made);
		out[line].push(made);
	}
	out.alone.sort((a, b) => a.until.localeCompare(b.until));
	out.asks.sort((a, b) => a.until.localeCompare(b.until));
	out.never.sort((a, b) => b.until.localeCompare(a.until));
	return out;
}

/** How many tools sit on each line across the team and its bots, for the Overview. */
export function mandateCounts(
	grants: Grant[],
	who: GrantPrincipal[],
): Record<MandateLine, number> {
	const counts = { alone: 0, asks: 0, never: 0 };
	for (const p of who) {
		const m = mandatesFor(grants, p);
		for (const line of mandateLines) counts[line] += m[line].length;
	}
	return counts;
}
