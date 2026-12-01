import { useEffect, useState } from "react";
import { type Agent, ApiError, api } from "#/lib/api/index.ts";
import { errorText, waitFor } from "#/lib/errors.ts";

/** What the core calls an agent nobody has named (core/src/api/agents.rs `DEFAULT_NAME`). */
export const DEFAULT_AGENT_NAME = "Atlas";
/** An agent name's longest, in characters, as the core checks it. */
export const MAX_AGENT_NAME = 40;

type Named = Pick<Agent, "name" | "kind" | "owner">;

/** Whose agent it is, or null when it's the viewer's own (or gone, with no owner to name). */
export function agentOwner(agent: Named, viewer: string): string | null {
	if (!agent.owner) return null;
	if (agent.kind === "team") return `${agent.owner.name} bot`;
	if (agent.kind === "personal" && agent.owner.id !== viewer)
		return `${agent.owner.name}'s agent`;
	return null;
}

/**
 * An agent as people see it: its name, and whose it is when it isn't the viewer's own
 * ("Atlas · Shubham's agent", "Atlas · Engineering bot"). A gone agent has only its id, so it's
 * "An agent".
 */
export function agentLabel(agent: Named, viewer: string): string {
	if (agent.kind === null) return "An agent";
	const owner = agentOwner(agent, viewer);
	// a bot already named for its team says it once
	return owner && owner !== agent.name
		? `${agent.name} · ${owner}`
		: agent.name;
}

/** Who may rename an agent, as the core decides (docs/security.md, Agent names). */
export const RENAME_RULE =
	"Only its owner, or an org owner or admin, can rename this agent.";

/** Why an agent wasn't renamed. */
export function renameError(e: unknown): string {
	if (!(e instanceof ApiError)) return errorText(e);
	if (e.code === "invalid_input")
		return `Give your agent a name of 1 to ${MAX_AGENT_NAME} characters, without symbols that hide text.`;
	if (e.status === 403) return RENAME_RULE;
	if (e.status === 404) return "This agent no longer exists.";
	if (e.status === 429)
		return `Too many renames. Try again ${waitFor(e.retryAfter)}.`;
	return errorText(e);
}

/** The viewer's own operator: the one personal agent they own. */
export function ownAgent(agents: Agent[], viewer: string): Agent | undefined {
	return agents.find((a) => a.kind === "personal" && a.owner?.id === viewer);
}

/** The viewer's own agent's name, or "Your agent" until it loads (or if it can't be read). */
export function useOwnAgentName(viewer: string): string {
	const [name, setName] = useState("Your agent");
	useEffect(() => {
		let live = true;
		api.agents().then(
			(r) => {
				const own = ownAgent(r.items, viewer);
				if (live && own) setName(own.name);
			},
			// the words stay generic; nothing here is worth an error
			() => {},
		);
		return () => {
			live = false;
		};
	}, [viewer]);
	return name;
}
