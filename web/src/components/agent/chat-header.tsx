import { cn } from "cn";
import {
	AgentAvatar,
	agentAvatarState,
} from "#/components/agent/agent-avatar.tsx";
import { glass } from "#/components/agent/glass.ts";
import { useAgentPanel } from "#/components/agent/tools-panel.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import type { AvatarId } from "#/lib/avatars.ts";
import type { RunStatus } from "#/lib/run-state.ts";

/** The pill's word for how the run stands: the design's Working and Done, else the run's own words. */
export function chatStateLabel(status: RunStatus): string {
	// the artboard's three states only; what waits on you shows in gold elsewhere
	if (status.state === "running") return "Working";
	if (status.state === "done") return "Done";
	return "Idle";
}

/**
 * The chat's head: a glass pill with the agent's character resting on its left end, its name and
 * how it stands. The pill opens and closes the agent's panel on the right.
 */
export function ChatHeader({
	name,
	character,
	status,
}: {
	name: string;
	character: AvatarId;
	/** The chat's run; none yet on a new chat, which is idle. */
	status?: RunStatus;
}) {
	const panel = useAgentPanel();
	return (
		<button
			type="button"
			onClick={panel.toggle}
			aria-expanded={panel.open}
			aria-label={`${name} tools`}
			className={cn(
				glass,
				"relative ml-[26px] flex h-9 min-w-0 cursor-pointer items-center g2 gap-2 rounded-xl border-0 py-0 pr-3.5 pl-[34px] font-semibold text-[14px] text-foreground dark:text-[#ededed]",
			)}
		>
			<AgentAvatar
				character={character}
				state={status ? agentAvatarState(status.state) : "idle"}
				size={60}
				className="-left-8 -mt-8 pointer-events-none absolute top-1/2 drop-shadow-character"
			/>
			<span className="truncate">{name}</span>
			<span className="shrink-0 font-medium text-muted-foreground dark:text-[#8a8a90]">
				{status ? chatStateLabel(status) : "Idle"}
			</span>
			<Icon
				name="chevron-down"
				size={14}
				// points right while the panel is shut, left once it's open
				className={cn(
					"shrink-0 text-muted-foreground transition-transform duration-160 ease-finish motion-reduce:transition-none dark:text-[#8a8a90]",
					panel.open ? "rotate-90" : "-rotate-90",
				)}
			/>
		</button>
	);
}
