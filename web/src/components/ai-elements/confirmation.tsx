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
		<div className="rim flex flex-col gap-3.5 rounded-[18px] bg-raised px-4 py-3.5">
			<div className="flex items-start gap-2.5">
				<span className="mt-0.5 grid size-5 place-items-center">
					<StatusMark mark="needs-you" label="Needs your OK" size={15} />
				</span>
				<div className="flex min-w-0 flex-col gap-0.5">
					<span className="font-semibold text-[13.5px]">
						{toolTitle(part.toolName)}
					</span>
					<span className="text-[12px] text-muted-foreground">
						Needs your OK · waits until{" "}
						{formatWhen(approval.expires_at, timeFormat)}
					</span>
				</div>
			</div>
			<div className="flex flex-col gap-3 pl-[30px]">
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
