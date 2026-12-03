import { Link, useRouter } from "@tanstack/react-router";
import { useEffect, useId, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "#/components/ui/alert-dialog.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { api, type MemberRequest, type PendingItem } from "#/lib/api/index.ts";
import { timeLeft } from "#/lib/approvals.ts";
import { cancelError, type WaitingRow, waitingRows } from "#/lib/pending.ts";
import { toNeedsYou } from "#/lib/side-panel.ts";

/**
 * Everything that's waiting, in one place: what waits on you (a browser your agent handed you, a
 * teammate's question) and what waits on your agent (a draft it's writing, the questions it asked).
 * Each row has its one action; the pages it links to hold the detail.
 */
export function PendingList({
	pending,
	inbox,
	sent,
}: {
	/** The core's pending items: your agent's own asks and handoffs. */
	pending: PendingItem[];
	/** Asked of you, or null when they couldn't be loaded. */
	inbox: MemberRequest[] | null;
	sent: MemberRequest[] | null;
}) {
	const router = useRouter();
	// "N min left" counts down with the clock, not only when something reloads
	const [, tick] = useReducer((n: number) => n + 1, 0);
	useEffect(() => {
		const t = setInterval(tick, 30_000);
		return () => clearInterval(t);
	}, []);
	const [cancelling, setCancelling] = useState<WaitingRow | null>(null);
	const { you, agent } = waitingRows({ pending, inbox, sent });
	return (
		<div className="flex flex-1 flex-col items-center gap-4 px-3 pt-6 pb-10 sm:px-4 sm:pt-10">
			<Group id="on-you-h" title="Waiting on you" rows={you} on="you">
				{inbox === null ? (
					<div className="flex flex-wrap items-center gap-2 px-2.5 pt-1 pb-2">
						<p role="alert" className="m-0 text-meta text-muted-foreground">
							Questions for you couldn't be loaded.
						</p>
						<Button
							size="xs"
							variant="outline"
							onClick={() => router.invalidate()}
						>
							Try again
						</Button>
					</div>
				) : null}
				{you.length === 0 && inbox !== null ? (
					<Empty>Nothing needs you right now.</Empty>
				) : null}
			</Group>
			<Group
				id="on-agent-h"
				title="Waiting on your agent"
				rows={agent}
				on="agent"
				onCancel={setCancelling}
			>
				{agent.length === 0 ? (
					<Empty>Your agent isn't waiting on anything.</Empty>
				) : null}
			</Group>
			<CancelDialog row={cancelling} onClose={() => setCancelling(null)} />
		</div>
	);
}

function Empty({ children }: { children: string }) {
	return (
		<p className="m-0 px-2.5 pt-1 pb-3 text-meta text-muted-foreground leading-normal">
			{children}
		</p>
	);
}

/** One group as a card, after Home's: an eyebrow heading and its count, then its rows. */
function Group({
	id,
	title,
	rows,
	on,
	onCancel,
	children,
}: {
	id: string;
	title: string;
	rows: WaitingRow[];
	on: "you" | "agent";
	onCancel?: (row: WaitingRow) => void;
	children?: React.ReactNode;
}) {
	return (
		<section
			aria-labelledby={id}
			className="rim flex w-full max-w-[620px] flex-col gap-0.5 rounded-window bg-raised px-1.5 pt-2 pb-1.5"
		>
			<div className="flex h-9 items-center gap-2 px-2.5">
				<h2 id={id} className="eyebrow">
					{title}
				</h2>
				{rows.length ? (
					<span className="font-semibold text-meta text-muted-foreground tabular-nums">
						{rows.length}
					</span>
				) : null}
			</div>
			{children}
			{rows.length ? (
				<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
					{rows.map((row) => (
						<Row key={row.id} row={row} on={on} onCancel={onCancel} />
					))}
				</ul>
			) : null}
		</section>
	);
}

/** A row as the Approvals list draws one: its mark, what and who, the time left, and its action. */
function Row({
	row,
	on,
	onCancel,
}: {
	row: WaitingRow;
	on: "you" | "agent";
	onCancel?: (row: WaitingRow) => void;
}) {
	const titleId = useId();
	const left = timeLeft(row.expires_at);
	const detail = [row.kind, row.who, row.status].filter(Boolean).join(" · ");
	return (
		<li className="flex items-center gap-3 rounded-row px-3 py-2.5 transition-colors duration-140 ease-finish hover:bg-hover">
			{/* gold only where the person is the one who has to act */}
			<StatusMark
				mark={on === "you" ? "needs-you" : "working"}
				size={15}
				className="flex-none"
			/>
			<span className="flex min-w-0 flex-1 flex-col">
				<span id={titleId} className="truncate text-ui text-soft-foreground">
					{row.title}
				</span>
				<span className="truncate text-meta text-muted-foreground">
					{detail}
				</span>
			</span>
			{/* narrow, the time sits under the action, so the truncated line never hides it */}
			<span className="flex flex-none flex-col-reverse items-end gap-1 sm:flex-row sm:items-center sm:gap-3">
				<span className="text-meta text-muted-foreground tabular-nums">
					{left}
				</span>
				<RowAction row={row} onCancel={onCancel} />
			</span>
		</li>
	);
}

export function RowAction({
	row,
	onCancel,
}: {
	row: WaitingRow;
	onCancel?: (row: WaitingRow) => void;
}) {
	const a = row.action;
	const strong = buttonVariants({ size: "xs" });
	const quiet = buttonVariants({ size: "xs", variant: "outline" });
	switch (a.to) {
		case "browser":
			return (
				<Link
					to="/browser/$sessionId"
					params={{ sessionId: a.session }}
					aria-label={`Take over the browser on ${row.name}`}
					className={strong}
				>
					Take over
				</Link>
			);
		case "request":
			return (
				<Link
					to="."
					search={toNeedsYou({ type: "questions", open: a.request })}
					aria-label={`Answer ${row.name}`}
					className={strong}
				>
					Answer
				</Link>
			);
		case "conversation":
			return (
				<Link
					to="/agent/$conversationId"
					params={{ conversationId: a.conversation }}
					aria-label={`Open the draft for ${row.name}`}
					className={quiet}
				>
					Open the draft
				</Link>
			);
		case "cancel":
			return (
				<Button
					size="xs"
					variant="outline"
					aria-label={
						row.name
							? `Cancel the question to ${row.name}`
							: "Cancel the question"
					}
					onClick={() => onCancel?.(row)}
				>
					Cancel
				</Button>
			);
	}
}

/** Cancelling can't be undone, so it's asked once more; a refusal keeps it open and says why. */
export function CancelDialog({
	row,
	onClose,
}: {
	row: WaitingRow | null;
	onClose: () => void;
}) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Kept while the dialog fades out, so its words don't empty mid-animation.
	const shown = useRef(row);
	if (row && row !== shown.current) shown.current = row;
	const r = shown.current;
	const whom = r?.name || "They";

	const cancel = async () => {
		if (!row || row.action.to !== "cancel" || busy) return;
		setBusy(true);
		try {
			await api.pending.cancel(row.action.id);
			setError(null);
			toast("Question cancelled");
			onClose();
			void router.invalidate();
		} catch (e) {
			setError(cancelError(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<AlertDialog
			open={row !== null}
			onOpenChange={(open) => {
				if (!open) {
					setError(null);
					onClose();
				}
			}}
		>
			<AlertDialogContent className="w-[400px]">
				<AlertDialogHeader>
					<AlertDialogTitle>Cancel this question?</AlertDialogTitle>
					<AlertDialogDescription>
						{whom} won't be asked any more, and your agent won't get an answer.
						This can't be undone.
					</AlertDialogDescription>
				</AlertDialogHeader>
				{error ? (
					<p role="alert" className="m-0 text-ui text-danger-foreground">
						{error}
					</p>
				) : null}
				<AlertDialogFooter>
					<AlertDialogCancel>Keep it</AlertDialogCancel>
					<AlertDialogAction
						variant="destructive"
						disabled={busy}
						onClick={cancel}
					>
						Cancel question
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
