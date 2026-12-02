import { type FeedEntry, feedOutcome, foldActivity } from "#/lib/activity.ts";
import {
	type Activity,
	type Agent,
	ApiError,
	type Approval,
	type Conversation,
	type DirectoryNode,
	type DirectoryResolution,
	type Grant,
	type Me,
	type Page,
	type Team,
} from "#/lib/api/index.ts";
import { nodeName } from "#/lib/directory.ts";
import { errorText, fallback } from "#/lib/errors.ts";
import { manages } from "#/lib/people.ts";
import { type Mandates, mandatesFor } from "#/lib/team-space.ts";

/**
 * What an agent's profile and the All agents page show. None of it is access control: the core
 * decides what each viewer sees and may change, and these only read its answers.
 */

/** How far back the profile counts: the last 7 days. */
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Activity pages read for the week, 50 steps each (core/src/api/org.rs `PAGE`). */
const WEEK_PAGES = 5;

/**
 * The activity back to a week ago, newest first: page after page until one reaches past it or
 * there are no more. `complete` is false when it stopped before the week's start.
 * ponytail: at most 5 pages (250 steps); a busier week is counted from its newest 250.
 */
export async function loadWeek(
	page: (cursor?: string) => Promise<Page<Activity>>,
	now = new Date(),
): Promise<{ items: Activity[]; complete: boolean }> {
	const since = now.getTime() - WEEK_MS;
	const items: Activity[] = [];
	let cursor: string | undefined;
	for (let i = 0; i < WEEK_PAGES; i++) {
		const p = await page(cursor);
		items.push(...p.items);
		const oldest = p.items.at(-1);
		if (!p.next || !oldest || Date.parse(oldest.at) < since)
			return { items, complete: true };
		cursor = p.next;
	}
	return { items, complete: false };
}

/** One agent's feed rows in the last 7 days, one row per ask, as Activity folds them. */
export function agentFeed(
	items: Activity[],
	agentId: string,
	now = new Date(),
): FeedEntry[] {
	const since = now.getTime() - WEEK_MS;
	return foldActivity(items).filter(
		(e) => e.main.agent.id === agentId && Date.parse(e.main.at) >= since,
	);
}

export type WeekCounts = {
	/** Rows where something ran. */
	runs: number;
	/** Rows that asked first. */
	asks: number;
	/** Rows whose ask was approved, or whose run spent an approval. */
	approvals: number;
	/** Rows Activity's "Denied or refused" filter shows: refused, denied or expired. */
	refusals: number;
};

/** The week's counts, from the rows `agentFeed` gives. */
export function weekCounts(rows: FeedEntry[]): WeekCounts {
	const counts: WeekCounts = { runs: 0, asks: 0, approvals: 0, refusals: 0 };
	for (const e of rows) {
		const ask = e.steps.find((s) => s.decision === "ask");
		if (e.main.decision === "run") counts.runs++;
		if (ask) counts.asks++;
		if (e.main.approved_by || ask?.outcome === "approved") counts.approvals++;
		if (feedOutcome(e) === "denied") counts.refusals++;
	}
	return counts;
}

/** The agent's newest step among those loaded, or null. */
export const lastActive = (items: Activity[], agentId: string) =>
	items.find((a) => a.agent.id === agentId) ?? null;

export type AgentStatus =
	| "running"
	| "waiting"
	| "idle"
	| "paused"
	| "disabled";

export const statusLabel: Record<AgentStatus, string> = {
	running: "Running",
	waiting: "Waiting for approval",
	idle: "Idle",
	paused: "Paused",
	disabled: "Disabled",
};

/**
 * What an agent is doing, from what the core already says: disabled, an ask for it pending, or
 * one of its chats working. `chats` are the viewer's own, so pass them only for the viewer's agent.
 * ponytail: a team bot's runs aren't listed anywhere yet, so a bot shows running only once the
 * core says so.
 */
export function agentStatus(
	agent: Agent,
	pending: Approval[],
	chats: Conversation[],
): AgentStatus {
	if (!agent.enabled) return agent.paused ? "paused" : "disabled";
	if (
		pending.some((a) => a.agent.id === agent.id) ||
		chats.some((c) => c.state === "waiting")
	)
		return "waiting";
	if (chats.some((c) => c.state === "working")) return "running";
	return "idle";
}

