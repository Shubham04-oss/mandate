import type { Scene } from "#/components/auth/auth-layout.tsx";
import type {
	Agent,
	Dm,
	InboxItem,
	Me,
	Person,
	Room,
	TeamMember,
} from "#/lib/api/index.ts";
import type { AvatarId } from "#/lib/avatars.ts";

/** The painted scenes a team's tile shows, one per team, the same every time. */
const covers: readonly Scene[] = [
	"galaxy-tilted",
	"nebula-ring",
	"eclipse-corona",
	"cluster-violet",
	"galaxy-tilted-close",
];

/** A team's cover, chosen by its id so it never changes between visits. */
export function teamScene(teamId: string): Scene {
	let h = 0;
	for (const c of teamId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
	return covers[h % covers.length];
}

/** The team the Team view shows: the picked one while the viewer is still in it, else the first. */
export function currentTeam(
	teams: Me["teams"],
	picked: string,
): Me["teams"][number] | null {
	const sorted = [...teams].sort((a, b) => a.name.localeCompare(b.name));
	return sorted.find((t) => t.id === picked) ?? sorted[0] ?? null;
}

export type Space = {
	/** `personal`, or the team's id. */
	id: string;
	name: string;
	/** Something of this team waits on the viewer. */
	needsYou: boolean;
};

/** The space switcher: Personal, then each of the viewer's teams by name. */
export function spaces(teams: Me["teams"], needs: InboxItem[]): Space[] {
	return [
		{ id: "personal", name: "Personal", needsYou: false },
		...[...teams]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((t) => ({
				id: t.id,
				name: t.name,
				needsYou: needs.some((n) => n.team?.id === t.id),
			})),
	];
}

/** A teammate's own agent, as the directory finds it. */
export type MateAgent = {
	id: string;
	name: string;
	character: AvatarId;
	owner: Pick<Person, "id" | "name">;
};

export type AgentChip =
	| { kind: "own"; agent: Agent }
	| { kind: "mate"; agent: MateAgent };

/** The Agents section: the viewer's own agents first, then the team's people's agents. */
export function agentChips(
	agents: Agent[],
	viewer: string,
	mates: MateAgent[],
): AgentChip[] {
	return [
		...agents
			.filter((a) => a.kind === "personal" && a.owner?.id === viewer)
			.map((agent): AgentChip => ({ kind: "own", agent })),
		...mates
			.filter((m) => m.owner.id !== viewer)
			.map((agent): AgentChip => ({ kind: "mate", agent })),
	];
}

/** How many agent chips show before "+N". */
export const AGENTS_SHOWN = 4;

/** The chips that show: all once opened, or when a "+1" would hide only one; else the first few. */
export const shownChips = (chips: AgentChip[], all: boolean): AgentChip[] =>
	all || chips.length <= AGENTS_SHOWN + 1
		? chips
		: chips.slice(0, AGENTS_SHOWN);

/** The team's bots the viewer sees: running ones and paused ones (dimmed), not ones turned off. */
export const teamBots = (agents: Agent[], teamId: string): Agent[] =>
	agents.filter(
		(a) =>
			a.kind === "team" && a.owner?.id === teamId && (a.enabled || a.paused),
	);

/** A bot's state as the core knows it: paused, or idle. No invented progress. */
export const botState = (bot: Agent): "Paused" | "Idle" =>
	!bot.enabled && bot.paused ? "Paused" : "Idle";

/** What Jump offers: rooms only once the core serves them (ORY-236). */
export const jumpLabel = (rooms: Room[] | null): string =>
	rooms ? "Jump to a room, person or agent" : "Jump to a person or agent";

/** The team's rooms by name; none when the core doesn't serve rooms yet. */
export const teamRooms = (rooms: Room[], teamId: string): Room[] =>
	rooms
		.filter((r) => r.team?.id === teamId)
		.sort((a, b) => a.name.localeCompare(b.name));

export type DmRow = {
	person: Pick<Person, "id" | "name"> & Partial<Pick<Person, "avatar_url">>;
	/** The DM, once one of the two opened it. */
	dm: Dm | null;
	unread: number;
	/** Gold: something from this person waits on the viewer. */
	needsYou: boolean;
};

/**
 * The Direct messages section: each of the team's people with their DM, if any, so a row with none
 * yet opens one. When the team's people couldn't load, the DMs alone.
 * ponytail: the inbox's owner is the only per-person "needs you" signal the web has.
 */
export function dmRows(
	dms: Dm[],
	members: TeamMember[] | null,
	viewer: string,
	needs: InboxItem[],
): DmRow[] {
	const waits = (id: string) => needs.some((n) => n.owner?.id === id);
	const people: DmRow["person"][] = members
		? members.filter((m) => m.id !== viewer)
		: dms.map((d) => d.with);
	return people
		.map((person) => {
			const dm = dms.find((d) => d.with.id === person.id) ?? null;
			return {
				person,
				dm,
				unread: dm?.unread ?? 0,
				needsYou: waits(person.id),
			};
		})
		.sort((a, b) => a.person.name.localeCompare(b.person.name));
}

/** "N people · their agents · M bots", as a room's header says who is in it. */
export function roomSubtitle(people: number, bots: number): string {
	const ppl = `${people} ${people === 1 ? "person" : "people"}`;
	return `${ppl} · their agents · ${bots} ${bots === 1 ? "bot" : "bots"}`;
}
