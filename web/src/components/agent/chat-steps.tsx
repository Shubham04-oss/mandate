import { Decide } from "#/components/agent/decide.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import type { Approval } from "#/lib/api/index.ts";
import {
	approvalState,
	type Step,
	stepLabel,
	toolTitle,
} from "#/lib/conversation.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";

/**
 * What your agent did between two lines of the chat, in the chat itself. An ask that waits for an
 * OK is a card with Approve and Deny right there; every other step is one quiet line.
 */
export function ChatSteps({
	steps,
	working,
}: {
	steps: Step[];
	/** The turn is still going, so its open step is said by the thinking line instead. */
	working: boolean;
}) {
	// a step under way is said by the thinking line; one left open when the turn ended still shows
	const shown = steps.filter((s) => s.approval || !working || !isOpen(s));
	if (shown.length === 0) return null;
	return (
		<ol
			aria-label="What your agent did"
			className="m-0 flex list-none flex-col gap-2 p-0"
		>
			{shown.map((step) => (
				<StepItem key={step.key} step={step} unfinished={!working} />
			))}
		</ol>
	);
}

const isOpen = (s: Step) => s.status === "requested" || s.status === "running";

const decided: Record<string, string> = {
	approved: "You approved it",
	used: "Approved",
	denied: "Denied",
	expired: "No one decided in time",
};

function StepItem({ step, unfinished }: { step: Step; unfinished: boolean }) {
	// open while the turn is over: it never said how it ended
	const cut = unfinished && isOpen(step) && !step.approval;
	const waiting = step.approval
		? approvalState(step.approval) === "pending"
		: false;
	if (waiting && step.approval)
		return (
			<li className="rim flex flex-col gap-3.5 rounded-[18px] bg-raised px-4 py-3.5">
				<div className="flex items-start gap-2.5">
					<span className="mt-0.5 grid size-5 place-items-center">
						<StepIcon step={step} waiting />
					</span>
					<div className="flex min-w-0 flex-col gap-0.5">
						<span className="font-semibold text-[13.5px]">
							{toolTitle(step.tool)}
						</span>
						<ApprovalNote approval={step.approval} />
					</div>
				</div>
				<div className="flex flex-col gap-3 pl-[30px]">
					<Decide approval={step.approval} />
				</div>
			</li>
		);
	return (
		<li className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
			<span className="grid size-5 place-items-center">
				{cut ? (
					<StatusMark mark="lost" label="Didn't finish" size={15} />
				) : (
					<StepIcon step={step} waiting={false} />
				)}
			</span>
			<span className="text-soft-foreground">
				{cut ? `${toolTitle(step.tool)} · didn't finish` : stepLabel(step)}
			</span>
			{step.approval ? (
				<>
					<span aria-hidden="true">·</span>
					<ApprovalNote approval={step.approval} />
				</>
			) : null}
		</li>
	);
}

function StepIcon({ step, waiting }: { step: Step; waiting: boolean }) {
	if (waiting)
		return <StatusMark mark="needs-you" label="Needs your OK" size={15} />;
	if (step.status === "requested" || step.status === "running")
		return <StatusMark mark="working" label="Under way" size={15} />;
	if (step.status === "completed")
		return <StatusMark mark="done" label="Done" size={15} />;
	return (
		<StatusMark
			mark="failed"
			label={step.status === "denied" ? "Not done" : "Failed"}
			size={15}
			className="text-muted-foreground"
		/>
	);
}

function ApprovalNote({ approval }: { approval: Approval }) {
	const timeFormat = usePref(clock);
	const state = approvalState(approval);
	return (
		<span className="text-[12px] text-muted-foreground">
			{state === "pending"
				? `Needs your OK · waits until ${formatWhen(approval.expires_at, timeFormat)}`
				: (decided[state] ?? state)}
		</span>
	);
}
