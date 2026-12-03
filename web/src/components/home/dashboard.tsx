import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type FormEvent, useId, useRef, useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { useStartConversation } from "#/components/agent/use-start-conversation.ts";
import { ChatAskReply } from "#/components/app/request-reply.tsx";
import { agentChat } from "#/components/app/sidebar/model.ts";
import { useMentionPicker } from "#/components/home/mention-picker.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import { isOwn } from "#/lib/agent-profile.ts";
import type {
	Activity,
	Agent,
	Approval,
	Conversation,
	InboxItem,
	Me,
	MemberRequest,
} from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
import { outgoing, type Pick } from "#/lib/mention.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";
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
	/** The visit before this one, for "While you were away"; null on a first. */
	since: string | null;
	/** The sidebar's picked main agent. */
	picked: string;
	now: Date;
};

const focusRing =
	"outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-0";
// the board's quiet link: "Manage", "Ask me later"
const quietLink = `inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-medium text-[13px] text-faint-foreground no-underline transition-colors duration-140 hover:text-foreground dark:text-[#6e6e74] dark:hover:text-white ${focusRing}`;
const hairline = "shadow-[inset_0_0_0_0.5px_var(--hair)]";
const rowRule = "shadow-[0_-0.5px_0_var(--hair)] first:shadow-none";

/**
 * Home, the personal dashboard (the "Home: personal dashboard" board): the day's line, your agents,
 * a box to ask one, what needs you, and what happened while you were away.
 */
