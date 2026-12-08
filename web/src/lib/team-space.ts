import { agentName, type FeedEntry, foldActivity } from "#/lib/activity.ts";
import {
	type Activity,
	type Agent,
	ApiError,
	type Grant,
	type GrantPrincipal,
	type InboxItem,
	type TeamDetail,
	type TeamMember,
	type ToolApp,
} from "#/lib/api/index.ts";
import { type AvatarId, type AvatarState, avatarFor } from "#/lib/avatars.ts";
import { errorText, fallback, waitFor } from "#/lib/errors.ts";
import { principalKey, toolTitle } from "#/lib/grants.ts";
import {
	chipOf,
	type NeedsYouSearch,
	rowLine,
	sourceOf,
} from "#/lib/needs-you.ts";

/**
 * What a team's space shows (ORY-195, ORY-204). None of it is access control: the core decides
 * what each viewer may see and change, and these only sort its answers.
 */

/**
 * The tabs (ORY-234). Mandates isn't in the row: it opens from Team bots, which stays lit, and its
 * address is kept so old links still open it. `members`, `bots` and `apps` (now Connected) keep their
 * old names for the same reason.
 * ponytail: the artboard's Team chat tab comes with team rooms; Activity isn't on the artboard but stays.
 */
export const teamTabs = [
	"overview",
	"members",
	"agents",
	"bots",
	"conversations",
	"memory",
	"apps",
	"activity",
	"mandates",
] as const;
export type TeamTab = (typeof teamTabs)[number];
export const rowTabs: TeamTab[] = [
	"overview",
	"members",
	"agents",
	"bots",
	"conversations",
	"memory",
	"apps",
	"activity",
];
export const teamTabLabel: Record<TeamTab, string> = {
	overview: "Overview",
	members: "Teammates",
	agents: "Their agents",
	bots: "Team bots",
	conversations: "Conversations",
	memory: "Memory",
	apps: "Connected",
	activity: "Activity",
	mandates: "Mandates",
};
/** The tab the row lights: Mandates belongs to Team bots. */
export const litTab = (tab: TeamTab): TeamTab =>
	tab === "mandates" ? "bots" : tab;

/** The tab, kept in the address so a link or Back opens the same one. */
export type TeamSearch = { tab?: Exclude<TeamTab, "overview"> };

export function readTeamSearch(search: Record<string, unknown>): TeamSearch {
	const tab = teamTabs.find((t) => t !== "overview" && t === search.tab);
	return tab && tab !== "overview" ? { tab } : {};
}

const count = (n: number, one: string, many: string) =>
	`${n} ${n === 1 ? one : many}`;

/** "6 people · 8 agents · 4 bots": the team's size; a part the page doesn't know is left out. */
export function teamMeta(
	people: number,
	agents: number | null,
	bots: number | null,
): string {
	return [
		count(people, "person", "people"),
		agents === null ? null : count(agents, "agent", "agents"),
		bots === null ? null : count(bots, "bot", "bots"),
	]
		.filter(Boolean)
		.join(" · ");
}

/** The first word of a name, how a chat asks for someone ("Ask Kabir"). */
export const firstName = (name: string): string =>
	name.trim().split(/\s+/)[0] || name;

