import { cn } from "cn";
import { type Mark, StatusMark } from "#/components/icons/status-mark.tsx";
import { type RunState, type RunStatus, runLine } from "#/lib/run-state.ts";

/** Each run state's mark; orange stays for what waits on the viewer. */
export const runMarks: Record<RunState, Mark> = {
	running: "working",
	"waiting-you": "needs-you",
	"waiting-others": "idle",
	done: "done",
	failed: "failed",
	stopped: "stopped",
};

/** A run's state as its mark and word, with the step and time on hover. */
export function RunStateBadge({
	status,
	className,
}: {
	status: RunStatus;
	className?: string;
}) {
	const line = runLine(status);
	return (
		<span
			title={status.elapsed ? `${line} · ${status.elapsed}` : line}
			className={cn(
				"inline-flex flex-none items-center gap-1.5 text-meta text-muted-foreground",
				className,
			)}
		>
			<StatusMark mark={runMarks[status.state]} size={14} />
			{status.label}
		</span>
	);
}
