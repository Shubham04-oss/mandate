import { agentAvatarState } from "#/components/agent/agent-avatar.tsx";
import { mainAgent, usableAgents } from "#/components/app/sidebar/model.ts";
import {
	activityRow,
	agentName,
	type FeedEntry,
	foldActivity,
	handledToday,
} from "#/lib/activity.ts";
import { agentStatus, isOwn } from "#/lib/agent-profile.ts";
import type {
	Activity,
	Agent,
	Approval,
	Conversation,
	InboxItem,
	InboxType,
	MemberRequest,
} from "#/lib/api/index.ts";
import { appName } from "#/lib/apps.ts";
import { type AvatarState, avatarStateLabel } from "#/lib/avatars.ts";
import { composioApp } from "#/lib/grants.ts";
import { approvalOf, chipOf, rowLine, sourceOf } from "#/lib/needs-you.ts";
import { type Clock, formatWhen } from "#/lib/preferences.ts";
import { nameOf } from "#/lib/requests.ts";
import type { SideSearch } from "#/lib/side-panel.ts";

/** "Thursday, 3 December", as the board writes it. */
export function dateLine(now = new Date()): string {
	const part = (o: Intl.DateTimeFormatOptions) =>
		now.toLocaleDateString("en-GB", o);
	return `${part({ weekday: "long" })}, ${part({ day: "numeric" })} ${part({ month: "long" })}`;
}

/** "Good evening, Ada": the first name only, or none when the core has no name. */
export function greeting(name: string, now = new Date()): string {
	const h = now.getHours();
	const part = h < 12 ? "morning" : h < 17 ? "afternoon" : "evening";
	const first = name.trim().split(/\s+/)[0];
	return first ? `Good ${part}, ${first}` : `Good ${part}`;
}

/** Today's runs for the viewer; null when the activity didn't load. */
export const handledForMe = (
	items: Activity[] | null,
	me: string,
	now = new Date(),
): number | null =>
	items
		? handledToday(
				// an admin sees the org's rows: only the viewer's own count as "your agents"
				items.filter((a) => a.member.id === me),
				now,
			)
		: null;

/** The line under the greeting; a clause whose number didn't load is left out, null when both are. */
export function summaryLine(
	handled: number | null,
	needs: number | null,
): string | null {
	const parts: string[] = [];
	// nothing handled yet is no news
	if (handled)
		parts.push(
			`Your agents handled ${handled} ${handled === 1 ? "thing" : "things"} today.`,
		);
	if (needs !== null)
		parts.push(
			needs === 0
				? "Nothing needs you."
				: `${needs} ${needs === 1 ? "needs" : "need"} you.`,
		);
	return parts.length ? parts.join(" ") : null;
}

/** The viewer's usable agents, the sidebar's main agent first. */
export function homeAgents(
	agents: Agent[],
	viewer: string,
	picked: string,
): Agent[] {
	const main = mainAgent(agents, viewer, picked);
	const usable = usableAgents(agents, viewer);
	return main ? [main, ...usable.filter((a) => a.id !== main.id)] : usable;
}

/** "Your agents": the viewer's own only; a team bot they may use isn't theirs (it stays in the ask box). */
export const yourAgents = (agents: Agent[], viewer: string): Agent[] =>
	agents.filter((a) => isOwn(a, viewer));

/** How an agent stands, as the sidebar tells it; the viewer's chats count only for their own. */
export function agentStanding(
	agent: Agent,
	data: { viewer: string; pending: Approval[]; chats: Conversation[] },
): { state: AvatarState; label: string } {
	const status = agentStatus(
		agent,
		data.pending,
		isOwn(agent, data.viewer) ? data.chats : [],
	);
	const state = agentAvatarState(status);
	// a waiting agent is drawn idle, but must not read as Idle while an approval holds it
	return {
		state,
		label:
			status === "waiting"
				? "Waiting for your approval"
				: avatarStateLabel[state],
	};
}

export type AwayRow = {
	id: string;
	agent: Activity["agent"];
	/** The agent's name, bold at the start; null when the line doesn't start with it. */
	who: string | null;
	what: string;
	app: string;
	when: string;
};

/** The app a tool belongs to, as a quiet word on the row; empty when it has none. */
function appOf(tool: string): string {
	const app = composioApp(tool);
	if (app) return appName(app);
	if (tool.startsWith("slack.")) return "Slack";
	if (tool.startsWith("web.")) return "Web";
	return "";
}

// ponytail: the newest page of activity only (50 rows); an older visit shows what that page holds.
const AWAY_ROWS = 8;

