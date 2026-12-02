import { Link, useNavigate } from "@tanstack/react-router";
import {
	type ReactNode,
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
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import {
	type Approval,
	api,
	type InboxCount,
	type InboxItem,
	type MemberRequest,
} from "#/lib/api/index.ts";
import { arrowTab, decidedLine, timeLeft } from "#/lib/approvals.ts";
import {
	approvalOf,
	inboxTab,
	inboxType,
	type NeedsYouSearch,
	type NeedsYouTab,
	type NeedsYouType,
	questionRow,
	rowLine,
	sourceOf,
	type Target,
	tabCounts,
	targetOf,
} from "#/lib/needs-you.ts";
import type { WaitingRow } from "#/lib/pending.ts";
import {
	clock,
	formatWhen,
	scrollBehavior,
	usePref,
} from "#/lib/preferences.ts";
import { nameOf, waitsOnMe } from "#/lib/requests.ts";

const tabs: { id: NeedsYouTab; label: string }[] = [
	{ id: "you", label: "Needs you" },
	{ id: "fyi", label: "For your information" },
	{ id: "done", label: "Done" },
];

const chips: { id: NeedsYouType | undefined; label: string }[] = [
	{ id: undefined, label: "All" },
	{ id: "approvals", label: "Approvals" },
	{ id: "questions", label: "Questions" },
	{ id: "handoffs", label: "Handoffs" },
	{ id: "runs", label: "Failed runs" },
	{ id: "grants", label: "Grants ending" },
];

const plural: Record<NeedsYouType, string> = {
	approvals: "approvals",
	questions: "questions",
	handoffs: "browser handoffs",
	runs: "failed runs",
	grants: "grants ending",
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
	if (tab === "done")
		return type
			? `No ${plural[type]} settled this week.`
			: "Nothing settled this week.";
	return type
		? `No ${plural[type]} are waiting on others.`
		: "Nothing is waiting on your agent or on anyone else.";
}

/** When an item became what it is: settled for done, asked otherwise. */
const atOf = (item: InboxItem) => item.resolution?.at ?? item.created_at;

/**
 * Everything in the person's inbox, one tab at a time, in one list and detail: what needs you,
 * what's only for your information, and what settled this week. The list is the core's
 * `/v1/inbox`; an item's words and actions load when it opens, from the Approvals, Requests and
 * Pending pages' own parts.
 */
export function NeedsYouList({
	items: firstPage,
	next: firstNext,
	counts,
	approvals,
	me,
	tab,
	type,
	open,
	onView,
}: {
	/** The tab's first page, narrowed to the chip's type. */
	items: InboxItem[];
	/** The cursor of the page after it, if there is one. */
	next: string | null;
	/** The badges, or null when they couldn't be loaded. */
	counts: InboxCount | null;
	/** Waiting approvals, from the app frame: an approval's detail is read from these. */
	approvals: Approval[];
	/** The signed-in person's id: only the asker can open an approval's conversation. */
	me: string;
	tab: NeedsYouTab;
	type?: NeedsYouType;
	/** The approval to show, from its own link (a Slack or Twilio card's Open). */
	open?: string;
	/** Moves to another tab or chip, in the address. */
	onView: (view: NeedsYouSearch) => void;
}) {
	const navigate = useNavigate();
	const [chosen, setChosen] = useState<string | null>(
		open ? `approval:${open}` : null,
	);
	// Where the handled item was, so the next one in its place is shown once it leaves the list.
	const [at, setAt] = useState(0);
	const [said, setSaid] = useState("");
	const [cancelling, setCancelling] = useState<WaitingRow | null>(null);
	// Pages after the first, for the list the loader gave; a reload starts from the first again.
	const [more, setMore] = useState<{
		of: InboxItem[];
		items: InboxItem[];
		next: string | null;
	} | null>(null);
	const [loadingMore, setLoadingMore] = useState(false);
	const [moreFailed, setMoreFailed] = useState(false);
	// "N min left" counts down with the clock, not only when something reloads
	const [, tick] = useReducer((n: number) => n + 1, 0);
	useEffect(() => {
		const t = setInterval(tick, 30_000);
		return () => clearInterval(t);
	}, []);
	const extra = more?.of === firstPage ? more : null;
	const seen = new Set<string>();
	// a repeat across pages (an item that moved while paging) shows once, where it first came
	const list = [...firstPage, ...(extra?.items ?? [])].filter((i) => {
		if (seen.has(i.id)) return false;
		seen.add(i.id);
		return true;
	});
	const next = extra ? extra.next : firstNext;
	const badges = tabCounts(counts);
	const shown =
		list.find((i) => i.id === chosen) ??
		list[Math.min(at, list.length - 1)] ??
		null;
	const showMore = async () => {
		if (!next) return;
		setLoadingMore(true);
		setMoreFailed(false);
		try {
			const page = await api.inbox.list({
				tab: inboxTab[tab],
				...(type ? { type: inboxType[type] } : {}),
				cursor: next,
			});
			setMore({
				of: firstPage,
				items: [...(extra?.items ?? []), ...page.items],
				next: page.next,
			});
		} catch {
			setMoreFailed(true);
		} finally {
			setLoadingMore(false);
		}
	};
	const tabsId = useId();
	const tabList = useRef<HTMLDivElement>(null);
	const listBox = useRef<HTMLElement>(null);
	const detail = useRef<HTMLElement>(null);
	const single = useRef<HTMLDivElement>(null);
	const wide = useWide();
	// Below lg a picked item takes the list's place, as its own view with the way back above it.
	const alone = !wide && shown !== null && shown.id === chosen;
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
		setChosen(`approval:${open}`);
		if (list.some((i) => i.id === `approval:${open}`)) reveal();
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
	}, [shown?.id]);
	const view = (next: { tab?: NeedsYouTab; type?: NeedsYouType }) => {
		setChosen(null);
		setAt(0);
		setMore(null);
		setMoreFailed(false);
		refocus.current = false;
		const t = "tab" in next ? next.tab : tab;
		const ty = "type" in next ? next.type : type;
		onView({
			...(ty ? { type: ty } : {}),
			...(t === "fyi" || t === "done" ? { view: t } : {}),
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

	const shownDetail = shown ? (
		<ItemDetail
			key={shown.id}
			ref={detail}
			item={shown}
			approval={approvalOf(shown, approvals)}
			me={me}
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
							className={`flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border-0 px-2.5 font-label text-ui transition-[background-color,color,box-shadow] duration-140 ease-finish ${t.id === tab ? "bg-raised text-foreground shadow-raised" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
						>
							{t.label}
							{/* what settled needs nothing, so Done has no badge */}
							{t.id !== "done" && badges[t.id] ? (
								<span
									className={`grid h-4 min-w-4 place-items-center rounded-full px-1 text-micro tabular-nums leading-none ${t.id === "you" ? "bg-gold-solid text-gold-ink" : "bg-state-selected text-soft-foreground"}`}
								>
									{badges[t.id]}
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
					{list.length === 0 ? (
						<p className="m-0 px-3 py-4 text-muted-foreground text-ui">
							{emptyText(tab, type)}
						</p>
					) : (
						<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
							{list.map((item, i) => (
								<li key={item.id}>
									<ItemRow
										item={item}
										approval={approvalOf(item, approvals)}
										on={item.id === shown?.id}
										onPick={() => {
											setChosen(item.id);
											setAt(i);
											refocus.current = false;
											reveal();
										}}
									/>
								</li>
							))}
						</ul>
					)}
					{next ? (
						<div className="flex flex-wrap items-center gap-2 px-3 pt-2">
							<Button
								size="xs"
								variant="outline"
								disabled={loadingMore}
								onClick={() => void showMore()}
							>
								Show more
							</Button>
							{moreFailed ? (
								<p role="alert" className="m-0 text-meta text-muted-foreground">
									More couldn't be loaded. Try again.
								</p>
							) : null}
						</div>
					) : null}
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

/** One item in the list: what it's for, who it's from and when, and its time left. */
function ItemRow({
	item,
	approval,
	on,
	onPick,
}: {
	item: InboxItem;
	approval: Approval | null;
	on: boolean;
	onPick: () => void;
}) {
	const timeFormat = usePref(clock);
	const line = rowLine(item, approval);
	const detail = [line.who, line.status, formatWhen(atOf(item), timeFormat)]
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
				mark={
					item.tab === "needs_you"
						? "needs-you"
						: item.tab === "done"
							? "done"
							: "working"
				}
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
			{line.expires_at ? (
				<span className="flex-none text-meta text-muted-foreground tabular-nums">
					{timeLeft(line.expires_at)}
				</span>
			) : null}
		</button>
	);
}

type DetailProps = {
	ref?: Ref<HTMLElement>;
	item: InboxItem;
	onDone: (outcome: string, conversation?: string | null) => void;
	onCancel: (row: WaitingRow) => void;
};

/**
 * The chosen item in full. The inbox holds no words, so they load here, for this item only: an
 * approval from the app frame's waiting approvals, a question from its request, a handoff's site
 * from its browser. What settled, or has no detail of its own, shows what the inbox says and where
 * to go.
 */
function ItemDetail({
	approval,
	me,
	...props
}: DetailProps & { approval: Approval | null; me: string }) {
	const { item, onDone, ref } = props;
	if (item.tab !== "done") {
		if (approval?.state === "pending")
			return (
				<AskDetail
					ref={ref}
					approval={approval}
					mine={approval.requested_by.id === me}
					onDecided={(_, approved) =>
						onDone(
							decidedLine(approval, approved),
							// the core opens a conversation only to the one who asked in it
							approval.requested_by.id === me ? approval.conversation : null,
						)
					}
				/>
			);
		if (item.type === "question") return <QuestionDetail {...props} me={me} />;
		if (item.type === "handoff") return <HandoffDetail {...props} />;
	}
	return <InfoDetail ref={ref} item={item} />;
}

/** A question, read from its request when it opens. */
function QuestionDetail({ me, ...props }: DetailProps & { me: string }) {
	const { item, ref } = props;
	const [request, setRequest] = useState<MemberRequest | null>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, retry] = useReducer((n: number) => n + 1, 0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a retry loads it again
	useEffect(() => {
		let live = true;
		setFailed(false);
		api.requests.get(sourceOf(item)).then(
			(r) => live && setRequest(r),
			() => live && setFailed(true),
		);
		return () => {
			live = false;
		};
	}, [item.id, attempt]);
	const row = request ? questionRow(request, me) : null;
	if (request && row)
		return <WaitingDetail {...props} row={row} request={request} />;
	// your agent answered on its own: what went, and the request it went to
	if (request?.answer?.path === "auto" && request.to.id === me)
		return (
			<Shell
				ref={ref}
				item={item}
				title={request.question}
				who={`${nameOf(request.from)} · ${nameOf(request.agent, "an agent")}`}
				status="Your agent answered at once: it used nothing private to you"
			>
				<p className="m-0 whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
					{request.answer.text}
				</p>
				<div>
					<TargetLink target={{ to: "request", id: request.id }} />
				</div>
			</Shell>
		);
	// settled since the list loaded: what the inbox says
	if (request) return <InfoDetail ref={ref} item={item} />;
	return (
		<Shell ref={ref} item={item} title={rowLine(item).title}>
			{failed ? (
				<div className="flex flex-wrap items-center gap-2">
					<p role="alert" className="m-0 text-body text-soft-foreground">
						This question couldn't be loaded.
					</p>
					<Button size="xs" variant="outline" onClick={retry}>
						Try again
					</Button>
				</div>
			) : (
				<p className="m-0 text-body text-muted-foreground">Loading…</p>
			)}
		</Shell>
	);
}

/** A browser handed to you: its one action is at hand at once, and its site loads when it opens. */
function HandoffDetail(props: DetailProps) {
	const target = targetOf(props.item.link);
	const session = target?.to === "browser" ? target.id : null;
	const [host, setHost] = useState<string | null>(null);
	useEffect(() => {
		if (!session) return;
		let live = true;
		// the site is only a nicer line: without it the handoff still opens
		api.browser.get(session).then(
			(b) => live && setHost(b.host),
			() => {},
		);
		return () => {
			live = false;
		};
	}, [session]);
	if (!session) return <InfoDetail ref={props.ref} item={props.item} />;
	const row: WaitingRow = {
		id: sourceOf(props.item),
		kind: "Browser",
		title: props.item.summary,
		who: host || "A site",
		name: host || "a site",
		status: "",
		expires_at: props.item.expires_at ?? "",
		action: { to: "browser", session },
	};
	return <WaitingDetail {...props} row={row} request={null} />;
}

/** Who a waiting row is from, as the Needs you page has always said it. */
function waitingWho(row: WaitingRow, r: MemberRequest | null): string {
	if (row.kind === "Browser") return `Your agent · ${row.who}`;
	if (row.action.to === "cancel")
		return `Your agent asked ${row.name || "a teammate"}`;
	return r ? `${nameOf(r.from)} · ${nameOf(r.agent, "an agent")}` : row.who;
}

/** The detail's frame: who and when, the time left, and the title it is focused by. */
function Shell({
	ref,
	item,
	title,
	who,
	status,
	children,
}: {
	ref?: Ref<HTMLElement>;
	item: InboxItem;
	title: string;
	who?: string;
	status?: string;
	children: ReactNode;
}) {
	const timeFormat = usePref(clock);
	const line = rowLine(item);
	const expires = line.expires_at;
	return (
		<article
			ref={ref}
			aria-label={title}
			className="rim flex min-w-0 flex-1 flex-col gap-6 rounded-window bg-raised p-5 sm:p-7"
		>
			<header className="flex flex-col gap-4">
				<div className="flex items-center gap-3">
					<div className="flex min-w-0 flex-1 flex-col">
						<span className="truncate font-label text-foreground text-ui">
							{who ?? line.who}
						</span>
						<span className="truncate text-meta text-muted-foreground tabular-nums">
							{[status ?? line.status, formatWhen(atOf(item), timeFormat)]
								.filter(Boolean)
								.join(" · ")}
						</span>
					</div>
					{expires ? (
						<span
							className={`inline-flex h-[22px] flex-none items-center gap-1 rounded-full px-2 font-label text-meta tabular-nums leading-none ${item.tab === "needs_you" ? "bg-gold-soft text-foreground shadow-ring-gold" : "bg-state-selected text-soft-foreground shadow-hair"}`}
						>
							{timeLeft(expires)}
						</span>
					) : null}
				</div>
				{/* focused after something is done brings this item into the last one's place */}
				<h3
					tabIndex={-1}
					className="m-0 whitespace-pre-wrap text-title [overflow-wrap:anywhere]"
				>
					{title}
				</h3>
			</header>
			<section className="flex flex-col gap-3 border-border border-t pt-5">
				{children}
			</section>
		</article>
	);
}

/** What each type says beyond its title, and its way onward. */
const infoNotes: Partial<Record<InboxItem["type"], string>> = {
	run_failed:
		"It runs again at its next time. Open the run to see where it stopped.",
	grant_ending:
		"When it ends, the agent can no longer use this tool. Renew it in Settings to keep it.",
};

const targetLabel: Record<Target["to"], string> = {
	conversation: "Open the conversation",
	request: "Open the request",
	browser: "Open the browser",
	activity: "Open Activity",
	tools: "Renew in Settings",
};

/** Where an item is handled, as a link the router knows. */
function TargetLink({ target }: { target: Target }) {
	const className = buttonVariants({ size: "xs", variant: "outline" });
	const label = targetLabel[target.to];
	switch (target.to) {
		case "conversation":
			return (
				<Link
					to="/agent/$conversationId"
					params={{ conversationId: target.id }}
					className={className}
				>
					{label}
				</Link>
			);
		case "request":
			return (
				<Link
					to="/requests/$requestId"
					params={{ requestId: target.id }}
					className={className}
				>
					{label}
				</Link>
			);
		case "browser":
			return (
				<Link
					to="/browser/$sessionId"
					params={{ sessionId: target.id }}
					className={className}
				>
					{label}
				</Link>
			);
		case "activity":
			return (
				<Link to="/activity" className={className}>
					{label}
				</Link>
			);
		case "tools":
			return (
				<Link to="/" search={{ settings: "tools" }} className={className}>
					{label}
				</Link>
			);
	}
}

/** An item with no detail of its own, or one that settled: what the inbox says, and where to go. */
function InfoDetail({
	ref,
	item,
}: {
	ref?: Ref<HTMLElement>;
	item: InboxItem;
}) {
	const line = rowLine(item);
	// a settled browser is gone; its link would open nothing
	const target =
		item.type === "handoff" && item.tab === "done" ? null : targetOf(item.link);
	const note = item.tab === "done" ? "" : (infoNotes[item.type] ?? "");
	return (
		<Shell ref={ref} item={item} title={line.title}>
			{note ? (
				<p className="m-0 text-body text-soft-foreground">{note}</p>
			) : null}
			{target ? (
				<div>
					<TargetLink target={target} />
				</div>
			) : null}
		</Shell>
	);
}

/**
 * A question or a handoff in full: a question asked of you is answered here (or handed to your
 * agent, or declined); anything else has its one action from the Pending page.
 */
function WaitingDetail({
	ref,
	item,
	row,
	request: r,
	onDone,
	onCancel,
}: DetailProps & { row: WaitingRow; request: MemberRequest | null }) {
	// a question asked of you, or your agent's draft of its answer held for you
	const answerable =
		item.tab === "needs_you" &&
		r !== null &&
		waitsOnMe(r) &&
		row.action.to === "request";
	const note =
		row.action.to === "cancel"
			? `Your agent picks this up again once ${row.name || "your teammate"} answers, and tells you in the chat it came from.`
			: r?.state === "working"
				? "Your agent is drafting an answer. If it uses nothing private to you, it goes at once; otherwise it waits here for you."
				: "";
	return (
		<Shell
			ref={ref}
			item={item}
			title={row.title}
			who={waitingWho(row, r)}
			status={row.status}
		>
			{answerable && r ? (
				<>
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
				</>
			) : (
				<>
					{note ? (
						<p className="m-0 text-body text-soft-foreground">{note}</p>
					) : null}
					<div>
						<RowAction row={row} onCancel={onCancel} />
					</div>
				</>
			)}
		</Shell>
	);
}
