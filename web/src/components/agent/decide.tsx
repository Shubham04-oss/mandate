import { Link, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ArgRows } from "#/components/ai-elements/tool.tsx";
import { Button } from "#/components/ui/button.tsx";
import { track, waitedMs } from "#/lib/analytics.ts";
import { ApiError, type Approval, api } from "#/lib/api/index.ts";
import { approvalRows } from "#/lib/approvals.ts";
import { toolTitle } from "#/lib/conversation.ts";
import { clock, usePref } from "#/lib/preferences.ts";

// Each approval counts as shown once per page load, however often its card re-renders or remounts.
const shownApprovals = new Set<string>();

/** An ask's arguments as a two-column list, in plain words where the tool has them. */
export function ApprovalDetails({ approval }: { approval: Approval }) {
	const timeFormat = usePref(clock);
	return <ArgRows rows={approvalRows(approval, timeFormat)} />;
}

/**
 * Approving or denying one approval: busy while it goes, what was said once it holds, the core's
 * reason when it refuses. The full card and a row's quick buttons both decide through this.
 */
export function useDecide(
	approval: Approval,
	onDecided?: (outcome: string, approved: boolean) => void,
) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Said at once, so the buttons can't be pressed again before the stream or the reload catches up.
	const [outcome, setOutcome] = useState<string | null>(null);
	useEffect(() => {
		if (shownApprovals.has(approval.id)) return;
		shownApprovals.add(approval.id);
		track("approval_shown", { can_decide: approval.can_decide });
	}, [approval.id, approval.can_decide]);

	const decide = async (approve: boolean) => {
		setBusy(true);
		setError(null);
		try {
			await (approve ? api.approvals.approve : api.approvals.deny)(approval.id);
			// The core counts the decision itself; this adds how long the request waited.
			track("approval_answered", {
				outcome: approve ? "approved" : "denied",
				wait_ms: waitedMs(approval.requested_at),
			});
			setBusy(false);
			const text = approve ? "You approved it." : "You denied it.";
			setOutcome(text);
			onDecided?.(text, approve);
			// The rail's count, the approvals page and Home all need the inbox again.
			void router.invalidate();
		} catch (e) {
			setBusy(false);
			// The core's 409 says why: already decided, expired, or the agent is disabled.
			setError(
				e instanceof ApiError
					? e.message
					: "Couldn't send your decision. Try again.",
			);
		}
	};
	return { busy, error, outcome, decide };
}

/** Approve and Deny as two small buttons, for a row in a list; the row's own card has the rest. */
export function QuickDecide({
	approval,
	onDecided,
}: {
	approval: Approval;
	onDecided?: (outcome: string, approved: boolean) => void;
}) {
	const { busy, error, outcome, decide } = useDecide(approval, onDecided);
	// the buttons' height, so the row keeps its size and nothing below moves under the pointer
	if (outcome)
		return (
			<output className="flex h-6.5 items-center text-meta text-muted-foreground">
				{outcome}
			</output>
		);
	return (
		<span className="flex flex-wrap items-center gap-1.5">
			<Button
				size="xs"
				variant="secondary"
				disabled={busy}
				onClick={() => decide(true)}
				aria-label={`Approve ${toolTitle(approval.tool)}`}
			>
				Approve
			</Button>
			<Button
				size="xs"
				variant="outline"
				disabled={busy}
				onClick={() => decide(false)}
				aria-label={`Deny ${toolTitle(approval.tool)}`}
			>
				Deny
			</Button>
			{error ? (
				<span role="alert" className="text-danger-text text-meta">
					{error}
				</span>
			) : null}
		</span>
	);
}

/** What a waiting approval would do, and Approve / Deny for someone who can decide it. */
export function Decide({
	approval,
	onDecided,
}: {
	approval: Approval;
	/** Told what was said once the decision holds, e.g. to move focus when this card goes. */
	onDecided?: (outcome: string, approved: boolean) => void;
}) {
	const { busy, error, outcome, decide } = useDecide(approval, onDecided);
	const said = useRef<HTMLOutputElement>(null);
	// The buttons are gone, so focus goes to what replaced them rather than to the top of the page.
	useEffect(() => {
		if (outcome) said.current?.focus();
	}, [outcome]);

	// an ask to act in the agent's browser can be watched before it's decided
	const browser =
		typeof approval.args.session === "string" &&
		approval.tool.startsWith("web.session.")
			? approval.args.session
			: null;
	return (
		<>
			<ApprovalDetails approval={approval} />
			{browser ? (
				<Link
					to="/browser/$sessionId"
					params={{ sessionId: browser }}
					className="w-fit text-soft-foreground text-ui underline underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground"
				>
					Watch live
				</Link>
			) : null}
			{outcome ? (
				<output
					ref={said}
					tabIndex={-1}
					className="m-0 block text-muted-foreground text-ui"
				>
					{outcome}
				</output>
			) : approval.can_decide ? (
				<div className="flex flex-wrap gap-2">
					<Button disabled={busy} onClick={() => decide(true)}>
						Approve
					</Button>
					<Button
						variant="outline"
						disabled={busy}
						onClick={() => decide(false)}
					>
						Deny
					</Button>
				</div>
			) : (
				<p className="m-0 text-muted-foreground text-ui">
					Someone who can decide has been asked.
				</p>
			)}
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</>
	);
}