export function Dashboard(data: DashboardData) {
	const viewer = data.me.person.id;
	const agents = homeAgents(data.agents, viewer, data.picked);
	const [target, setTarget] = useState(0);
	const to = agents.length ? agents[target % agents.length] : null;
	const summary = summaryLine(
		handledForMe(data.activity, viewer, data.now),
		data.needsCount,
	);
	return (
		<div className="flex flex-1 justify-center px-4 pt-8 pb-14 sm:px-10 sm:pt-[60px] sm:pb-[72px] lg:px-16">
			<div className="flex w-full min-w-0 max-w-[860px] flex-col gap-11">
				<header>
					<p className="m-0 font-medium text-[13px] text-faint-foreground dark:text-[#6e6e74]">
						{dateLine(data.now)}
					</p>
					<h1 className="m-0 mt-2.5 text-balance font-medium text-[34px] text-foreground leading-[1.04] tracking-[-0.045em] sm:text-[46px] dark:text-white">
						{greeting(data.me.person.name, data.now)}
					</h1>
					{summary ? (
						<p className="m-0 mt-3.5 text-[15px] text-muted-foreground dark:text-[#8a8a90]">
							{summary}
						</p>
					) : null}
				</header>
				<YourAgents agents={agents} data={data} target={to?.id ?? null} />
				{to ? (
					<AskBar
						agents={agents}
						to={to}
						viewer={viewer}
						onCycle={() => setTarget((n) => (n + 1) % agents.length)}
					/>
				) : null}
				<NeedsYou data={data} />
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
				<span className="text-[13px] text-faint-foreground dark:text-[#5c5c61]">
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
	const working = standing.filter((s) => s.state === "working").length;
	return (
		<section aria-label="Your agents">
			<SectionHead
				title="Your agents"
				count={
					agents.length
						? `${agents.length}${working ? ` · ${working} working` : ""}`
						: undefined
				}
			>
				<Link to="/" search={{ settings: "agent" }} className={quietLink}>
					Manage
					<Icon name="chevron-right" size={14} />
				</Link>
			</SectionHead>
			{agents.length ? (
				<ul className="-mx-1.5 my-0 grid list-none grid-cols-3 gap-1.5 p-0 sm:grid-cols-6">
					{standing.map(({ agent, state, label }) => (
						<li key={agent.id} className="min-w-0">
							<Link
								{...agentChat(agent, data.chats)}
								aria-label={`Chat with ${agent.name}, ${label}`}
								data-on={agent.id === target ? "" : undefined}
								className={`group relative flex min-w-0 flex-col items-center gap-0.5 rounded-[22px] px-2 pt-2 pb-3.5 text-center no-underline transition-[background-color] duration-200 g2 hover:bg-state-hover dark:hover:bg-[#ffffff05] ${focusRing}`}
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
									className="mb-3.5 drop-shadow-character dark:drop-shadow-[0_10px_16px_#000000d9]"
								/>
								<b className="max-w-full truncate font-medium text-[14.5px] text-dim-foreground tracking-[-0.01em] transition-colors duration-200 group-hover:text-foreground group-data-on:text-foreground dark:text-[#a1a1a6] dark:group-data-on:text-white dark:group-hover:text-white">
									{agent.name}
								</b>
								<small
									className={cn(
										"max-w-full truncate text-[12px]",
										state === "working"
											? "text-muted-foreground dark:text-[#7c7c82]"
											: "text-faint-foreground dark:text-[#4e4e53]",
									)}
								>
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
	onCycle,
}: {
	agents: Agent[];
	to: Agent;
	viewer: string;
	onCycle: () => void;
}) {
	const start = useStartConversation();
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
			<div className="glass flex h-[62px] items-center gap-1.5 rounded-[22px] px-2.5 g2 focus-within:shadow-[inset_0_0_0_0.5px_var(--hair-strong),0_0_0_4px_var(--state-hover),0_8px_24px_-12px_var(--glass-shade)]">
				<input
					ref={inputRef}
					{...mention.inputProps}
					aria-label={`Ask ${to.name}`}
					placeholder={`Ask ${to.name}, or @ another agent`}
					value={value}
					onChange={(e) => setValue(e.target.value)}
					onKeyDown={(e) => {
						if (mention.onKeyDown(e)) return;
						if (e.key === "Escape") e.currentTarget.blur();
					}}
					className="min-w-0 flex-1 border-0 bg-transparent pl-2.5 text-[15px] text-foreground outline-none placeholder:text-faint-foreground dark:placeholder:text-[#5c5c61]"
				/>
				{agents.length > 1 ? (
					<button
						type="button"
						onClick={onCycle}
						aria-label={`Asking ${to.name}. Switch agent`}
						className={`flex h-[34px] flex-none cursor-pointer items-center gap-[7px] rounded-xl border-0 bg-transparent pr-2.5 pl-1.5 font-medium text-[13px] text-muted-foreground transition-colors duration-140 g2 hover:bg-state-hover hover:text-foreground dark:text-[#8a8a90] dark:hover:bg-[#ffffff0a] dark:hover:text-white ${focusRing}`}
					>
						<AgentAvatar character={avatarFor(to)} size={22} />
						<span className="max-w-[120px] truncate">{to.name}</span>
						<Icon name="chevron-down" size={13} />
					</button>
				) : null}
				<Button
					type="submit"
					size="icon-lg"
					variant={out ? "default" : "ghost"}
					aria-label="Send"
					disabled={!out || sending}
					className={cn(
						"flex-none rounded-[13px]",
						!out &&
							"bg-glass-on text-faint-foreground disabled:opacity-100 dark:bg-[#ffffff10] dark:text-[#5c5c61]",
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
// the queue shows this many beside the card; Needs you has the rest
const QUEUE = 3;

/** What needs the viewer: the current item large, the others queued under it. */
function NeedsYou({ data }: { data: DashboardData }) {
	const [picked, setPicked] = useState<string | null>(null);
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
	const count = data.needsCount ?? data.needs.length;
	return (
		<section aria-label="Needs you">
			<SectionHead
				title="Needs you"
				count={count ? String(count) : undefined}
				className="text-gold-text"
			/>
			{card ? (
				<div
					data-item={card.item.id}
					className="flex flex-col gap-4 rounded-[28px] px-5 py-6 g2 shadow-[inset_0_0_0_0.5px_var(--gold-hair)] sm:flex-row sm:gap-6 sm:px-[30px] sm:pt-7 sm:pb-[26px]"
				>
					<div className="flex w-[72px] flex-none justify-center">
						<Face card={card} size={"person" in card.face ? 60 : 72} />
					</div>
					<div className="min-w-0 flex-1">
						<span className="flex items-center gap-1.5 font-medium text-[12.5px] text-gold-text">
							<StatusMark mark="needs-you" size={12} />
							{card.eyebrow}
						</span>
						<h3 className="m-0 mt-1.5 text-pretty break-words font-medium text-[22px] text-foreground leading-[1.25] tracking-[-0.025em] dark:text-white">
							{card.title}
						</h3>
						{card.sub ? (
							<p className="m-0 mt-[7px] text-[14px] text-muted-foreground dark:text-[#7c7c82]">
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
									onClick={() => setPicked(later)}
									className={`${quietLink} self-start pt-2.5`}
								>
									Ask me later
									<Icon name="chevron-right" size={14} />
								</button>
							) : null}
						</div>
					</div>
				</div>
			) : (
				<div
					className={`flex items-center gap-4 rounded-[28px] px-7 py-6 g2 ${hairline}`}
				>
					<span className="grid size-[38px] flex-none place-items-center rounded-full bg-foreground text-background">
						<Icon name="check" size={13} strokeWidth={2.4} />
					</span>
					<div>
						<h3 className="m-0 font-medium text-[17px] text-foreground tracking-[-0.025em] dark:text-white">
							You're all caught up
						</h3>
						<p className="m-0 mt-[3px] text-[14px] text-muted-foreground dark:text-[#7c7c82]">
							Your agents will ask here when they need you.
						</p>
					</div>
				</div>
			)}
			{queue.length ? (
				<ul className="m-0 mt-2.5 flex list-none flex-col gap-2 p-0 sm:flex-row">
					{queue.slice(0, QUEUE).map((c) => (
						<li key={c.item.id} className="min-w-0 sm:flex-1">
							<button
								type="button"
								onClick={() => setPicked(c.item.id)}
								className={`flex h-[50px] w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-2xl border-0 bg-transparent pr-3.5 pl-2.5 text-left transition-[background-color] duration-150 g2 hover:bg-state-hover ${hairline} ${focusRing}`}
							>
								<Face card={c} size={26} />
								<span className="min-w-0 flex-1 truncate text-[13px] text-soft-foreground">
									{c.title}
								</span>
								<span className="flex-none text-[12px] text-gold-text">
									Waiting
								</span>
							</button>
						</li>
					))}
					{queue.length > QUEUE ? (
						<li className="flex flex-none items-center justify-center px-2">
							<Link to="/needs-you" className={quietLink}>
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

type Tab = "away" | "chats";

/**
 * What happened while you were away, and your recent chats.
 * ponytail: no cross-app Inbox tab or Slack/Gmail/Linear/GitHub filters: no API reads those inboxes.
 */
function Feed({ data }: { data: DashboardData }) {
	const [tab, setTab] = useState<Tab>("away");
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
	const tabs: { id: Tab; label: string; n: number }[] = [
		{ id: "away", label: "While you were away", n: away?.length ?? 0 },
		{ id: "chats", label: "Chats", n: 0 },
	];
	const panelId = useId();
	return (
		<section aria-label="Feed">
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
							"mr-[22px] flex h-[30px] cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-medium text-[14px] transition-colors duration-150",
							tab === t.id
								? "text-foreground shadow-[inset_0_-1.5px_0_var(--text)] dark:text-white"
								: "text-faint-foreground hover:text-soft-foreground dark:text-[#5c5c61] dark:hover:text-[#c7c7cc]",
							focusRing,
						)}
					>
						{t.label}
						{t.n ? (
							<span className="text-[12px] text-faint-foreground dark:text-[#4e4e53]">
								{t.n}
							</span>
						) : null}
					</button>
				))}
			</div>
			<div
				id={panelId}
				role="tabpanel"
				aria-labelledby={`${panelId}-${tab}`}
				className={`rounded-[24px] px-4 py-1 g2 sm:px-6 ${hairline}`}
			>
				{tab === "away" ? (
					away === null ? (
						<Empty>Activity couldn't load.</Empty>
					) : away.length ? (
						<>
							<ul className="m-0 list-none p-0">
								{awayShown(away).map((w) => (
									<li
										key={w.id}
										className={`flex min-h-14 items-center gap-3 ${rowRule}`}
									>
										<AgentAvatar character={avatarFor(w.agent)} size={28} />
										<p className="m-0 min-w-0 flex-1 truncate text-[13.5px] text-muted-foreground dark:text-[#8a8a90]">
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
											<span className="hidden flex-none text-[12px] text-faint-foreground sm:inline dark:text-[#5c5c61]">
												{w.app}
											</span>
										) : null}
										<Time>{w.when}</Time>
									</li>
								))}
							</ul>
							{away.length > awayShown(away).length ? (
								<div className={`flex justify-center py-3 ${rowRule}`}>
									<Link to="/activity" className={quietLink}>
										See all in Activity
										<Icon name="chevron-right" size={14} />
									</Link>
								</div>
							) : null}
						</>
					) : (
						<Empty>Nothing new since you were last here.</Empty>
					)
				) : chats.length ? (
					<ul className="m-0 list-none py-1.5">
						{chats.map((c) => {
							const agent =
								data.agents.find((a) => a.id === c.agent?.id) ??
								(c.agent ? { id: c.agent.id } : { id: c.id });
							const line = chatLine(c);
							return (
								<li key={c.id}>
									<Link
										to="/agent/$conversationId"
										params={{ conversationId: c.id }}
										className={`-mx-3 flex w-[calc(100%+24px)] items-center gap-3 rounded-[14px] p-3 text-inherit no-underline g2 hover:bg-state-hover dark:hover:bg-[#ffffff06] ${focusRing}`}
									>
										<AgentAvatar character={avatarFor(agent)} size={30} />
										<span className="min-w-0 flex-1">
											<b className="block truncate font-medium text-[14px] text-foreground">
												{c.title}
											</b>
											{line ? (
												<small className="block text-[12.5px] text-faint-foreground dark:text-[#5c5c61]">
													{line}
												</small>
											) : null}
										</span>
										<Time>
											{formatWhen(c.updated_at, timeFormat, data.now)}
										</Time>
									</Link>
								</li>
							);
						})}
					</ul>
				) : (
					<Empty>No chats yet. Ask an agent above to start one.</Empty>
				)}
			</div>
		</section>
	);
}

function Time({ children }: { children: string }) {
	return (
		<span className="min-w-[38px] flex-none text-right text-[12px] text-faint-foreground tabular-nums dark:text-[#4e4e53]">
			{children}
		</span>
	);
}

function Empty({ children }: { children: string }) {
	return (
		<p className="m-0 flex items-center justify-center gap-2.5 py-10 text-center text-faint-foreground text-ui dark:text-[#6e6e74]">
			{children}
		</p>
	);
}