/**
 * "While you were away": the viewer's folded activity since their last visit (the start of today on
 * a first one), newest first. Expects the core's order.
 */
export function awayRows(
	items: Activity[],
	{
		since,
		me,
		now,
		clock = "system",
	}: { since: string | null; me: string; now: Date; clock?: Clock },
): AwayRow[] {
	const start = since
		? Date.parse(since)
		: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	return foldActivity(items.filter((a) => a.member.id === me))
		.filter((e: FeedEntry) => {
			const t = Date.parse(e.main.at);
			return t > start && t <= now.getTime();
		})
		.map((e) => {
			const a = e.main;
			const title = activityRow(a, clock, now, me).title;
			const name = agentName(a.agent);
			const named = title.startsWith(`${name} `);
			return {
				id: e.id,
				agent: a.agent,
				who: named ? name : null,
				what: named ? title.slice(name.length + 1) : title,
				app: appOf(a.tool),
				when: formatWhen(a.at, clock, now),
			};
		});
}

export const awayShown = (rows: AwayRow[]) => rows.slice(0, AWAY_ROWS);

/** The Chats tab: open chats, most recently active first. */
export const recentChats = (chats: Conversation[], limit = 6) =>
	chats
		.filter((c) => !c.archived)
		.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
		.slice(0, limit);

/** A chat's quiet line: its agent and how it stands. */
const chatState: Record<Conversation["state"], string> = {
	working: "Working",
	waiting: "Waiting for you",
	expired: "Expired",
	idle: "",
	failed: "Failed",
};
export const chatLine = (c: Conversation) =>
	[c.agent?.name, chatState[c.state]].filter(Boolean).join(" · ");

/** Where the board's "Skip for now" goes: the next item after `current`, round to the first. */
export function laterItem(ids: string[], current: string): string | null {
	const others = ids.filter((id) => id !== current);
	if (!others.length) return null;
	const at = ids.indexOf(current);
	return ids.slice(at + 1).find((id) => id !== current) ?? others[0];
}

/** The item shown large: the picked one while it still waits, else the first. */
export const currentItem = (items: InboxItem[], picked: string | null) =>
	items.find((i) => i.id === picked) ?? items[0] ?? null;

/** The gold line over the card's title: who asks, or what happened. */
function eyebrow(type: InboxType, who: string | null | undefined): string {
	switch (type) {
		case "approval":
			return who ? `${who} needs your approval` : "Needs your approval";
		case "question":
			return who ? `${who} asks you` : "A teammate asks you";
		case "handoff":
			return who ? `${who} hands you the browser` : "Your turn in the browser";
		case "run_blocked":
			return "A run is blocked";
		case "run_failed":
			return "A run failed";
		case "grant_ending":
			return "Access ends soon";
		default:
			return "Needs you";
	}
}

export type NeedCard = {
	item: InboxItem;
	eyebrow: string;
	title: string;
	sub: string;
	/** Drawn as their agent's character, or as a teammate's initial. */
	face: { agent: { id: string; avatar?: string | null } } | { person: string };
	/** A teammate's question, answered right here; null when it isn't one or isn't loaded. */
	request: MemberRequest | null;
	/** Where "Open" goes: Needs you in the side panel, where approvals are decided. */
	open: { to: "/"; search: SideSearch };
};

/** One needs-you item as the board's card and queue row show it. */
export function needCard(
	item: InboxItem,
	data: { approvals: Approval[]; requests: MemberRequest[]; agents: Agent[] },
): NeedCard {
	const id = sourceOf(item);
	const approval = approvalOf(item, data.approvals);
	const line = rowLine(item, approval);
	const request =
		item.type === "question"
			? (data.requests.find((r) => r.id === id) ?? null)
			: null;
	const agentId = approval?.agent.id ?? item.agent?.id;
	const agent = agentId
		? (data.agents.find((a) => a.id === agentId) ?? { id: agentId })
		: null;
	const asker = request ? nameOf(request.from) : (item.owner?.name ?? null);
	const who = item.type === "question" && asker ? asker : item.agent?.name;
	return {
		item,
		eyebrow: eyebrow(item.type, who),
		title: request?.question ?? line.title,
		sub: line.who,
		face:
			item.type === "question" && asker
				? { person: asker }
				: { agent: agent ?? { id: item.id } },
		request,
		open: {
			to: "/",
			search: {
				side: "needs",
				type: chipOf(item.type),
				...(item.type === "approval" || item.type === "question"
					? { open: id }
					: {}),
			},
		},
	};
}
