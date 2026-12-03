import type { IconName } from "#/components/icons/icon.tsx";
import type {
	Agent,
	Approval,
	Conversation,
	DirectoryNode,
	InboxItem,
	Me,
	TeamMember,
	ToolApp,
} from "#/lib/api/index.ts";
import type { SidebarView } from "#/lib/preferences.ts";

/** A page the sidebar's icon row links to; every one is a link. */
export type Place = {
	label: string;
	icon: IconName;
	to: "/" | "/needs-you" | "/agent/chats" | "/activity";
	/** Lit only on this address itself, not on the pages under it. */
	exact?: boolean;
	count?: number;
};

/**
 * The places the design drops from the list, kept as an icon row under the logo. Needs you is the
 * only count: the core's inbox count of what needs the person.
 */
export const places = (needsYou: number): Place[] => [
	{ label: "Home", icon: "home", to: "/", exact: true },
	{
		label: "Needs you",
		icon: "shield-check",
		to: "/needs-you",
		count: needsYou,
	},
	{ label: "Chats", icon: "chat", to: "/agent/chats" },
	{ label: "Activity", icon: "activity", to: "/activity" },
];

/** The agents the sidebar shows: the viewer's own, then the enabled team bots they may use. */
export function usableAgents(agents: Agent[], viewer: string): Agent[] {
	const own = agents.filter(
		(a) => a.kind === "personal" && a.owner?.id === viewer,
	);
	const bots = agents.filter((a) => a.kind === "team" && a.enabled && a.owner);
	return [...own, ...bots];
}

/** The large agent: the one the viewer picked, while it's still theirs to use, else their own. */
export function mainAgent(
	agents: Agent[],
	viewer: string,
	picked: string,
): Agent | null {
	const usable = usableAgents(agents, viewer);
	return usable.find((a) => a.id === picked) ?? usable[0] ?? null;
}

/** The small row under the main agent: every other usable agent. */
export const helperAgents = (
	agents: Agent[],
	viewer: string,
	main: Agent | null,
): Agent[] => usableAgents(agents, viewer).filter((a) => a.id !== main?.id);

/** Apps on the agent's shelf: turned on for the org and connected for the viewer. */
export const connectedApps = (enabled: ToolApp[]): ToolApp[] =>
	enabled.filter((a) => a.state?.connected);

export type SectionItem = {
	key: string;
	label: string;
	to: "/agent/$conversationId" | "/teams/$teamId";
	params: { conversationId: string } | { teamId: string };
	/** Gold: something here waits on the viewer. */
	needsYou: boolean;
	/** How many things wait, shown beside the dot when more than a dot says. */
	badge?: number;
};

export type SectionKey = "projects" | "pins" | "teams" | "team-projects";

export type Section = {
	key: SectionKey;
	label: string;
	icon: "folder" | "chat" | "people";
	items: SectionItem[];
	/** The core has no such thing yet: a quiet note instead of items. */
	comingSoon?: boolean;
};

/** Pinned chats, in the core's order; gold when an ask in it is the viewer's to decide. */
export function pinnedChats(
	chats: Conversation[],
	pending: Approval[],
): SectionItem[] {
	return chats
		.filter((c) => c.pinned && !c.archived)
		.map((c) => ({
			key: c.id,
			label: c.title,
			to: "/agent/$conversationId",
			params: { conversationId: c.id },
			needsYou: pending.some((a) => a.conversation === c.id && a.can_decide),
		}));
}

/** The viewer's own teams by name, each with how many of its things need them. */
export function teamItems(
	teams: Me["teams"],
	needs: InboxItem[],
): SectionItem[] {
	return [...teams]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((t) => {
			const badge = needs.filter((n) => n.team?.id === t.id).length;
			return {
				key: t.id,
				label: t.name,
				to: "/teams/$teamId",
				params: { teamId: t.id },
				needsYou: badge > 0,
				badge,
			};
		});
}

/** What the sidebar lists under the agents, per view. */
export function sidebarSections(
	view: SidebarView,
	data: {
		teams: Me["teams"];
		chats: Conversation[];
		pending: Approval[];
		needs: InboxItem[];
	},
): Section[] {
	const projects = (key: SectionKey): Section => ({
		key,
		label: "Projects",
		icon: "folder",
		items: [],
		comingSoon: true,
	});
	return view === "personal"
		? [
				projects("projects"),
				{
					key: "pins",
					label: "Pinned chats",
					icon: "chat",
					items: pinnedChats(data.chats, data.pending),
				},
			]
		: [
				{
					key: "teams",
					label: "Teams",
					icon: "people",
					items: teamItems(data.teams, data.needs),
				},
				projects("team-projects"),
			];
}

/** Whether anything of the viewer's teams waits on them, for the gold dot on the Team switch. */
export const teamNeedsYou = (needs: InboxItem[]) =>
	needs.some((n) => n.team !== null);

export type Teammate = { person: TeamMember; teamId: string };

/** A teammate's own agent among directory matches: the personal agent they own, if any. */
export const teammateAgent = (
	nodes: DirectoryNode[],
	person: string,
): DirectoryNode | null =>
	nodes.find(
		(n) =>
			n.kind === "agent" &&
			n.agent_kind === "personal" &&
			n.owner?.kind === "member" &&
			n.owner.id === person,
	) ?? null;

/**
 * Where an agent's icon goes (ORY-234, chat-first): its newest open chat, else a new chat with it.
 * Agents have no page of their own.
 */
export function agentChat(
	agent: Pick<Agent, "id">,
	chats: Conversation[],
):
	| { to: "/agent/$conversationId"; params: { conversationId: string } }
	| { to: "/agent"; search: { with: string } } {
	const latest = chats
		.filter((c) => !c.archived && c.agent?.id === agent.id)
		.sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
	return latest
		? { to: "/agent/$conversationId", params: { conversationId: latest.id } }
		: { to: "/agent", search: { with: agent.id } };
}
