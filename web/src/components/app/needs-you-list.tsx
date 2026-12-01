import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
	type Ref,
	useEffect,
	useId,
	useReducer,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { AskDetail } from "#/components/app/approval-list.tsx";
import { CancelDialog, RowAction } from "#/components/app/pending-list.tsx";
import { RequestReply } from "#/components/app/request-reply.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Button } from "#/components/ui/button.tsx";
import type { Approval, MemberRequest, PendingItem } from "#/lib/api/index.ts";
import { arrowTab, decidedLine, timeLeft } from "#/lib/approvals.ts";
import {
	inView,
	type NeedsYouItem,
	type NeedsYouSearch,
	type NeedsYouTab,
	type NeedsYouType,
	needsYouItems,
	rowLine,
	tabCounts,
} from "#/lib/needs-you.ts";
import type { WaitingRow } from "#/lib/pending.ts";
import {
	clock,
	formatWhen,
	scrollBehavior,
	usePref,
} from "#/lib/preferences.ts";
import { nameOf } from "#/lib/requests.ts";

const tabs: { id: NeedsYouTab; label: string }[] = [
	{ id: "you", label: "Needs you" },
	{ id: "fyi", label: "For your information" },
];

const chips: { id: NeedsYouType | undefined; label: string }[] = [
	{ id: undefined, label: "All" },
	{ id: "approvals", label: "Approvals" },
	{ id: "questions", label: "Questions" },
	{ id: "handoffs", label: "Handoffs" },
];

const plural: Record<NeedsYouType, string> = {
	approvals: "approvals",
	questions: "questions",
	handoffs: "browser handoffs",
};

// From here up the list and the detail sit side by side; below it the detail opens on its own.
const wideQuery = "(min-width: 64rem)";
const onWideChange = (change: () => void) => {
	const q = window.matchMedia(wideQuery);
	q.addEventListener("change", change);
	return () => q.removeEventListener("change", change);
};
const useWide = () =>
	useSyncExternalStore(
		onWideChange,
		() => window.matchMedia(wideQuery).matches,
		() => true,
	);

/** What an empty view says, so a chip that hides everything doesn't read as an empty inbox. */
function emptyText(tab: NeedsYouTab, type?: NeedsYouType): string {
	if (tab === "you")
		return type
			? `No ${plural[type]} need you right now.`
			: "Nothing needs you right now.";
	return type
		? `No ${plural[type]} are waiting on others.`
		: "Nothing is waiting on your agent or on anyone else.";
}

/**
 * Approvals, teammates' questions and browser handoffs in one list and detail, as Approvals was:
 * what needs you, apart from what's only for your information. The details and actions are the
 * Approvals, Requests and Pending pages' own.
 */
