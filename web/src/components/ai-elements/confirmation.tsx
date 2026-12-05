import type { DynamicToolUIPart } from "ai";
import { Decide } from "#/components/agent/decide.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import type { Approval } from "#/lib/api/index.ts";
import { toolTitle } from "#/lib/conversation.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";

/**
 * After AI Elements' Confirmation: a call waiting for someone's OK, as a card right where it came
 * up. The decision goes to the core (Decide calls the approvals API); the chat only shows it.
 */
export function Confirmation({
	part,
	approval,
}: {
	part: DynamicToolUIPart;
	/** The core's approval behind the part, with what the call would be given. */
	approval: Approval;
}) {
	const timeFormat = usePref(clock);
	if (part.state !== "approval-requested") return null;
	return (
		// the canvas's card, with Home's gold hairline where it waits on you
		<div className="flex flex-col gap-3 rounded-[18px] g2 bg-raised px-4 py-3.5 shadow-[inset_0_0_0_0.5px_var(--gold-hair)]">
			<div className="flex items-center gap-3">
				<span className="grid size-9 flex-none place-items-center rounded-[12px] g2 shadow-[inset_0_0_0_0.5px_var(--hair)]">
					<StatusMark mark="needs-you" label="Needs your OK" size={16} />
				</span>
				<div className="flex min-w-0 flex-col gap-0.5">
					<span className="font-medium text-[15px] text-foreground tracking-[-0.01em]">
						{toolTitle(part.toolName)}
					</span>
					<span className="text-[13px] text-muted-foreground tabular-nums">
						Needs your OK · waits until{" "}
						{formatWhen(approval.expires_at, timeFormat)}
					</span>
				</div>
			</div>
			<div className="flex flex-col gap-2.5 [&_[data-slot=button]]:h-[34px] [&_[data-slot=button]]:rounded-[14px]">
				<Decide approval={approval} />
			</div>
		</div>
	);
}

/** How a decided ask ended, for the line its call leaves in the chat. */
export function decidedNote(part: DynamicToolUIPart): string | undefined {
	const a = part.approval;
	if (!a || part.state === "approval-requested") return undefined;
	if (a.approved) return "Approved";
	return a.reason === "expired" ? "No one decided in time" : "Denied";
}
