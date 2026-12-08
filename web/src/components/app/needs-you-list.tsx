import { Link, useNavigate } from "@tanstack/react-router";
import {
	createContext,
	type ReactNode,
	type Ref,
	useContext,
	useEffect,
	useId,
	useReducer,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { QuickDecide } from "#/components/agent/decide.tsx";
import { AskDetail } from "#/components/app/approval-list.tsx";
import {
	AgentReplyReview,
	AlwaysAllowOffer,
	StandingChoice,
} from "#/components/app/needs-you-cards.tsx";
import { quietLink } from "#/components/app/page.tsx";
import { CancelDialog, RowAction } from "#/components/app/pending-list.tsx";
import { RequestReply } from "#/components/app/request-reply.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import {
	ApiError,
	type Approval,
	api,
	type InboxCount,
	type InboxItem,
	type MemberRequest,
} from "#/lib/api/index.ts";
import { arrowTab, decidedLine, timeLeft } from "#/lib/approvals.ts";
import { avatarFor } from "#/lib/avatars.ts";
import {
	approvalOf,
	digestLine,
	inboxTab,
	inboxType,
	linkedQuestion,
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
import { isOpen, nameOf, requestStatus, waitsOnMe } from "#/lib/requests.ts";
import { toActivity } from "#/lib/side-panel.ts";

const tabs: { id: NeedsYouTab; label: string }[] = [
	{ id: "you", label: "Needs you" },
	{ id: "fyi", label: "Waiting on others" },
	{ id: "done", label: "Done" },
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

/** Set where the detail opens in its own row (the side panel): a smaller card, no frame. */
const Compact = createContext(false);

/** When an item became what it is: settled for done, asked otherwise. */
const atOf = (item: InboxItem) => item.resolution?.at ?? item.created_at;

/** A handled row kept in its slot, as it was, with what was done, until the pointer leaves the list. */
type Held = {
	item: InboxItem;
	approval: Approval | null;
	at: number;
	said: string;
	/** An ask the person just approved: offered to always allow. */
	approved: boolean;
};

/** The rows with each held one back in the slot it had, so nothing moves under the pointer. */
function withHeld(live: InboxItem[], held: Held[]): InboxItem[] {
	const list = [...live];
	for (const h of [...held].sort((a, b) => a.at - b.at))
		list.splice(Math.min(h.at, list.length), 0, h.item);
	return list;
}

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
	narrow = false,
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
	/** The item a link names: an approval (a Slack or Twilio card), or a question with `type`. */
	open?: string;
	/** Moves to another tab or chip, in the address. */
	onView: (view: NeedsYouSearch) => void;
	/** In the side panel: always the list, then a picked item on its own with the way back. */
	narrow?: boolean;
}) {
	const navigate = useNavigate();
	// a link names an approval, or a question with the Questions type (an email's /requests/{id})
	const linked = open
		? `${type === "questions" ? "question" : "approval"}:${open}`
		: null;
	const [chosen, setChosen] = useState<string | null>(linked);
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
	const pinned = usePinnedQuestion(
		type === "questions" ? open : undefined,
		firstPage,
		me,
	);
	const [held, setHeld] = useState<Held[]>([]);
	const [leaving, setLeaving] = useState(false);
	// handled here: kept out of the list even if a reload still has it, so it can't come back
	const handled = useRef(new Set<string>());
	const seen = new Set<string>(handled.current);
	// a repeat across pages (an item that moved while paging) shows once, where it first came
	const live = [
		...(pinned.item ? [pinned.item] : []),
		...firstPage,
		...(extra?.items ?? []),
	].filter((i) => {
		if (seen.has(i.id)) return false;
		seen.add(i.id);
		return true;
	});
	const list = withHeld(live, held);
	const heldAs = new Map(held.map((h) => [h.item.id, h]));
	const next = extra ? extra.next : firstNext;
	const badges = tabCounts(counts);
	const shown =
		live.find((i) => i.id === chosen) ??
		live[Math.min(at, live.length - 1)] ??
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
	const headingId = useId();
	const tabList = useRef<HTMLDivElement>(null);
	const listBox = useRef<HTMLElement>(null);
	const detail = useRef<HTMLElement>(null);
	const single = useRef<HTMLDivElement>(null);
	const wide = useWide() && !narrow;
	// Below lg a picked item takes the list's place, as its own view with the way back above it; in
	// the panel it opens in its own row instead.
	const alone = !wide && !narrow && shown !== null && shown.id === chosen;
	const reveal = () => {
		if (wide) return;
		requestAnimationFrame(() => {
			(narrow ? detail.current : single.current)?.scrollIntoView({
				// in its own row, only as far as it takes to see it
				block: narrow ? "nearest" : "start",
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
				?.querySelector<HTMLElement>('li button[aria-current="true"]')
				?.focus(),
		);
	};
	// A card's link shows its approval, also when followed with the page open. One the list doesn't
	// hold (decided, expired, not yours) leaves the list as it is.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only a new link moves the choice
	useEffect(() => {
		if (!linked) return;
		setChosen(linked);
		if (list.some((i) => i.id === linked)) reveal();
	}, [linked]);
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
		setHeld([]);
		handled.current.clear();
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
	// The row's own button for the item after a handled one, else the one before; else the tab.
	const focusAfter = useRef<string | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: it runs once a handled row is held
	useEffect(() => {
		const id = focusAfter.current;
		if (!id) return;
		focusAfter.current = null;
		const rows = [
			...(listBox.current?.querySelectorAll<HTMLElement>("li[data-item]") ??
				[]),
		];
		const k = rows.findIndex((r) => r.dataset.item === id);
		const free = (r: HTMLElement) => !r.hasAttribute("data-held");
		const to =
			rows.slice(k + 1).find(free) ?? rows.slice(0, k).reverse().find(free);
		(
			to?.querySelector<HTMLElement>("button") ??
			// the panel's tabs, when its list has no tabs of its own
			(
				tabList.current ?? listBox.current?.closest("aside")
			)?.querySelector<HTMLElement>('[aria-selected="true"]')
		)?.focus();
	}, [held]);
	// held rows fold away once the pointer is off the list, where their going moves nothing it's on
	const release = () => {
		setLeaving(true);
		setTimeout(() => {
			setHeld([]);
			setLeaving(false);
		}, 160);
	};
	// Success is said where the person looks, since the item leaves the list on the reload.
	const done = (
		item: InboxItem,
		text: string,
		conversation?: string | null,
		approved = false,
	) => {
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
		handled.current.add(item.id);
		setHeld((h) => [
			...h,
			{
				item,
				approval: approvalOf(item, approvals),
				at: list.findIndex((i) => i.id === item.id),
				said: text,
				approved,
			},
		]);
		// beside the list, the next item's card takes the focus; in the panel, the next row
		if (narrow) focusAfter.current = item.id;
		else refocus.current = true;
	};

	const shownDetail = shown ? (
		<ItemDetail
			key={shown.id}
			ref={detail}
			item={shown}
			approval={approvalOf(shown, approvals)}
			request={pinned.item?.id === shown.id ? pinned.request : null}
			me={me}
			onDone={(text, conversation, approved) =>
				done(shown, text, conversation, approved)
			}
			onCancel={setCancelling}
			compact={narrow}
		/>
	) : null;

	// a tab with nothing in it isn't there, unless it's the one open; Done holds nothing waiting; tabs show no counts (ORY-319)
	const shownTabs = tabs.filter(
		(t) =>
			t.id === tab ||
			counts === null ||
			(t.id === "done" ? counts.done > 0 : badges[t.id] > 0),
	);

	return (
		<div className="flex min-w-0 flex-col gap-4">
			{type ? (
				<p className="m-0 flex items-center gap-2 text-[13.5px] text-muted-foreground">
					Only {plural[type]}
					<span aria-hidden="true">·</span>
					<button
						type="button"
						onClick={() => view({ type: undefined })}
						className={quietLink}
					>
						Show everything
					</button>
				</p>
			) : null}
			<div
				className={
					narrow
						? "flex flex-col gap-4"
						: "flex flex-col gap-8 lg:flex-row lg:items-start lg:gap-12"
				}
			>
				<section
					ref={listBox}
					hidden={alone}
					aria-labelledby={headingId}
					className={`flex w-full min-w-0 flex-none flex-col gap-4 ${narrow ? "" : "lg:sticky lg:top-8 lg:w-[360px]"}`}
				>
					{/* in the panel each tab is its own list, so it is named by its tab, not "Needs you" */}
					<h2 id={headingId} className="sr-only">
						{narrow
							? (tabs.find((t) => t.id === tab)?.label ?? "Needs you")
							: "Needs you"}
					</h2>
					{/* the panel shows each view as its own section instead */}
					{!narrow && shownTabs.length > 1 ? (
						<div
							ref={tabList}
							role="tablist"
							aria-label="Whose turn"
							// arrow keys move between the tabs shown
							onKeyDown={(e) => {
								const next = arrowTab(
									shownTabs.map((t) => t.id),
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
							className="flex items-center"
						>
							{shownTabs.map((t) => (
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
									className={`mr-[22px] flex h-[30px] cursor-pointer items-center gap-1.5 whitespace-nowrap border-0 bg-transparent p-0 font-medium text-[14px] outline-none transition-[color] duration-140 ease-finish focus-visible:ring-2 focus-visible:ring-ring/60 ${t.id === tab ? "text-foreground shadow-[inset_0_-1.5px_0_var(--text)]" : "text-muted-foreground hover:text-soft-foreground"}`}
								>
									{t.label}
								</button>
							))}
						</div>
					) : null}
					<div
						role="tabpanel"
						id={`${tabsId}-panel`}
						aria-labelledby={`${tabsId}-${tab}`}
					>
						{pinned.gone ? (
							<output className="m-0 block pb-2 text-[13.5px] text-faint-foreground">
								The question that link names is gone, or isn't yours to see.
							</output>
						) : pinned.failed ? (
							<div className="flex flex-wrap items-center gap-3 pb-2 text-[13.5px] text-faint-foreground">
								<p role="alert" className="m-0">
									The question that link names couldn't be loaded.
								</p>
								<button
									type="button"
									onClick={pinned.retry}
									className={quietLink}
								>
									Try again
								</button>
							</div>
						) : null}
						{list.length === 0 ? (
							<p className="m-0 py-2 text-[13.5px] text-faint-foreground">
								{emptyText(tab, type)}
							</p>
						) : (
							<ul
								// in the panel, rows keep inside its edges
								className={`m-0 flex list-none flex-col gap-0.5 p-0 ${narrow ? "" : "-mx-3"}`}
								onPointerLeave={(e) => {
									// a finger "leaves" as it lifts, right where the next row would slide in
									if (held.length && !leaving && e.pointerType !== "touch")
										release();
								}}
							>
								{list.map((item, i) => {
									const h = heldAs.get(item.id);
									return (
										<li
											key={item.id}
											data-item={item.id}
											data-held={h ? "" : undefined}
											inert={h && leaving}
											className={
												h
													? `grid transition-[grid-template-rows,opacity] duration-160 ease-finish ${leaving ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]"}`
													: undefined
											}
										>
											<ItemRow
												item={item}
												approval={h ? h.approval : approvalOf(item, approvals)}
												me={me}
												said={h?.said}
												offer={h?.approved ? sourceOf(item) : undefined}
												on={narrow ? item.id === chosen : item.id === shown?.id}
												onPick={() => {
													// what was handled stays only to be seen
													if (h) return;
													// in the panel a second tap folds the row again
													if (narrow && item.id === chosen) return back();
													setChosen(item.id);
													setAt(i);
													refocus.current = false;
													reveal();
												}}
												onDone={(text, conversation, approved) =>
													done(item, text, conversation, approved)
												}
											>
												{/* the panel opens an item in its own row, not a view of its own */}
												{narrow && item.id === chosen ? (
													<Compact.Provider value>
														{shownDetail}
													</Compact.Provider>
												) : null}
											</ItemRow>
										</li>
									);
								})}
							</ul>
						)}
						{next ? (
							<div className="flex flex-wrap items-center gap-3 pt-3">
								<button
									type="button"
									disabled={loadingMore}
									onClick={() => void showMore()}
									className={quietLink}
								>
									Show more
								</button>
								{moreFailed ? (
									<p
										role="alert"
										className="m-0 text-meta text-muted-foreground"
									>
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
					<div ref={single} className="flex min-w-0 flex-1 flex-col gap-3">
						<button
							type="button"
							onClick={back}
							className={`${quietLink} self-start`}
						>
							<Icon name="chevron-right" size={14} className="rotate-180" />
							Back to the list
						</button>
						{shownDetail}
					</div>
				) : wide ? (
					shownDetail
				) : null}
			</div>
			<CancelDialog row={cancelling} onClose={() => setCancelling(null)} />
		</div>
	);
}

/**
 * The question a link names (an email's, a Slack card's, Home's), when the tab's first page doesn't
 * hold it: one your agent asked, one that settled, or one further down (ORY-279). It's read on its
 * own and shown first, opened, as its link promised; again whenever the list reloads, so an answer
 * moves it on.
 */
function usePinnedQuestion(
	id: string | undefined,
	page: InboxItem[],
	me: string,
) {
	const listed = id ? page.some((i) => i.id === `question:${id}`) : true;
	const [got, setGot] = useState<{
		id: string;
		request: MemberRequest | null;
		failed: boolean;
	} | null>(null);
	const [attempt, retry] = useReducer((n: number) => n + 1, 0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a reload of the list, or a retry, reads it again
	useEffect(() => {
		if (!id || listed) return;
		let live = true;
		api.requests.get(id).then(
			(request) => live && setGot({ id, request, failed: false }),
			// gone, or not yours: say so rather than open another question
			(e) =>
				live &&
				setGot({
					id,
					request: null,
					failed: !(e instanceof ApiError && e.status === 404),
				}),
		);
		return () => {
			live = false;
		};
	}, [id, listed, page, attempt]);
	const mine = got && got.id === id && !listed ? got : null;
	return {
		item: mine?.request ? linkedQuestion(mine.request, me) : null,
		request: mine?.request ?? null,
		gone: !!mine && !mine.request && !mine.failed,
		failed: !!mine?.failed,
		retry,
	};
}

/**
 * One item in the list: what it's for, who it's from and when, and its time left. An approval the
 * viewer can decide has Approve and Deny at hand, until its row is open with the whole card.
 */
function ItemRow({
	item,
	approval,
	me,
	said,
	offer,
	on,
	onPick,
	onDone,
	children,
}: {
	item: InboxItem;
	approval: Approval | null;
	me: string;
	/** What was done, once handled: said where its buttons were. */
	said?: string;
	/** The approval just approved, offered to always allow beside what was said. */
	offer?: string;
	on: boolean;
	onPick: () => void;
	onDone: (
		outcome: string,
		conversation?: string | null,
		approved?: boolean,
	) => void;
	/** The item opened in this same slot, in the panel. */
	children?: ReactNode;
}) {
	const timeFormat = usePref(clock);
	const line = rowLine(item, approval);
	const who = [line.who, line.status].filter(Boolean).join(" · ");
	const quick =
		!said &&
		!on &&
		item.tab === "needs_you" &&
		approval?.state === "pending" &&
		approval.can_decide
			? approval
			: null;
	return (
		<div
			className={`rounded-[14px] g2 transition-[background-color] duration-140 ease-finish ${on ? "bg-glass-on" : "hover:bg-state-hover"} ${said ? "min-h-0 overflow-hidden" : ""}`}
		>
			<button
				type="button"
				aria-current={on ? "true" : undefined}
				aria-expanded={on}
				onClick={onPick}
				// chosen: a raised row; the title keeps its weight, so nothing reflows
				className="flex min-h-14 w-full cursor-pointer items-center gap-3 rounded-[14px] g2 border-0 bg-transparent px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
			>
				<RowFace item={item} />
				<span className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="line-clamp-2 font-label text-foreground text-ui [overflow-wrap:anywhere]">
						{line.title}
					</span>
					{/* who can be cut short; when never is */}
					<span className="flex min-w-0 text-meta text-muted-foreground tabular-nums">
						{who ? <span className="truncate">{who}</span> : null}
						<span className="flex-none whitespace-pre">
							{who ? " · " : ""}
							{formatWhen(atOf(item), timeFormat)}
						</span>
					</span>
				</span>
				{line.expires_at ? (
					<span className="flex-none self-start pt-0.5 text-meta text-muted-foreground tabular-nums">
						{timeLeft(line.expires_at)}
					</span>
				) : null}
			</button>
			{said ? (
				<div className="-mt-1 flex flex-wrap items-center gap-x-1.5 pr-3 pb-2.5 pl-[50px]">
					<output className="flex h-6.5 items-center text-meta text-muted-foreground">
						{said}
					</output>
					{offer ? <AlwaysAllowOffer approval={offer} /> : null}
				</div>
			) : quick ? (
				<div className="-mt-1 pr-3 pb-2.5 pl-[50px]">
					<QuickDecide
						approval={quick}
						onDecided={(_, approved) =>
							onDone(
								decidedLine(quick, approved),
								quick.requested_by.id === me ? quick.conversation : null,
								approved,
							)
						}
					/>
				</div>
			) : null}
			{children ? <div className="px-3 pt-1 pb-3.5">{children}</div> : null}
		</div>
	);
}

/** Who an item is from, as Home's queue draws it: a teammate's initial, else its agent's character. */
function RowFace({ item }: { item: InboxItem }) {
	const settled = item.tab === "done" ? "opacity-55" : "";
	if (item.type === "question" && item.owner)
		return (
			<span
				aria-hidden="true"
				className={`grid size-[26px] flex-none place-items-center rounded-full bg-glass-on font-semibold text-[10px] text-foreground shadow-[inset_0_0_0_0.5px_var(--hair)] ${settled}`}
			>
				{item.owner.name[0]?.toUpperCase() ?? "?"}
			</span>
		);
	return (
		<AgentAvatar
			character={avatarFor(item.agent ?? { id: item.id })}
			size={26}
			className={`flex-none ${settled}`}
		/>
	);
}

type DetailProps = {
	ref?: Ref<HTMLElement>;
	item: InboxItem;
	/** Opened in its own row in the panel: a smaller card. */
	compact?: boolean;
	onDone: (
		outcome: string,
		conversation?: string | null,
		approved?: boolean,
	) => void;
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
	request,
	me,
	...props
}: DetailProps & {
	approval: Approval | null;
	/** The question, when it was already read for its link. */
	request: MemberRequest | null;
	me: string;
}) {
	const { item, onDone, ref } = props;
	// a question that settled still shows what was asked and how it ended
	if (item.type === "question")
		return <QuestionDetail {...props} known={request} me={me} />;
	if (item.type === "standing_suggestion" && item.suggestion)
		return (
			<Shell ref={ref} item={item} title={rowLine(item).title}>
				<StandingChoice item={item} onDone={(text) => onDone(text)} />
			</Shell>
		);
	if (item.type === "agent_reply" && item.tab === "needs_you")
		return (
			<Shell ref={ref} item={item} title={rowLine(item).title}>
				<AgentReplyReview item={item} onDone={(text) => onDone(text)} />
			</Shell>
		);
	if (item.tab !== "done") {
		if (approval?.state === "pending")
			return (
				<AskDetail
					ref={ref}
					compact={props.compact}
					approval={approval}
					mine={approval.requested_by.id === me}
					onDecided={(_, approved) =>
						onDone(
							decidedLine(approval, approved),
							// the core opens a conversation only to the one who asked in it
							approval.requested_by.id === me ? approval.conversation : null,
							approved,
						)
					}
				/>
			);
		if (item.type === "handoff") return <HandoffDetail {...props} />;
	}
	return <InfoDetail ref={ref} item={item} />;
}

/** A question, read from its request when it opens. */
function QuestionDetail({
	me,
	known,
	...props
}: DetailProps & { me: string; known: MemberRequest | null }) {
	const { item, ref } = props;
	const [request, setRequest] = useState<MemberRequest | null>(known);
	const [failed, setFailed] = useState(false);
	const [attempt, retry] = useReducer((n: number) => n + 1, 0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a retry loads it again
	useEffect(() => {
		if (known && attempt === 0) return;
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
	const row =
		request && isOpen(request.state) ? questionRow(request, me) : null;
	if (request && row)
		return <WaitingDetail {...props} row={row} request={request} />;
	// settled, or your agent answered on its own: what was asked and how it ended
	if (request)
		return <SettledQuestion ref={ref} item={item} request={request} me={me} />;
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

/** The way from a question's row to the whole of it, on a page of its own (ORY-279). */
function FullRequestLink({ id }: { id: string }) {
	return (
		<Link
			to="/requests/$requestId"
			params={{ requestId: id }}
			search={{ full: true }}
			className={`${quietLink} self-start`}
		>
			Open the full request
		</Link>
	);
}

/** A question that settled (or that your agent answered on its own): what was asked, and the answer. */
function SettledQuestion({
	ref,
	item,
	request: r,
	me,
}: {
	ref?: Ref<HTMLElement>;
	item: InboxItem;
	request: MemberRequest;
	me: string;
}) {
	const askedMe = r.to.id === me;
	const box = askedMe ? "inbox" : "sent";
	const answer = r.answer;
	return (
		<Shell
			ref={ref}
			item={item}
			title={r.question}
			who={
				askedMe
					? `${nameOf(r.from)} · ${nameOf(r.agent, "an agent")}`
					: `Your agent asked ${nameOf(r.to, "a teammate")}`
			}
			status={
				// `path` is the asked member's alone
				askedMe && answer?.path === "auto"
					? "Your agent answered at once: it used nothing private to you"
					: requestStatus(r, box)
			}
		>
			{answer ? (
				<p className="m-0 whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
					{answer.text}
				</p>
			) : (
				<p className="m-0 text-body text-soft-foreground">
					{requestStatus(r, box)}.
				</p>
			)}
			<FullRequestLink id={r.id} />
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
	const compact = useContext(Compact);
	const line = rowLine(item);
	const expires = line.expires_at;
	return (
		<article
			ref={ref}
			aria-label={title}
			// Home's Needs you card: gold only where it's the viewer's turn; in a row, only what the row
			// doesn't already say
			className={
				compact
					? "flex min-w-0 flex-col gap-3"
					: `flex min-w-0 flex-1 flex-col gap-6 rounded-[28px] g2 px-5 py-6 sm:px-[30px] sm:pt-7 sm:pb-[26px] ${item.tab === "needs_you" ? "shadow-[inset_0_0_0_0.5px_var(--gold-hair)]" : "shadow-[inset_0_0_0_0.5px_var(--hair)]"}`
			}
		>
			<header className="flex flex-col gap-4">
				<div hidden={compact} className="flex items-center gap-3">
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
							className={`inline-flex flex-none items-center gap-1 font-label text-meta tabular-nums leading-none ${item.tab === "needs_you" ? "text-gold-text" : "text-muted-foreground"}`}
						>
							{timeLeft(expires)}
						</span>
					) : null}
				</div>
				{/* focused after something is done brings this item into the last one's place */}
				<h3
					tabIndex={-1}
					className={`m-0 whitespace-pre-wrap font-medium text-foreground tracking-[-0.025em] outline-none [overflow-wrap:anywhere] ${compact ? "text-[15px] leading-[1.35]" : "text-[22px] leading-[1.25]"}`}
				>
					{title}
				</h3>
			</header>
			<section className="flex flex-col gap-3">{children}</section>
		</article>
	);
}

/** What each type says beyond its title, and its way onward. */
const infoNotes: Partial<Record<InboxItem["type"], string>> = {
	run_failed:
		"It runs again at its next time. Open the run to see where it stopped.",
	grant_ending:
		"When it ends, the agent can no longer use this tool. Renew it in Settings to keep it.",
	admin_access:
		"Admins can read a chat for a short time, and each time is kept in the audit log.",
};

const targetLabel: Record<Target["to"], string> = {
	conversation: "Open the conversation",
	request: "Open the request",
	browser: "Open the browser",
	team: "Open the team",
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
					search={{ full: true }}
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
		case "team":
			return (
				<Link
					to="/teams/$teamId"
					params={{ teamId: target.id }}
					className={className}
				>
					{label}
				</Link>
			);
		case "activity":
			return (
				<Link to="." search={toActivity} className={className}>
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
			{item.digest ? (
				<p className="m-0 text-body text-soft-foreground">
					{digestLine(item.digest)}
				</p>
			) : null}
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
				<RequestReply request={r} onDone={onDone} />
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
			{/* a longer answer, or one for the whole thread, is written on the request's own page */}
			{r ? <FullRequestLink id={r.id} /> : null}
		</Shell>
	);
}