export function NeedsYouList({
	approvals,
	pending,
	inbox,
	sent,
	me,
	tab,
	type,
	open,
	onView,
}: {
	/** Waiting approvals, from the app frame, so the count agrees with Home's. */
	approvals: Approval[];
	pending: PendingItem[];
	/** Asked of you, or null when they couldn't be loaded. */
	inbox: MemberRequest[] | null;
	sent: MemberRequest[] | null;
	/** The signed-in person's id: only the asker can open an approval's conversation. */
	me: string;
	tab: NeedsYouTab;
	type?: NeedsYouType;
	/** The approval to show, from its own link (a Slack or Twilio card's Open). */
	open?: string;
	/** Moves to another tab or chip, in the address. */
	onView: (view: NeedsYouSearch) => void;
}) {
	const router = useRouter();
	const navigate = useNavigate();
	const [chosen, setChosen] = useState<string | null>(
		open ? `approvals:${open}` : null,
	);
	// Where the handled item was, so the next one in its place is shown once it leaves the list.
	const [at, setAt] = useState(0);
	const [said, setSaid] = useState("");
	const [cancelling, setCancelling] = useState<WaitingRow | null>(null);
	// "N min left" counts down with the clock, not only when something reloads
	const [, tick] = useReducer((n: number) => n + 1, 0);
	useEffect(() => {
		const t = setInterval(tick, 30_000);
		return () => clearInterval(t);
	}, []);
	const items = needsYouItems({ approvals, pending, inbox, sent });
	const counts = tabCounts(items);
	const list = inView(items, tab, type);
	const shown =
		list.find((i) => i.key === chosen) ??
		list[Math.min(at, list.length - 1)] ??
		null;
	const tabsId = useId();
	const tabList = useRef<HTMLDivElement>(null);
	const listBox = useRef<HTMLElement>(null);
	const detail = useRef<HTMLElement>(null);
	const single = useRef<HTMLDivElement>(null);
	const wide = useWide();
	// Below lg a picked item takes the list's place, as its own view with the way back above it.
	const alone = !wide && shown !== null && shown.key === chosen;
	const reveal = () => {
		if (wide) return;
		requestAnimationFrame(() => {
			single.current?.scrollIntoView({
				block: "start",
				behavior: scrollBehavior(),
			});
			// the tapped row is hidden now, so focus goes to what took its place
			detail.current
				?.querySelector<HTMLElement>("h3")
				?.focus({ preventScroll: true });
		});
	};
	const back = () => {
		setChosen(null);
		// to the row it came from, which is still the one marked current
		requestAnimationFrame(() =>
			listBox.current
				?.querySelector<HTMLElement>('li > button[aria-current="true"]')
				?.focus(),
		);
	};
	// A card's link shows its approval, also when followed with the page open. One the list doesn't
	// hold (decided, expired, not yours) leaves the list as it is.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a new link moves the choice
	useEffect(() => {
		if (!open) return;
		setChosen(`approvals:${open}`);
		if (list.some((i) => i.key === `approvals:${open}`)) reveal();
	}, [open]);
	// Set once something is done: when the next item takes its place, focus goes to its heading.
	const refocus = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: it must run when the shown item changes
	useEffect(() => {
		if (!refocus.current) return;
		refocus.current = false;
		const next =
			detail.current?.querySelector<HTMLElement>("h3") ??
			// nothing left to show: back to the tabs, rather than the top of the page
			tabList.current?.querySelector<HTMLElement>('[aria-selected="true"]');
		next?.focus();
	}, [shown?.key]);
	const view = (next: { tab?: NeedsYouTab; type?: NeedsYouType }) => {
		setChosen(null);
		setAt(0);
		refocus.current = false;
		const t = "tab" in next ? next.tab : tab;
		const ty = "type" in next ? next.type : type;
		onView({
			...(ty ? { type: ty } : {}),
			...(t === "fyi" ? { view: "fyi" } : {}),
		});
	};
	// Success is said where the person looks, since the item leaves the list on the reload.
	const done = (text: string, conversation?: string | null) => {
		if (conversation)
			toast(text, {
				action: {
					label: "Open the conversation",
					onClick: () =>
						void navigate({
							to: "/agent/$conversationId",
							params: { conversationId: conversation },
						}),
				},
			});
		else toast(text);
		setSaid(text);
		setChosen(null);
		refocus.current = true;
	};

	const shownDetail =
		shown?.type === "approvals" ? (
			<AskDetail
				key={shown.key}
				ref={detail}
				approval={shown.approval}
				mine={shown.approval.requested_by.id === me}
				onDecided={(_, approved) =>
					done(
						decidedLine(shown.approval, approved),
						// the core opens a conversation only to the one who asked in it
						shown.approval.requested_by.id === me
							? shown.approval.conversation
							: null,
					)
				}
			/>
		) : shown ? (
			<WaitingDetail
				key={shown.key}
				ref={detail}
				item={shown}
				onDone={done}
				onCancel={setCancelling}
			/>
		) : null;

	return (
		<div className="flex flex-1 flex-col gap-4 p-3 sm:p-5 lg:flex-row lg:items-start">
			<section
				ref={listBox}
				hidden={alone}
				aria-labelledby="needs-you-h"
				className="flex w-full min-w-0 flex-none flex-col gap-3 lg:sticky lg:top-5 lg:w-[340px]"
			>
				<h2 id="needs-you-h" className="sr-only">
					Needs you
				</h2>
				<div
					ref={tabList}
					role="tablist"
					aria-label="Whose turn"
					// arrow keys move between the tabs, as on Approvals
					onKeyDown={(e) => {
						const next = arrowTab(
							tabs.map((t) => t.id),
							tab,
							e.key,
						);
						if (!next) return;
						e.preventDefault();
						view({ tab: next });
						tabList.current
							?.querySelector<HTMLElement>(`[data-tab="${next}"]`)
							?.focus();
					}}
					className="inline-flex max-w-full gap-0.5 self-start rounded-full bg-state-hover p-[3px] shadow-hair"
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
							onClick={() => view({ tab: t.id })}
							className={`flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border-0 px-3 font-label text-ui transition-[background-color,color,box-shadow] duration-140 ease-finish ${t.id === tab ? "bg-raised text-foreground shadow-raised" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
						>
							{t.label}
							{counts[t.id] ? (
								<span
									className={`grid h-4 min-w-4 place-items-center rounded-full px-1 text-micro tabular-nums leading-none ${t.id === "you" ? "bg-gold-solid text-gold-ink" : "bg-state-selected text-soft-foreground"}`}
								>
									{counts[t.id]}
								</span>
							) : null}
						</button>
					))}
				</div>
				<fieldset className="m-0 flex flex-wrap gap-1.5 border-0 p-0">
					<legend className="sr-only">Show</legend>
					{chips.map((c) => (
						<button
							key={c.label}
							type="button"
							aria-pressed={c.id === type}
							onClick={() => view({ type: c.id })}
							className={`flex h-7 cursor-pointer items-center rounded-full border-0 px-3 font-label text-meta transition-[background-color,color,box-shadow] duration-140 ease-finish ${c.id === type ? "bg-selected text-foreground shadow-hair" : "bg-transparent text-muted-foreground shadow-hair hover:bg-hover hover:text-foreground"}`}
						>
							{c.label}
						</button>
					))}
				</fieldset>
				<div
					role="tabpanel"
					id={`${tabsId}-panel`}
					aria-labelledby={`${tabsId}-${tab}`}
				>
					{inbox === null ? (
						<div className="flex flex-wrap items-center gap-2 px-3 pt-1 pb-2">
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
					{list.length === 0 ? (
						inbox === null ? null : (
							<p className="m-0 px-3 py-4 text-muted-foreground text-ui">
								{emptyText(tab, type)}
							</p>
						)
					) : (
						<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
							{list.map((item, i) => (
								<li key={item.key}>
									<ItemRow
										item={item}
										on={item.key === shown?.key}
										onPick={() => {
											setChosen(item.key);
											setAt(i);
											refocus.current = false;
											reveal();
										}}
									/>
								</li>
							))}
						</ul>
					)}
				</div>
			</section>
			{/* outlives the item it came from, and the list it sat in, so what was done is still announced */}
			<output className="sr-only">{said}</output>
			{alone ? (
				<div ref={single} className="flex min-w-0 flex-col gap-3">
					<Button
						variant="ghost"
						size="sm"
						onClick={back}
						className="-ml-1.5 self-start pl-1.5 text-soft-foreground"
					>
						<Icon name="chevron-right" className="rotate-180" />
						Back to the list
					</Button>
					{shownDetail}
				</div>
			) : wide ? (
				shownDetail
			) : null}
			<CancelDialog row={cancelling} onClose={() => setCancelling(null)} />
		</div>
	);
}

/** One item in the list: what it's for, who asked through which agent and when, and its time left. */
function ItemRow({
	item,
	on,
	onPick,
}: {
	item: NeedsYouItem;
	on: boolean;
	onPick: () => void;
}) {
	const timeFormat = usePref(clock);
	const line = rowLine(item);
	const detail = [line.who, line.status, formatWhen(item.at, timeFormat)]
		.filter(Boolean)
		.join(" · ");
	return (
		<button
			type="button"
			aria-current={on ? "true" : undefined}
			onClick={onPick}
			// chosen: a raised row; the title keeps its weight, so nothing reflows
			className={`flex min-h-13 w-full cursor-pointer items-center gap-3 rounded-row border-0 px-3 py-2 text-left transition-[background-color] duration-140 ease-finish ${on ? "bg-raised shadow-raised" : "bg-transparent hover:bg-hover"}`}
		>
			{/* gold only where the person is the one who has to act */}
			<StatusMark
				mark={item.tab === "you" ? "needs-you" : "working"}
				size={18}
				className="flex-none"
			/>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="truncate font-label text-foreground text-ui">
					{line.title}
				</span>
				<span className="truncate text-meta text-muted-foreground tabular-nums">
					{detail}
				</span>
			</span>
			<span className="flex-none text-meta text-muted-foreground tabular-nums">
				{timeLeft(line.expires_at)}
			</span>
		</button>
	);
}

/**
 * A question or a handoff in full: a question asked of you is answered here (or handed to your
 * agent, or declined); anything else has its one action from the Pending page.
 */
function WaitingDetail({
	ref,
	item,
	onDone,
	onCancel,
}: {
	ref?: Ref<HTMLElement>;
	item: Extract<NeedsYouItem, { type: "questions" | "handoffs" }>;
	onDone: (outcome: string) => void;
	onCancel: (row: WaitingRow) => void;
}) {
	const timeFormat = usePref(clock);
	const { row, request: r } = item;
	const line = rowLine(item);
	const answerable =
		item.tab === "you" && r?.state === "waiting" && row.action.to === "request";
	const note =
		row.action.to === "cancel"
			? `Your agent picks this up again once ${row.name || "your teammate"} answers, and tells you in the chat it came from.`
			: r?.state === "working"
				? "Your agent is drafting an answer. Nothing is sent until you approve the exact words."
				: "";
	return (
		<article
			ref={ref}
			aria-label={line.title}
			className="rim flex min-w-0 flex-1 flex-col gap-6 rounded-window bg-raised p-5 sm:p-7"
		>
			<header className="flex flex-col gap-4">
				<div className="flex items-center gap-3">
					<div className="flex min-w-0 flex-1 flex-col">
						<span className="truncate font-label text-foreground text-ui">
							{line.who}
						</span>
						<span className="truncate text-meta text-muted-foreground tabular-nums">
							{[line.status, formatWhen(item.at, timeFormat)]
								.filter(Boolean)
								.join(" · ")}
						</span>
					</div>
					<span
						className={`inline-flex h-[22px] flex-none items-center gap-1 rounded-full px-2 font-label text-meta tabular-nums leading-none ${item.tab === "you" ? "bg-gold-soft text-foreground shadow-ring-gold" : "bg-state-selected text-soft-foreground shadow-hair"}`}
					>
						{timeLeft(line.expires_at)}
					</span>
				</div>
				{/* focused after something is done brings this item into the last one's place */}
				<h3
					tabIndex={-1}
					className="m-0 whitespace-pre-wrap text-title [overflow-wrap:anywhere]"
				>
					{line.title}
				</h3>
			</header>
			{answerable && r ? (
				<section className="flex flex-col gap-3 border-border border-t pt-5">
					<RequestReply request={r} onDone={onDone} />
					{/* answering the whole thread, or at length, is on the request's own page */}
					<Link
						to="/requests/$requestId"
						params={{ requestId: r.id }}
						aria-label={`Open ${nameOf(r.from)}'s request in full`}
						className="w-fit text-soft-foreground text-ui underline underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground"
					>
						Open the full request
					</Link>
				</section>
			) : (
				<section className="flex flex-col gap-3 border-border border-t pt-5">
					{note ? (
						<p className="m-0 text-body text-soft-foreground">{note}</p>
					) : null}
					<div>
						<RowAction row={row} onCancel={onCancel} />
					</div>
				</section>
			)}
		</article>
	);
}
