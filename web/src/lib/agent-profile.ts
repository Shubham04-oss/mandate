import { useCallback, useEffect, useState } from "react";
import {
	type Agent,
	ApiError,
	type Approval,
	api,
	type Conversation,
	type DirectoryNode,
	type DirectoryResolution,
	type Me,
	type Team,
} from "#/lib/api/index.ts";
import { nodeName } from "#/lib/directory.ts";
import { errorText, fallback } from "#/lib/errors.ts";
import { manages } from "#/lib/people.ts";

/**
 * What an agent's settings beside its chat show. None of it is access control: the core
 * decides what each viewer sees and may change, and these only read its answers.
 */

export type AgentStatus =
	| "running"
	| "waiting"
	| "idle"
	| "paused"
	| "disabled";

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

/** Why an agent's settings, or the list of agents, can't be shown. */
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

/** What an agent's settings show: the agent, and the org's teams for whether the viewer manages a bot. */
export type AgentProfileData = {
	agent: Agent;
	/** The org's teams, for whether the viewer manages a bot's; null when they didn't load. */
	teams: Team[] | null;
};

/** The parts of the API an agent's settings read. */
export type ProfileSources = {
	agents: () => Promise<{ items: Agent[] }>;
	directory: {
		byId: (kind: "agent", id: string) => Promise<DirectoryResolution>;
	};
	org: { teams: () => Promise<{ items: Team[] }> };
};

/** One agent (a failure here fails it all), and a bot's teams (a failure only hides its controls). */
export async function loadAgentProfile(
	id: string,
	from: ProfileSources = api,
): Promise<AgentProfileData> {
	const agent = await findAgent(id, {
		agents: from.agents,
		byId: from.directory.byId,
	});
	const teams = botTeam(agent)
		? await from.org.teams().then(
				(r) => r.items,
				(): Team[] | null => null,
			)
		: null;
	return { agent, teams };
}

/**
 * An agent's settings, loaded only while `open`: again each time it opens or the agent changes, the
 * last one kept in view meanwhile. `error` is set only when there's nothing to show.
 */
export function useAgentProfile(
	id: string | null,
	open: boolean,
	from: ProfileSources = api,
): { data: AgentProfileData | null; error: unknown; reload: () => void } {
	const [state, setState] = useState<{
		id: string;
		data: AgentProfileData | null;
		error: unknown;
	} | null>(null);
	const [tick, setTick] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a reload reads again
	useEffect(() => {
		if (!id || !open) return;
		let live = true;
		setState((s) =>
			s?.id === id ? { ...s, error: null } : { id, data: null, error: null },
		);
		loadAgentProfile(id, from).then(
			(data) => {
				if (live) setState({ id, data, error: null });
			},
			(error: unknown) => {
				if (live)
					setState((s) => ({ id, data: s?.id === id ? s.data : null, error }));
			},
		);
		return () => {
			live = false;
		};
	}, [id, open, tick]);
	const reload = useCallback(() => setTick((n) => n + 1), []);
	const current = state && state.id === id ? state : null;
	return {
		data: current?.data ?? null,
		error: current?.data ? null : (current?.error ?? null),
		reload,
	};
}