/** A face's letter when there is no picture: the first letter or digit, so an emoji is never split. */
export const initialOf = (name: string): string =>
	(name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();

/** The painted scenes a team's tile may show (`assets/scenes`). */
export const teamScenes = [
	"galaxy-tilted",
	"galaxy-tilted-close",
	"nebula-ring",
	"eclipse-corona",
	"cluster-violet",
] as const;
export type TeamScene = (typeof teamScenes)[number];

/** A team's cover: one scene chosen by its id, the same every time. */
export function teamScene(id: string): TeamScene {
	let h = 0;
	for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
	return teamScenes[h % teamScenes.length];
}

/** A teammate's own agent, as far as the web knows it. */
export type TeammateAgent = {
	/** Null when the core doesn't say which agent is theirs (anyone's but the viewer's, for now). */
	id: string | null;
	name: string;
	character: AvatarId;
	state: AvatarState;
};
export type Teammate = {
	member: TeamMember;
	you: boolean;
	agent: TeammateAgent;
};

/**
 * Each member with their personal agent. Only the viewer's own is known (from the agents they may
 * use); the core lists no one else's, so theirs shows by owner, drawn by its default character,
 * idle: nothing about it is invented.
 * ponytail: once the core names each member's personal agent (id, name, avatar, run state), use it here.
 */
/** A teammate's own agent as the directory found it, by member id (the sidebar looks it up the same way). */
export type FoundAgents = Record<string, { id: string; name: string }>;

export function teammates(
	team: TeamDetail,
	viewer: string,
	usable: Agent[],
	found: FoundAgents = {},
): Teammate[] {
	const own = usable.find(
		(a) => a.kind === "personal" && a.owner?.id === viewer,
	);
	return team.members.map((m) => {
		const you = m.id === viewer;
		const agent: TeammateAgent =
			you && own
				? {
						id: own.id,
						name: agentName(own),
						character: avatarFor(own),
						state: own.enabled ? "idle" : "sleeping",
					}
				: found[m.id] && !you
					? {
							id: found[m.id].id,
							name: found[m.id].name,
							// ponytail: the directory has no avatar or state (ORY-241): the default character, idle
							character: avatarFor({ id: found[m.id].id }),
							state: "idle",
						}
					: {
							id: null,
							name: you ? "Your agent" : `${firstName(m.name)}'s agent`,
							character: avatarFor({ id: m.id }),
							state: "idle",
						};
		return { member: m, you, agent };
	});
}

/** Teammates whose name or email has a word starting with what was typed. */
export function findTeammates(list: Teammate[], q: string): Teammate[] {
	const want = q.trim().toLowerCase();
	if (!want) return list;
	return list.filter((t) =>
		[t.member.name, t.member.email ?? "", t.agent.name].some((s) =>
			s
				.toLowerCase()
				.split(/[\s@.]+/)
				.some((w) => w.startsWith(want)),
		),
	);
}

/** One agent card in Their agents: a teammate's, or one of the viewer's own. */
export type AgentCard = {
	key: string;
	name: string;
	/** Whose it is: the teammate, or "Yours". */
	owner: string;
	character: AvatarId;
	state: AvatarState;
	yours: boolean;
};

/**
 * The team's agents: each teammate's, then the viewer's own personal agents (only when they are in
 * the team). A teammate's shows by owner while the core doesn't name it (see `teammates`).
 */
export function teamAgents(
	mates: Teammate[],
	viewer: string,
	usable: Agent[],
): AgentCard[] {
	const theirs: AgentCard[] = mates
		.filter((t) => !t.you)
		.map((t) => ({
			key: t.member.id,
			name: t.agent.name,
			owner: t.agent.id ? `${firstName(t.member.name)}'s agent` : t.member.name,
			character: t.agent.character,
			state: t.agent.state,
			yours: false,
		}));
	const self = mates.find((t) => t.you);
	if (!self) return theirs;
	const own = usable.filter(
		(a) => a.kind === "personal" && a.owner?.id === viewer,
	);
	const yours: AgentCard[] = own.length
		? own.map((a) => ({
				key: a.id,
				name: agentName(a),
				owner: "Yours",
				character: avatarFor(a),
				state: a.enabled ? "idle" : "sleeping",
				yours: true,
			}))
		: [
				{
					key: self.member.id,
					name: self.agent.name,
					owner: "Yours",
					character: self.agent.character,
					state: self.agent.state,
					yours: true,
				},
			];
	return [...theirs, ...yours];
}

/** The Their agents filter: everyone's, teammates' only, or the viewer's own. */
export type AgentFilter = "all" | "theirs" | "yours";
export const agentFilters: AgentFilter[] = ["all", "theirs", "yours"];
export const agentFilterLabel: Record<AgentFilter, string> = {
	all: "All",
	theirs: "Teammates'",
	yours: "Yours",
};
export const filterAgents = <T extends { yours: boolean }>(
	list: T[],
	f: AgentFilter,
): T[] =>
	f === "all" ? list : list.filter((a) => a.yours === (f === "yours"));

/** What in this team waits on the viewer, from their inbox. */
export const teamNeeds = (items: InboxItem[], team: string): InboxItem[] =>
	items.filter((i) => i.tab === "needs_you" && i.team?.id === team);

/** A waiting item's words on the team page: what it wants, then whose agent and for whom. */
export function needWords(item: InboxItem): { title: string; line: string } {
	return {
		title: rowLine(item).title,
		line: [item.agent?.name, item.owner ? `For ${item.owner.name}` : null]
			.filter(Boolean)
			.join(" · "),
	};
}

/** Where Needs you opens a waiting item: its type, and an approval itself. */
export function needSearch(item: InboxItem): NeedsYouSearch {
	const type = chipOf(item.type);
	return {
		...(type ? { type } : {}),
		...(item.type === "approval" || item.type === "question"
			? { open: sourceOf(item) }
			: {}),
	};
}

/** How a bot is drawn: asleep while it's off, else idle (the core reports no run state for bots yet). */
export const botAvatarState = (
	b: Pick<Agent, "enabled" | "paused">,
): AvatarState => (b.enabled ? "idle" : "sleeping");

/** How an app reaches the team: one shared account, or each member's own. */
export function appLine(app: ToolApp): string {
	if (!app.state) return "Off";
	const how =
		app.state.mode === "org"
			? "Shared account"
			: "Each member connects their own";
	return app.state.connected ? `${how} · Connected` : how;
}

/** Why the org's apps can't be shown. */
export function appsError(e: unknown): string {
	if (e instanceof ApiError && e.status === 503 && !e.signedOut)
		return "Apps aren't set up here yet.";
	if (e instanceof ApiError && e.status === 403 && !e.signedOut)
		return "Only admins can see this org's apps.";
	return errorText(e);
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

/** The team's feed rows (one per ask): every row the core returns, as it scopes `?team=` itself. */
export const teamFeed = (items: Activity[]): FeedEntry[] => foldActivity(items);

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

/** At most this many team tiles; past it, "Join or create a team" moves to the heading. */
export const TEAM_TILES = 3;

/**
 * The Overview's other teams: the viewer's teams but the one open, at most `TEAM_TILES`, and
 * whether the join tile still fits beside them (else it is a button in the heading).
 */
export function otherTeams<T extends { id: string }>(
	teams: T[],
	current: string,
): { tiles: T[]; more: boolean; joinTile: boolean } {
	const others = teams.filter((t) => t.id !== current);
	return {
		tiles: others.slice(0, TEAM_TILES),
		more: others.length > TEAM_TILES,
		joinTile: others.length < TEAM_TILES,
	};
}