/** Whose an agent is, under its name: "Your agent", "Ada's agent", "Bot of Engineering". */
export function ownerLine(agent: Agent, viewer: string): string {
	if (!agent.owner || agent.kind === null) return "No longer in use";
	if (agent.kind === "team") return `Bot of ${agent.owner.name}`;
	return agent.owner.id === viewer
		? "Your agent"
		: `${agent.owner.name}'s agent`;
}

/** Whether the agent is the viewer's own operator. */
export const isOwn = (agent: Agent, viewer: string) =>
	agent.kind === "personal" && agent.owner?.id === viewer;

/**
 * Whether to offer a rename: its owner, or an org owner or admin, as the core allows. Only a hint;
 * the core decides, and a refusal turns the form read-only.
 */
export const offersRename = (agent: Agent, me: Pick<Me, "person" | "role">) =>
	agent.kind !== null && (manages(me.role) || isOwn(agent, me.person.id));

/**
 * An agent the viewer can't use, as the directory shows it, for a read-only profile. The directory
 * leaves disabled agents out, so one it finds is enabled.
 */
export function directoryAgent(n: DirectoryNode): Agent | null {
	if (n.kind !== "agent") return null;
	const owner = n.owner
		? n.owner.kind === "member"
			? { id: n.owner.id, name: n.owner.name, email: null }
			: { id: n.owner.id, name: n.owner.name }
		: null;
	return {
		id: n.id,
		name: nodeName(n),
		kind: n.agent_kind ?? null,
		owner,
		enabled: true,
	};
}

/**
 * The agent a profile shows: from the agents the viewer may use, else (anyone else's, opened from
 * search) as the directory shows it. Neither knowing it is a 404.
 */
export async function findAgent(
	id: string,
	from: {
		agents: () => Promise<{ items: Agent[] }>;
		byId: (kind: "agent", id: string) => Promise<DirectoryResolution>;
	},
): Promise<Agent> {
	const usable = (await from.agents()).items.find((a) => a.id === id);
	if (usable) return usable;
	const r = await from.byId("agent", id);
	const known = r.status === "resolved" ? directoryAgent(r.pick) : null;
	if (!known) throw new ApiError("not_found", "Not found.", 404);
	return known;
}

/** Why a profile, or the list of agents, can't be shown. */
export function profileError(e: unknown, what: "agent" | "list"): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 404 && what === "agent")
		return "This agent doesn't exist, or you can't see it.";
	if (e.status === 403)
		return what === "agent"
			? "You don't have access to this agent."
			: "You don't have access to the agents here.";
	return errorText(e);
}

/** The team a bot belongs to, or null for any other agent. */
export const botTeam = (agent: Agent): string | null =>
	agent.kind === "team" && agent.owner ? agent.owner.id : null;

/**
 * Whether to offer a bot's Pause, Resume and description: the core's `can_manage` hint for its
 * team (org owners and admins, and the team's admins). The core decides; a 403 hides them.
 */
export const managesBot = (agent: Agent, teams: Team[] | null) => {
	const team = botTeam(agent);
	return team !== null && !!teams?.some((t) => t.id === team && t.can_manage);
};

/**
 * Whether Ask starts a chat with this bot: the core lets only its team's members speak to it
 * (core/src/api/conversations.rs `usable`), and the viewer's teams say who they are.
 */
export const asksBot = (agent: Agent, me: Pick<Me, "teams">) => {
	const team = botTeam(agent);
	return team !== null && me.teams.some((t) => t.id === team);
};

/** A bot's own grants in the three plain lines; grants to its team reach it too, shown there. */
export const botMandates = (
	grants: Grant[],
	agent: Pick<Agent, "id">,
): Mandates => mandatesFor(grants, { kind: "agent", id: agent.id });

/** This agent's asks among those loaded, each once, newest first. */
export function agentApprovals(
	approvals: Approval[],
	agentId: string,
): Approval[] {
	const seen = new Set<string>();
	return approvals
		.filter((a) => {
			if (a.agent.id !== agentId || seen.has(a.id)) return false;
			seen.add(a.id);
			return true;
		})
		.sort((a, b) => b.requested_at.localeCompare(a.requested_at));
}

/** A profile's tabs past the overview, kept in the address. */
export const profileTabs = [
	"runs",
	"schedules",
	"mandates",
	"approvals",
	"settings",
] as const;
export type ProfileTab = (typeof profileTabs)[number];
export type ProfileSearch = { tab?: ProfileTab };

export function readProfileSearch(
	search: Record<string, unknown>,
): ProfileSearch {
	const tab = profileTabs.find((t) => t === search.tab);
	return tab ? { tab } : {};
}
