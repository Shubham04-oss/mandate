import { useState } from "react";
import { BusyButton } from "#/components/app/form.tsx";
import { Button } from "#/components/ui/button.tsx";
import { botTeam, profileError } from "#/lib/agent-profile.ts";
import { type Agent, ApiError, api } from "#/lib/api/index.ts";
import { errorText } from "#/lib/errors.ts";

/**
 * The parts an agent's settings in the tools panel share (ORY-196, ORY-205): a bot's Pause and
 * Resume, and why an agent can't be shown. The core decides who may change what; these only ask.
 */

/** Who may pause, resume or describe a bot, as the core decides. */
export const MANAGE_RULE =
	"Only this team's admins, or an org owner or admin, can change this bot.";

/** Pause or Resume for whoever may manage the bot's team; a 403 hides it. */
export function PauseResume({
	agent,
	onChanged,
	onRefused,
}: {
	agent: Agent;
	onChanged: () => void;
	onRefused: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const team = botTeam(agent);
	// a bot turned off outside its team can't be resumed here
	if (!team || (!agent.enabled && !agent.paused)) return null;
	const pause = agent.enabled;
	const toggle = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await api.org.team.agents.update(team, agent.id, { paused: pause });
			onChanged();
		} catch (e) {
			if (e instanceof ApiError && e.status === 403) onRefused();
			else setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="flex items-center gap-2">
			<BusyButton
				variant="outline"
				busy={busy}
				saving={pause ? "Pausing…" : "Resuming…"}
				onClick={toggle}
			>
				{pause ? "Pause" : "Resume"}
			</BusyButton>
			{error ? (
				<span role="alert" className="text-[12px] text-muted-foreground">
					{error}
				</span>
			) : null}
		</div>
	);
}

/** Why an agent's settings can't be shown: refused and gone are final, anything else can be tried again. */
export function AgentUnavailable({
	error,
	onRetry,
}: {
	error: unknown;
	onRetry: () => void;
}) {
	// Already on its way to /sign-in: nothing to say meanwhile.
	if (error instanceof ApiError && error.signedOut) return null;
	const final =
		error instanceof ApiError && (error.status === 403 || error.status === 404);
	return (
		<div className="flex flex-col items-start gap-2 px-2 py-1.5">
			<p role="alert" className="m-0 text-[13px] text-muted-foreground">
				{profileError(error, "agent")}
			</p>
			{final ? null : (
				<Button size="xs" variant="outline" onClick={onRetry}>
					Try again
				</Button>
			)}
		</div>
	);
}
