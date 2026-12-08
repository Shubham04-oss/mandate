import { Link, useSearch } from "@tanstack/react-router";
import { cn } from "cn";
import {
	type FormEvent,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { useStartConversation } from "#/components/agent/use-start-conversation.ts";
import { ChatAskReply } from "#/components/app/request-reply.tsx";
import { agentChat } from "#/components/app/sidebar/model.ts";
import { InboxPanel, useHomeInbox } from "#/components/home/home-inbox.tsx";
import { useMentionPicker } from "#/components/home/mention-picker.tsx";
import { TodayStrip } from "#/components/home/today-strip.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { isOwn } from "#/lib/agent-profile.ts";
import type {
	Activity,
	Agent,
	Approval,
	Conversation,
	HomeInbox,
	InboxItem,
	Me,
	MemberRequest,
	Today,
} from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
import { titleTags } from "#/lib/conversation.ts";
import { outgoing, type Pick } from "#/lib/mention.ts";
import { clock, formatTime, formatWhen, usePref } from "#/lib/preferences.ts";
import {
	agentStanding,
	awayRows,
	awayShown,
	chatLine,
	currentItem,
	dateLine,
	greeting,
	handledForMe,
	homeAgents,
	laterItem,
	type NeedCard,
	needCard,
	recentChats,
	summaryLine,
	yourAgents,
} from "./model.ts";

/** What Home is drawn from: the app frame's data, and the activity Home loads itself. */
export type DashboardData = {
	me: Me;
	agents: Agent[];
	pending: Approval[];
	chats: Conversation[];
	/** The inbox's Needs you items, first page. */
	needs: InboxItem[];
	/** The inbox's Needs you count; null when it didn't load. */
	needsCount: number | null;
	/** Teammates' questions waiting on the viewer. */
	asking: MemberRequest[];
	/** The newest page of activity; null when it didn't load. */
	activity: Activity[] | null;
	/** Today's meetings; null when they didn't load. */
	today: Today | null;
	/** What came in from the person's apps; null when it didn't load. */
	homeInbox: HomeInbox | null;
	/** The visit before this one, for "While you were away"; null on a first. */
	since: string | null;
	/** The sidebar's picked main agent. */
	picked: string;
	now: Date;
};

const focusRing =
	"outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-0";
// the board's quiet link: "Manage", "Skip for now"
const quietLink = `inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-label text-ui text-muted-foreground no-underline transition-[color] duration-140 ease-finish hover:text-foreground ${focusRing}`;
const hairline = "shadow-[inset_0_0_0_0.5px_var(--hair)]";
const rowRule = "shadow-[0_-0.5px_0_var(--hair)] first:shadow-none";

// Tailwind's `sm`: below it the ask box's placeholder drops the "@ a teammate" hint to fit
const smQuery = "(min-width: 40rem)";
const useSm = () =>
	useSyncExternalStore(
		(change) => {
			const q = window.matchMedia(smQuery);
			q.addEventListener("change", change);
			return () => q.removeEventListener("change", change);
		},
		() => window.matchMedia(smQuery).matches,
		() => true,
	);

/**
 * Home, the personal dashboard (the "Home: personal dashboard" board): the day's line, your agents,
 * a box to ask one, what needs you, and what happened while you were away.
 */
export function Dashboard(data: DashboardData) {
	const viewer = data.me.person.id;
	const agents = homeAgents(data.agents, viewer, data.picked);
	const [target, setTarget] = useState<string | null>(null);
	const to = agents.find((a) => a.id === target) ?? agents[0] ?? null;
	// the right pane's Needs you is open beside the board: one list of what waits is enough
	const side = useSearch({ strict: false, select: (s) => s.side });
	const summary = summaryLine(
		handledForMe(data.activity, viewer, data.now),
		data.needsCount,
	);
	return (
		<div className="flex flex-1 justify-center px-4 pt-8 pb-14 sm:px-10 sm:pt-[60px] sm:pb-[72px] lg:px-16">
			<div className="flex w-full min-w-0 max-w-[860px] flex-col gap-11">
				<header>
					<p className="m-0 font-label text-muted-foreground text-ui">
						{dateLine(data.now)}
					</p>
					<h1 className="m-0 mt-2.5 text-balance font-medium text-[34px] text-foreground leading-[1.04] tracking-[-0.045em] sm:text-[46px]">
						{greeting(data.me.person.name, data.now)}
					</h1>
					{summary ? (
						<p className="m-0 mt-3.5 text-muted-foreground text-read">
							{summary}
						</p>
					) : null}
					<TodayStrip today={data.today} now={data.now} />
				</header>
				<YourAgents
					agents={yourAgents(agents, viewer)}
					data={data}
					target={to?.id ?? null}
				/>
				{to ? (
					<AskBar agents={agents} to={to} viewer={viewer} onPick={setTarget} />
				) : null}
				{side === "needs" ? null : <NeedsYou data={data} />}
				<Feed data={data} />
			</div>
		</div>
	);
}

function SectionHead({
	title,
	count,
	children,
	className,
}: {
	title: string;
	count?: string;
	children?: React.ReactNode;
	className?: string;
}) {
	return (
		<div className="mb-[18px] flex items-center gap-2.5">
			<h2
				className={cn(
					"m-0 font-medium text-[14px] text-foreground tracking-[-0.01em]",
					className,
				)}
			>
				{title}
			</h2>
			{count ? (
				<span className="text-muted-foreground text-ui tabular-nums">
					{count}
				</span>
			) : null}
			<span className="flex-1" />
			{children}
		</div>
	);
}

/**
 * The viewer's agents as large characters; one opens its chat.
 * ponytail: no task line, progress bar or "New agent" tile: the core reports no task or progress
 * and can't create a personal agent.
 */
function YourAgents({
	agents,
	data,
	target,
}: {
	agents: Agent[];
	data: DashboardData;
	target: string | null;
}) {
	const standing = agents.map((a) => ({
		agent: a,
		...agentStanding(a, {
			viewer: data.me.person.id,
			pending: data.pending,
			chats: data.chats,
		}),
	}));
	return (
		<section aria-label="Your agents">
			<SectionHead title="Your agents">
				<Link to="/" search={{ settings: "agent" }} className={quietLink}>
					Manage
					<Icon name="chevron-right" size={14} />
				</Link>
			</SectionHead>
			{agents.length ? (
				<ul className="-mx-1.5 my-0 grid list-none grid-cols-[repeat(auto-fill,minmax(128px,1fr))] gap-1.5 p-0">
					{standing.map(({ agent, state, label }) => (
						<li key={agent.id} className="min-w-0">
							<Link
								{...agentChat(agent, data.chats)}
								aria-label={`Chat with ${agent.name}, ${label}`}
								data-on={agent.id === target ? "" : undefined}
								className={`group relative flex min-w-0 flex-col items-center gap-0.5 rounded-[22px] px-2 pt-2 pb-3.5 text-center no-underline transition-[background-color] duration-140 ease-finish g2 hover:bg-state-hover ${focusRing}`}
							>
								{/* the ground the character stands on, brighter under the ask box's pick */}
								<span
									aria-hidden="true"
									className="absolute top-[84px] left-1/2 h-5 w-24 -translate-x-1/2 rounded-[50%] bg-[radial-gradient(closest-side,var(--hair),transparent)] group-data-on:bg-[radial-gradient(closest-side,var(--hair-strong),transparent)]"
								/>
								<AgentAvatar
									character={avatarFor(agent)}
									state={state}
									size={88}
									className="mb-3.5 drop-shadow-[0_10px_16px_var(--character-shade)]"
								/>
								<b className="max-w-full truncate font-label text-body text-dim-foreground transition-[color] duration-140 ease-finish group-hover:text-foreground group-data-on:text-foreground">
									{agent.name}
								</b>
								{/* two lines, always, so a long status never shifts the row */}
								<small className="line-clamp-2 min-h-8 max-w-full text-balance text-meta text-muted-foreground">
									{label}
								</small>
							</Link>
						</li>
					))}
				</ul>
			) : (
				<p className="m-0 text-[13.5px] text-muted-foreground">
					Your agents didn't load.{" "}
					<Link to="/agent" className="text-foreground">
						Open your agent
					</Link>
				</p>
			)}
		</section>
	);
}

/**
 * The board's ask box: write to the picked agent, or @ a teammate or a team bot.
 * The board's attach button is left out: chats take no attachments yet.
 */
function AskBar({
	agents,
	to,
	viewer,
	onPick,
}: {
	agents: Agent[];
	to: Agent;
	viewer: string;
	onPick: (agent: string) => void;
}) {
	const start = useStartConversation();
	const wide = useSm();
	const inputRef = useRef<HTMLInputElement>(null);
	const [value, setValue] = useState("");
	const [picks, setPicks] = useState<Pick[]>([]);
	const [sending, setSending] = useState(false);
	const mention = useMentionPicker({
		id: useId(),
		inputRef,
		value,
		onChange: setValue,
		onPick: (p) => setPicks((ps) => [...ps, p]),
		picked: picks.map((p) => p.name),
	});
	const out = outgoing(value, picks);
	const send = async (e: FormEvent) => {
		e.preventDefault();
		if (!out || sending) return;
		setSending(true);
		// a picked person is asked by your own agent; otherwise the pill's agent, unless it's yours
		const agent =
			out.agent ?? (out.own || isOwn(to, viewer) ? undefined : to.id);
		// it opens the chat; on failure the words stay in the box
		if (await start(out.message, agent)) {
			setValue("");
			setPicks([]);
		}
		setSending(false);
	};
	return (
		<form onSubmit={send} className="relative -mt-2">
			<div className="glass flex h-[62px] items-center gap-1.5 rounded-[22px] px-2.5 g2 focus-within:shadow-composer-focus">
				<input
					ref={inputRef}
					{...mention.inputProps}
					aria-label={`Ask ${to.name}`}
					placeholder={
						wide ? `Ask ${to.name}, or @ a teammate` : `Ask ${to.name}`
					}
					value={value}
					onChange={(e) => setValue(e.target.value)}
					onKeyDown={(e) => {
						if (mention.onKeyDown(e)) return;
						if (e.key === "Escape") e.currentTarget.blur();
					}}
					className="min-w-0 flex-1 border-0 bg-transparent pl-2.5 text-foreground text-read outline-none placeholder:text-muted-foreground max-md:text-[16px]"
				/>
				{agents.length > 1 ? (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={
								<button
									type="button"
									aria-label={`Asking ${to.name}. Switch agent`}
									className={`flex h-[34px] flex-none cursor-pointer items-center gap-[7px] rounded-xl border-0 bg-transparent pr-2.5 pl-1.5 font-label text-muted-foreground text-ui transition-[background-color,color] duration-140 ease-finish g2 hover:bg-state-hover hover:text-foreground aria-expanded:bg-state-hover aria-expanded:text-foreground ${focusRing}`}
								/>
							}
						>
							<AgentAvatar character={avatarFor(to)} size={22} />
							<span className="max-w-[120px] truncate">{to.name}</span>
							<Icon name="chevron-down" size={14} />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-auto min-w-48">
							<DropdownMenuRadioGroup
								value={to.id}
								onValueChange={(id) => onPick(String(id))}
							>
								{agents.map((a) => (
									<DropdownMenuRadioItem key={a.id} value={a.id} closeOnClick>
										<AgentAvatar character={avatarFor(a)} size={18} />
										<span className="min-w-0 truncate">{a.name}</span>
									</DropdownMenuRadioItem>
								))}
							</DropdownMenuRadioGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
				<Button
					type="submit"
					size="icon-lg"
					variant={out ? "default" : "ghost"}
					aria-label="Send"
					disabled={!out || sending}
					className={cn(
						"flex-none rounded-[13px]",
						!out && "bg-glass-on text-faint-foreground disabled:opacity-100",
					)}
				>
					<Icon name="arrow-up" size={17} strokeWidth={2.2} />
				</Button>
			</div>
			{mention.list}
		</form>
	);
}

/** An item's face: its agent's character, or a teammate's initial. */
function Face({ card, size }: { card: NeedCard; size: number }) {
	if ("person" in card.face)
		return (
			<span
				aria-hidden="true"
				style={{ width: size, height: size, fontSize: Math.round(size * 0.36) }}
				className={`grid flex-none place-items-center rounded-full bg-glass-on font-semibold text-foreground ${hairline}`}
			>
				{card.face.person[0]?.toUpperCase() ?? "?"}
			</span>
		);
	return (
		<AgentAvatar
			character={avatarFor(card.face.agent)}
			state="working"
			size={size}
			className="drop-shadow-character"
		/>
	);
}

// the board's big buttons, over the reply component's own
const bigPrimary =
	"h-10! rounded-xl! g2 px-[18px]! text-[14px]! bg-primary text-primary-foreground font-semibold hover:bg-primary/88";
const bigSecondary = `h-10! rounded-xl! g2 px-[18px]! text-[14px]! bg-transparent text-foreground shadow-[inset_0_0_0_0.5px_var(--hair-strong)] hover:bg-state-hover`;
// the queue shows this many beside the card, so each title has room; Needs you has the rest
const QUEUE = 2;

/** What needs the viewer: the current item large, the others queued under it. */
function NeedsYou({ data }: { data: DashboardData }) {
	const [picked, setPicked] = useState<string | null>(null);
	const titleRef = useRef<HTMLHeadingElement>(null);
	// the card is redrawn for the new item: focus follows to its title, not to the page's top
	const pick = (id: string) => {
		setPicked(id);
		requestAnimationFrame(() => titleRef.current?.focus());
	};
	const cards = data.needs.map((item) =>
		needCard(item, {
			approvals: data.pending,
			requests: data.asking,
			agents: data.agents,
		}),
	);
	const cur = currentItem(data.needs, picked);
	const card = cards.find((c) => c.item.id === cur?.id) ?? null;
	const queue = cards.filter((c) => c !== card);
	const later = cur
		? laterItem(
				data.needs.map((i) => i.id),
				cur.id,
			)
		: null;
	// nothing waiting: the header's line says so, and the section isn't there
	if (!card) return null;
	return (
		<section aria-label="Needs you">
			<SectionHead title="Needs you" className="text-gold-text" />
			<div
				key={card.item.id}
				data-item={card.item.id}
				className="flex animate-in flex-col gap-4 rounded-[28px] px-5 py-6 g2 shadow-[inset_0_0_0_0.5px_var(--gold-hair)] duration-160 ease-finish fade-in-0 sm:flex-row sm:gap-6 sm:px-[30px] sm:pt-7 sm:pb-[26px]"
			>
				<div className="flex w-[72px] flex-none justify-center">
					<Face card={card} size={"person" in card.face ? 60 : 72} />
				</div>
				<div className="min-w-0 flex-1">
					<span className="flex items-center gap-1.5 font-medium text-[12.5px] text-gold-text">
						<StatusMark mark="needs-you" size={12} />
						{card.eyebrow}
					</span>
					<h3
						ref={titleRef}
						tabIndex={-1}
						className="m-0 mt-1.5 text-pretty break-words font-medium text-[22px] text-foreground leading-[1.25] tracking-[-0.025em] outline-none"
					>
						{card.title}
					</h3>
					{card.sub ? (
						<p className="m-0 mt-[7px] text-body text-muted-foreground">
							{card.sub}
						</p>
					) : null}
					<div className="mt-6 flex flex-wrap items-center gap-2">
						{card.request ? (
							<div className="min-w-0 flex-1">
								<ChatAskReply
									key={card.request.id}
									request={card.request}
									primary={bigPrimary}
									secondary={bigSecondary}
								/>
							</div>
						) : (
							<>
								<Link
									{...card.open}
									className={buttonVariants({
										className: "h-10 px-[18px] font-semibold text-[14px]",
									})}
								>
									Open
								</Link>
								<span className="flex-1" />
							</>
						)}
						{later ? (
							<button
								type="button"
								onClick={() => pick(later)}
								className={`${quietLink} self-start pt-2.5`}
							>
								Skip for now
								<Icon name="chevron-right" size={14} />
							</button>
						) : null}
					</div>
				</div>
			</div>
			{queue.length ? (
				<ul className="m-0 mt-2.5 flex list-none flex-col gap-2 p-0 sm:flex-row">
					{queue.slice(0, QUEUE).map((c) => (
						<li key={c.item.id} className="min-w-0 sm:flex-1">
							<button
								type="button"
								onClick={() => pick(c.item.id)}
								title={c.title}
								className={`flex h-[50px] w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-2xl border-0 bg-transparent pr-3.5 pl-2.5 text-left transition-[background-color] duration-140 ease-finish g2 hover:bg-state-hover ${hairline} ${focusRing}`}
							>
								<Face card={c} size={26} />
								<span className="min-w-0 flex-1 truncate text-soft-foreground text-ui">
									{c.title}
								</span>
							</button>
						</li>
					))}
					{queue.length > QUEUE ? (
						<li className="flex flex-none items-center justify-center px-2">
							<Link to="/" search={{ side: "needs" }} className={quietLink}>
								{queue.length - QUEUE} more
								<Icon name="chevron-right" size={14} />
							</Link>
						</li>
					) : null}
				</ul>
			) : null}
		</section>
	);
}

type Tab = "inbox" | "away" | "chats";

/** What came in from your apps, what happened while you were away, and your recent chats. */
function Feed({ data }: { data: DashboardData }) {
	const [picked, setTab] = useState<Tab | null>(null);
	const inbox = useHomeInbox(data.homeInbox);
	const timeFormat = usePref(clock);
	const away = data.activity
		? awayRows(data.activity, {
				since: data.since,
				me: data.me.person.id,
				now: data.now,
				clock: timeFormat,
			})
		: null;
	const chats = recentChats(data.chats);
	const tags = titleTags(chats, (iso) => formatTime(iso, timeFormat));
	// a tab with nothing in it (or that didn't load) isn't there, nor the feed with neither
	const tabs: { id: Tab; label: string }[] = [
		// shown when it failed too, for its Try again; it stays once its last item is settled
		...(!data.homeInbox || data.homeInbox.items.length
			? [{ id: "inbox" as const, label: "Inbox" }]
			: []),
		...(away?.length
			? [{ id: "away" as const, label: "While you were away" }]
			: []),
		...(chats.length ? [{ id: "chats" as const, label: "Chats" }] : []),
	];
	const panelId = useId();
	const tab = tabs.some((t) => t.id === picked) ? picked : tabs[0]?.id;
	if (!tab) return null;
	// one tab is no choice: its name heads the section instead
	const single = tabs.length === 1 ? tabs[0].label : null;
	return (
		<section aria-label={single ?? "Feed"}>
			{single ? (
				<SectionHead title={single} />
			) : (
				<div role="tablist" className="mb-[18px] flex items-center">
					{tabs.map((t) => (
						<button
							key={t.id}
							type="button"
							role="tab"
							id={`${panelId}-${t.id}`}
							aria-selected={tab === t.id}
							aria-controls={panelId}
							onClick={() => setTab(t.id)}
							className={cn(
								"mr-[22px] flex h-[30px] cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-label text-body transition-[color] duration-140 ease-finish",
								tab === t.id
									? "text-foreground shadow-[inset_0_-1.5px_0_var(--text)]"
									: "text-muted-foreground hover:text-soft-foreground",
								focusRing,
							)}
						>
							{t.label}
						</button>
					))}
				</div>
			)}
			<div
				id={panelId}
				// a tab's panel only while there are tabs
				{...(single
					? {}
					: { role: "tabpanel", "aria-labelledby": `${panelId}-${tab}` })}
				className={`rounded-[24px] px-4 py-1 g2 sm:px-6 ${hairline}`}
			>
				{tab === "inbox" ? (
					<InboxPanel inbox={inbox} now={data.now} />
				) : tab === "away" && away ? (
					<>
						<ul className="m-0 list-none p-0">
							{awayShown(away).map((w) => (
								<li
									key={w.id}
									className={`flex min-h-14 items-center gap-3 ${rowRule}`}
								>
									<AgentAvatar character={avatarFor(w.agent)} size={28} />
									<p className="m-0 min-w-0 flex-1 truncate text-muted-foreground text-ui">
										{w.who ? (
											<>
												<b className="font-medium text-foreground">
													{w.who}
												</b>{" "}
											</>
										) : null}
										{w.what}
									</p>
									{w.app ? (
										<span className="hidden flex-none text-meta text-muted-foreground sm:inline">
											{w.app}
										</span>
									) : null}
									<Time>{w.when}</Time>
								</li>
							))}
						</ul>
						{away.length > awayShown(away).length ? (
							<div className={`flex justify-center py-3 ${rowRule}`}>
								<Link
									to="/"
									search={{ side: "activity" }}
									className={quietLink}
								>
									See all in Activity
									<Icon name="chevron-right" size={14} />
								</Link>
							</div>
						) : null}
					</>
				) : (
					<ul className="m-0 list-none py-1.5">
						{chats.map((c) => {
							const agent =
								data.agents.find((a) => a.id === c.agent?.id) ??
								(c.agent ? { id: c.agent.id } : { id: c.id });
							const line = chatLine(c);
							const when = formatWhen(c.updated_at, timeFormat, data.now);
							// a shared title's tag, unless the agent or time on the row already tells them apart
							const tag = tags.get(c.id);
							const extra =
								tag !== c.agent?.name && tag !== when ? tag : undefined;
							return (
								<li key={c.id}>
									<Link
										to="/agent/$conversationId"
										params={{ conversationId: c.id }}
										className={`-mx-3 flex w-[calc(100%+24px)] items-center gap-3 rounded-[14px] p-3 text-inherit no-underline transition-[background-color] duration-140 ease-finish g2 hover:bg-state-hover ${focusRing}`}
									>
										<AgentAvatar character={avatarFor(agent)} size={30} />
										<span className="min-w-0 flex-1">
											<b className="flex min-w-0 items-baseline gap-2 font-medium text-[14px] text-foreground">
												<span className="truncate">{c.title}</span>
												{extra ? (
													<span className="flex-none font-normal text-meta text-muted-foreground tabular-nums">
														{extra}
													</span>
												) : null}
											</b>
											{line ? (
												<small className="block text-meta text-muted-foreground">
													{line}
												</small>
											) : null}
										</span>
										<Time>{when}</Time>
									</Link>
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</section>
	);
}

function Time({ children }: { children: string }) {
	return (
		<span className="min-w-[38px] flex-none text-right text-meta text-muted-foreground tabular-nums">
			{children}
		</span>
	);
}
