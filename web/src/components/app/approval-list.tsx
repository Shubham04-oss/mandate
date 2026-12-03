import { Link } from "@tanstack/react-router";
import {
	type Ref,
	useEffect,
	useId,
	useReducer,
	useRef,
	useState,
} from "react";
import { ApprovalDetails, Decide } from "#/components/agent/decide.tsx";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { agentName, describeApproval } from "#/lib/activity.ts";
import type { Approval } from "#/lib/api/index.ts";
import {
	type ApprovalTab,
	arrowTab,
	choiceLines,
	effectLine,
	inTab,
	outcome,
	timeLeft,
} from "#/lib/approvals.ts";
import {
	clock,
	formatTime,
	formatWhen,
	scrollBehavior,
	usePref,
} from "#/lib/preferences.ts";

const tabs: { id: ApprovalTab; label: string }[] = [
	{ id: "waiting", label: "Waiting" },
	{ id: "decided", label: "Decided" },
	{ id: "mine", label: "Sent by you" },
];

/**
 * Approvals as list and detail, after the Oryxa board: what's there on the left, and the chosen
 * ask on the right in full, with who asked, what it would do, and what each choice leads to.
 */
export function ApprovalList({
	approvals,
	decided = [],
	me,
}: {
	/** Everything waiting: what the person can decide, and their own asks waiting on someone. */
	approvals: Approval[];
	/** Asks already decided, or null when they couldn't be loaded. */
	decided?: Approval[] | null;
	/** The signed-in person's id: only the asker can open the conversation (the core 404s others). */
	me: string;
}) {
	const [tab, setTab] = useState<ApprovalTab>("waiting");
	const [chosen, setChosen] = useState<string | null>(null);
	// Where the decided ask was, so the next one in its place is shown once it leaves the list.
	const [at, setAt] = useState(0);
	const [said, setSaid] = useState("");
	// "N min left" counts down with the clock, not only when something reloads
	const [, tick] = useReducer((n: number) => n + 1, 0);
	useEffect(() => {
		const t = setInterval(tick, 30_000);
		return () => clearInterval(t);
	}, []);
	const list = inTab(tab, approvals, decided ?? [], me);
	const shown =
		list.find((a) => a.id === chosen) ??
		list[Math.min(at, list.length - 1)] ??
		null;
	const waitingCount = approvals.filter((a) => a.can_decide).length;
	const tabsId = useId();
	const tabList = useRef<HTMLDivElement>(null);
	const detail = useRef<HTMLElement>(null);
	// Set by a decision: once the next ask takes its place, focus goes to that ask's heading.
	const refocus = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: it must run when the shown ask changes
	useEffect(() => {
		if (!refocus.current) return;
		refocus.current = false;
		const next =
			detail.current?.querySelector<HTMLElement>("h3") ??
			// nothing left to show: back to the tabs, rather than the top of the page
			tabList.current?.querySelector<HTMLElement>('[aria-selected="true"]');
		next?.focus();
	}, [shown?.id]);
	const pickTab = (t: ApprovalTab) => {
		setTab(t);
		setChosen(null);
		setAt(0);
		// a tab change also changes the shown ask; focus must stay on the tab, not jump to it
		refocus.current = false;
	};

	return (
		<div className="flex flex-1 flex-col gap-4 p-3 sm:p-5 lg:flex-row lg:items-start">
			<section
				aria-labelledby="approvals-h"
				className="flex w-full flex-none flex-col gap-3 lg:sticky lg:top-5 lg:w-[340px]"
			>
				<h2 id="approvals-h" className="sr-only">
					Approvals
				</h2>
				<div
					ref={tabList}
					role="tablist"
					aria-label="Which asks"
					// arrow keys move between the tabs, as on Home
					onKeyDown={(e) => {
						const next = arrowTab(
							tabs.map((t) => t.id),
							tab,
							e.key,
						);
						if (!next) return;
						e.preventDefault();
						pickTab(next);
						tabList.current
							?.querySelector<HTMLElement>(`[data-tab="${next}"]`)
							?.focus();
					}}
					className="inline-flex gap-0.5 self-start rounded-full bg-state-hover p-[3px] shadow-hair"
				>
					{tabs.map((t) => (
						<button
							key={t.id}
							type="button"
							role="tab"
							id={`${tabsId}-${t.id}`}
							data-tab={t.id}
							aria-selected={t.id === tab}
							aria-controls={`${tabsId}-panel`}
							tabIndex={t.id === tab ? 0 : -1}
							onClick={() => pickTab(t.id)}
							className={`flex h-7 cursor-pointer items-center gap-1.5 rounded-full border-0 px-3 font-label text-ui transition-[background-color,color,box-shadow] duration-140 ease-finish ${t.id === tab ? "bg-raised text-foreground shadow-raised" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
						>
							{t.label}
							{t.id === "waiting" && waitingCount ? (
								<span className="grid h-4 min-w-4 place-items-center rounded-full bg-gold-solid px-1 text-gold-ink text-micro tabular-nums leading-none">
									{waitingCount}
								</span>
							) : null}
						</button>
					))}
				</div>
				{/* outlives the ask it came from, so the decision is still announced */}
				<output className="sr-only">{said}</output>
				<div
					role="tabpanel"
					id={`${tabsId}-panel`}
					aria-labelledby={`${tabsId}-${tab}`}
				>
					{tab === "decided" && decided === null ? (
						<p className="m-0 px-3 py-4 text-muted-foreground text-ui">
							Decided asks couldn't be loaded. Try again in a moment.
						</p>
					) : list.length === 0 ? (
						<p className="m-0 px-3 py-4 text-muted-foreground text-ui">
							{tab === "waiting"
								? "Nothing is waiting for an OK."
								: tab === "decided"
									? "Nothing has been decided yet."
									: "You haven't asked for anything."}
						</p>
					) : (
						<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
							{list.map((a, i) => (
								<li key={a.id}>
									<AskRow
										approval={a}
										on={a.id === shown?.id}
										onPick={() => {
											setChosen(a.id);
											setAt(i);
											refocus.current = false;
											// below lg the detail sits under the whole list, out of sight
											if (!window.matchMedia("(min-width: 64rem)").matches)
												requestAnimationFrame(() =>
													detail.current?.scrollIntoView({
														block: "start",
														behavior: scrollBehavior(),
													}),
												);
										}}
									/>
								</li>
							))}
						</ul>
					)}
				</div>
			</section>
			{shown ? (
				<AskDetail
					key={shown.id}
					ref={detail}
					approval={shown}
					mine={shown.requested_by.id === me}
					onDecided={(text) => {
						setSaid(text);
						setChosen(null);
						refocus.current = true;
					}}
				/>
			) : null}
		</div>
	);
}

/** One ask in the list: what it wants, who asked through which agent, and its time or ending. */
function AskRow({
	approval,
	on,
	onPick,
}: {
	approval: Approval;
	on: boolean;
	onPick: () => void;
}) {
	const pending = approval.state === "pending";
	return (
		<button
			type="button"
			aria-current={on ? "true" : undefined}
			onClick={onPick}
			// chosen: a raised row; the title keeps its weight, so nothing reflows
			className={`flex min-h-13 w-full cursor-pointer items-center gap-3 rounded-row border-0 px-3 py-2 text-left transition-[background-color] duration-140 ease-finish ${on ? "bg-raised shadow-raised" : "bg-transparent hover:bg-hover"}`}
		>
			<StatusMark
				mark={
					pending
						? approval.can_decide
							? "needs-you"
							: "working"
						: approval.state === "denied"
							? "denied"
							: approval.state === "expired"
								? "stopped"
								: "done"
				}
				size={18}
				className="flex-none"
			/>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="truncate font-label text-foreground text-ui">
					{describeApproval(approval)}
				</span>
				<span className="truncate text-meta text-muted-foreground">
					{approval.requested_by.name} · {agentName(approval.agent)}
				</span>
			</span>
			<span className="flex-none text-meta text-muted-foreground tabular-nums">
				{pending
					? timeLeft(approval.expires_at)
					: approval.state === "denied"
						? "Denied"
						: approval.state === "expired"
							? "Expired"
							: "Approved"}
			</span>
		</button>
	);
}

/** The chosen ask in full: who asked, what it would do, its details, and the choice. */
export function AskDetail({
	ref,
	approval,
	mine,
	onDecided,
	compact = false,
}: {
	ref?: Ref<HTMLElement>;
	approval: Approval;
	mine: boolean;
	onDecided: (outcome: string, approved: boolean) => void;
	/** Opened in its own row (the side panel): no frame or requester line, which the row shows. */
	compact?: boolean;
}) {
	const timeFormat = usePref(clock);
	const pending = approval.state === "pending";
	const choices = choiceLines(approval, mine);
	const heading = "m-0 font-label text-meta text-muted-foreground";
	return (
		<article
			ref={ref}
			aria-label={describeApproval(approval)}
			// Home's Needs you card, as every Needs you detail is; in a row, only what the row doesn't say
			className={
				compact
					? "flex min-w-0 flex-col gap-4"
					: "flex min-w-0 flex-1 flex-col gap-6 rounded-[28px] g2 px-5 py-6 shadow-[inset_0_0_0_0.5px_var(--gold-hair)] sm:px-[30px] sm:pt-7 sm:pb-[26px]"
			}
		>
			<header className="flex flex-col gap-4">
				{/* in a narrow detail the time drops below the requester rather than cutting their name */}
				<div
					hidden={compact}
					className="flex flex-wrap items-center gap-x-3 gap-y-2"
				>
					<PersonAvatar person={approval.requested_by} className="size-9" />
					<div className="flex min-w-0 grow basis-48 flex-col">
						<span className="font-label text-foreground text-ui [overflow-wrap:anywhere]">
							{approval.requested_by.name}
						</span>
						<span className="text-meta text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
							Asked through {agentName(approval.agent)} ·{" "}
							{formatWhen(approval.requested_at, timeFormat)}
						</span>
					</div>
					<span
						className={`inline-flex h-[22px] flex-none items-center gap-1 rounded-full px-2 font-label text-meta tabular-nums leading-none ${pending ? "bg-gold-soft text-foreground shadow-ring-gold" : "bg-state-selected text-soft-foreground shadow-hair"}`}
					>
						{pending
							? `${timeLeft(approval.expires_at)} · until ${formatTime(approval.expires_at, timeFormat)}`
							: outcome(approval)}
					</span>
				</div>
				{/* focused after a decision brings this ask into the last one's place */}
				<h3
					tabIndex={-1}
					// in a row, the row already shows it: kept for screen readers and for focus
					className={
						compact
							? "sr-only"
							: "m-0 text-balance font-medium text-[22px] text-foreground leading-[1.25] tracking-[-0.025em] outline-none dark:text-white"
					}
				>
					{describeApproval(approval)}
				</h3>
				{mine && approval.conversation ? (
					<Link
						to="/agent/$conversationId"
						params={{ conversationId: approval.conversation }}
						className="w-fit text-soft-foreground text-ui underline underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground"
					>
						Open the conversation
					</Link>
				) : null}
			</header>

			<section className="flex flex-col gap-1.5">
				<h4 className={heading}>What it would do</h4>
				<p className="m-0 text-body">{effectLine(approval)}</p>
			</section>

			{pending && approval.can_decide ? (
				<section className="flex flex-col gap-2">
					<h4 className={heading}>What each choice does</h4>
					<dl className="m-0 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-body">
						<dt className="font-label">Approve</dt>
						<dd className="m-0 text-soft-foreground">{choices.approve}</dd>
						<dt className="font-label">Deny</dt>
						<dd className="m-0 text-soft-foreground">{choices.deny}</dd>
					</dl>
				</section>
			) : null}

			<section className="flex flex-col gap-3">
				<h4 className={heading}>Details</h4>
				{pending ? (
					<Decide approval={approval} onDecided={onDecided} />
				) : (
					<ApprovalDetails approval={approval} />
				)}
			</section>
		</article>
	);
}
