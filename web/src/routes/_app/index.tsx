import { createFileRoute, getRouteApi, Link } from "@tanstack/react-router";
import {
	type FormEvent,
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useId,
	useRef,
	useState,
} from "react";
import { starters } from "#/components/agent/starters.ts";
import { useStartConversation } from "#/components/agent/use-start-conversation.ts";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { type Row, RowItem } from "#/components/app/row-item.tsx";
import { AgentMark } from "#/components/icons/agent-mark.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "#/components/ui/input-group.tsx";
import { Kbd } from "#/components/ui/kbd.tsx";
import { activityRow, handledToday } from "#/lib/activity.ts";
import {
	type Activity,
	type Agent,
	api,
	type Conversation,
	type Grant,
} from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import {
	accessRows,
	agentGrants,
	type Directory,
	grantChoices,
	principalKey,
	toolTitle,
} from "#/lib/grants.ts";
import {
	clock,
	formatWhen,
	type HomeView,
	homeView,
	usePref,
	writePref,
} from "#/lib/preferences.ts";
import { shortcutLabel, useShortcut } from "#/lib/shortcuts.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/")({
	head: () => ({ meta: [{ title: `Home · ${brand.name}` }] }),
	staticData: { title: "Home" },
	ssr: false,
	loader: keepOnFailedRefresh(async () => {
		const [activity, conversations, agents, grants] = await Promise.all([
			api.activity(),
			api.conversations.list(),
			// only the Agents view needs them; the rest of Home shows without
			api.agents().catch(() => ({ items: [] as Agent[] })),
			// only admins may list grants; anyone else still sees their agents, without them
			api.grants.list().then(
				(g) => g.items,
				() => null,
			),
		]);
		// who each grant is for: only fetched when this person may see grants at all
		const [members, teams] =
			grants === null
				? [[], []]
				: await Promise.all([
						api.org.members().then(
							(m) => m.items,
							() => [],
						),
						api.org.teams().then(
							(t) => t.items,
							() => [],
						),
					]);
		const names: Directory = new Map(
			grantChoices(members, teams, agents.items).map((c) => [
				principalKey(c.principal),
				c.name,
			]),
		);
		return {
			activity: activity.items,
			conversations: conversations.items,
			agents: agents.items,
			grants,
			names,
		};
	}),
	component: Home,
});

function Home() {
	const { activity, conversations, agents, grants, names } =
		Route.useLoaderData();
	const { pending, me } = appRoute.useLoaderData();
	const timeFormat = usePref(clock);
	const [ask, setAsk] = useState("");
	const askInput = useRef<HTMLInputElement>(null);
	useShortcut("k", () => askInput.current?.focus());
	// The composer is the page, in its middle; what your agents are up to sits in cards at its foot.
	return (
		<div className="flex flex-1 flex-col items-center px-4 pt-6 sm:px-6">
			{/* no frame: the ask and its starters sit on the page, one width */}
			<section
				aria-labelledby="ask-h"
				className="my-auto flex w-full max-w-[720px] flex-col items-center gap-4 py-10"
			>
				<h2
					id="ask-h"
					className="m-0 mb-1 text-center font-semibold text-[26px] tracking-[-0.02em]"
				>
					What do you want to do?
				</h2>
				<AskBox value={ask} onChange={setAsk} inputRef={askInput} />
				<QuickActions
					onPick={(text) => {
						setAsk(text);
						askInput.current?.focus();
					}}
				/>
			</section>
			<div className="grid w-full max-w-[1040px] grid-cols-1 gap-4 md:grid-cols-3">
				<WorkingNow conversations={conversations} />
				<Recent
					rows={activity.slice(0, 3).map((a) => activityRow(a, timeFormat))}
				/>
				<Today
					handled={handledToday(activity)}
					waiting={pending.filter((a) => a.can_decide).length}
				/>
				<SpacePanel
					agents={agents}
					grants={grants}
					names={names}
					activity={activity}
					conversations={conversations}
					canManage={me.is_admin}
				/>
			</div>
		</div>
	);
}

function AskBox({
	value,
	onChange,
	inputRef,
}: {
	value: string;
	onChange: (value: string) => void;
	inputRef: RefObject<HTMLInputElement | null>;
}) {
	const start = useStartConversation();
	const [sending, setSending] = useState(false);
	const send = async (e: FormEvent) => {
		e.preventDefault();
		const words = value.trim();
		if (!words || sending) return;
		setSending(true);
		// Opens the conversation; on failure the words stay in the box.
		if (await start(words)) onChange("");
		setSending(false);
	};
	return (
		<form onSubmit={send} className="w-full">
			{/* a disabled Send (empty box) must not dim the whole box, as the input group would */}
			<InputGroup className="h-14 rounded-full bg-raised pr-1.5 pl-3.5 has-disabled:bg-raised has-disabled:opacity-100 shadow-[inset_0_0_0_1px_var(--field)] has-[[data-slot=input-group-control]:focus-visible]:shadow-[inset_0_0_0_1.5px_var(--text)]">
				<InputGroupAddon align="inline-start" className="pl-0">
					<AgentMark size={30} />
				</InputGroupAddon>
				<InputGroupInput
					ref={inputRef}
					aria-label="Ask your agent"
					placeholder="Ask your agent to read a page or fill in a form"
					value={value}
					onChange={(e) => onChange(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Escape") e.currentTarget.blur();
					}}
					className="text-[14px]"
				/>
				<InputGroupAddon align="inline-end" className="gap-2.5 pr-0">
					<Kbd className="max-sm:hidden">{shortcutLabel("k")}</Kbd>
					<InputGroupButton
						type="submit"
						variant="default"
						size="icon-sm"
						aria-label="Send"
						disabled={!value.trim() || sending}
						className="size-[42px] rounded-full"
					>
						<Icon name="send" size={17} />
					</InputGroupButton>
				</InputGroupAddon>
			</InputGroup>
		</form>
	);
}

function QuickActions({ onPick }: { onPick: (text: string) => void }) {
	return (
		<ul
			aria-label="Things your agent can do"
			// one row as wide as the ask box, each pill sized by its words; they wrap only on narrow screens
			className="m-0 flex w-full list-none flex-wrap gap-2 p-0 md:flex-nowrap"
		>
			{starters.map((action) => (
				<li key={action.title} className="flex-auto">
					<button
						type="button"
						title={action.meta}
						onClick={() => onPick(action.prompt)}
						className="tap-target relative inline-flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full border-0 bg-raised px-3 text-[12.5px] text-muted-foreground shadow-[inset_0_0_0_1px_var(--field)] transition-colors duration-150 hover:bg-hover hover:text-foreground"
					>
						<Icon name={action.icon} size={15} strokeWidth={1.8} />
						{action.title}
					</button>
				</li>
			))}
		</ul>
	);
}

/** A card under the composer, named by an eyebrow. */
function HomeCard({
	id,
	title,
	count,
	more,
	children,
}: {
	id: string;
	title: string;
	count?: number;
	more?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section
			aria-labelledby={id}
			className="rim flex flex-col gap-0.5 rounded-window bg-raised px-1.5 pt-2 pb-1.5"
		>
			<div className="flex h-9 items-center gap-2 px-2.5">
				<h2 id={id} className="eyebrow">
					{title}
				</h2>
				{count ? (
					<span className="font-semibold text-[12px] text-muted-foreground tabular-nums">
						{count}
					</span>
				) : null}
				<span className="ml-auto text-[12px] text-muted-foreground">
					{more}
				</span>
			</div>
			{children}
		</section>
	);
}

/** Rows, or a line saying there are none yet. */
function Rows({ rows, empty }: { rows: Row[]; empty: string }) {
	return rows.length === 0 ? (
		<p className="m-0 px-2.5 pt-1 pb-3 text-[12px] text-muted-foreground leading-normal">
			{empty}
		</p>
	) : (
		rows.map((row) => <RowItem key={row.id} row={row} />)
	);
}

/** Your conversations that are under way or waiting for you, newest first. */
function WorkingNow({ conversations }: { conversations: Conversation[] }) {
	const timeFormat = usePref(clock);
	const rows: Row[] = conversations
		.filter((c) => c.state === "working" || c.state === "waiting")
		.slice(0, 3)
		.map((c) => ({
			id: c.id,
			kind: c.state,
			title: c.title,
			detail: c.state === "waiting" ? "Waiting for you" : "Working",
			when: formatWhen(c.updated_at, timeFormat),
			conversationId: c.id,
		}));
	return (
		<HomeCard
			id="working-h"
			title="Working now"
			count={rows.length}
			more={
				<Link
					to="/agent"
					className="tap-target relative text-inherit no-underline hover:text-foreground"
				>
					Open
				</Link>
			}
		>
			<Rows
				rows={rows}
				empty="Nothing in progress. Ask your agent, and it shows up here."
			/>
		</HomeCard>
	);
}

function Recent({ rows }: { rows: Row[] }) {
	return (
		<HomeCard
			id="recent-h"
			title="Recent"
			more={
				<Link
					to="/activity"
					className="tap-target relative text-inherit no-underline hover:text-foreground"
				>
					All activity
				</Link>
			}
		>
			<Rows
				rows={rows}
				empty="Nothing yet. What your agents do shows up here."
			/>
		</HomeCard>
	);
}

/** The day so far: what agents handled, and what waits on you. */
function Today({ handled, waiting }: { handled: number; waiting: number }) {
	return (
		<HomeCard id="today-h" title="Today">
			<div className="flex flex-1 flex-col justify-between gap-4 px-2.5 pt-1 pb-2.5">
				<p className="m-0 flex items-baseline gap-2">
					<span className="font-semibold text-[30px] tabular-nums tracking-[-0.02em]">
						{handled}
					</span>
					<span className="text-[12.5px] text-muted-foreground">
						{handled === 1 ? "action" : "actions"} handled by agents
					</span>
				</p>
				{waiting > 0 ? (
					<Link
						to="/approvals"
						className="tap-target relative flex h-9 items-center gap-2 rounded-[10px] bg-hover px-3 text-[12.5px] text-foreground no-underline hover:bg-active"
					>
						<StatusMark mark="needs-you" size={14} />
						<span className="flex-1">
							{waiting} {waiting === 1 ? "needs" : "need"} your OK
						</span>
						<Icon
							name="chevron-right"
							size={14}
							className="text-muted-foreground"
						/>
					</Link>
				) : (
					<p className="m-0 text-[12px] text-muted-foreground">
						Nothing is waiting for your OK.
					</p>
				)}
			</div>
		</HomeCard>
	);
}

const day = (iso: string) =>
	new Date(iso).toLocaleDateString([], { day: "numeric", month: "short" });

/** The views the planet card's panel swaps between; Access only for those who may see grants. */
const viewLabels: Record<HomeView, string> = {
	agents: "Agents",
	feed: "Feed",
	conversations: "Conversations",
	access: "Access",
};

const linkClass =
	"tap-target relative ml-auto flex shrink-0 items-center gap-1 text-[12px] text-muted-foreground no-underline hover:text-foreground";

/**
 * The galaxy with a glass panel on it. Pill tabs at its top swap what the panel shows, and
 * the choice is kept on this device.
 */
function SpacePanel({
	agents,
	grants,
	names,
	activity,
	conversations,
	canManage,
}: {
	agents: Agent[];
	grants: Grant[] | null;
	names: Directory;
	activity: Activity[];
	conversations: Conversation[];
	canManage: boolean;
}) {
	const timeFormat = usePref(clock);
	const chosen = usePref(homeView);
	const views = (Object.keys(viewLabels) as HomeView[]).filter(
		(v) => v !== "access" || grants !== null,
	);
	const view = views.includes(chosen) ? chosen : "agents";
	const tabsId = useId();
	const tabs = useRef<HTMLDivElement>(null);
	// arrow keys move between tabs, as a tab list should
	const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
		const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
		if (!step) return;
		e.preventDefault();
		const next =
			views[(views.indexOf(view) + step + views.length) % views.length];
		writePref(homeView, next);
		tabs.current
			?.querySelector<HTMLButtonElement>(`[data-view="${next}"]`)
			?.focus();
	};
	const more =
		view === "feed" ? (
			<Link to="/activity" className={linkClass}>
				All activity
				<Icon name="chevron-right" size={13} />
			</Link>
		) : view === "conversations" ? (
			<Link to="/agent" className={linkClass}>
				Open
				<Icon name="chevron-right" size={13} />
			</Link>
		) : canManage ? (
			<Link
				to="."
				search={(prev) => ({ ...prev, settings: "tools" })}
				className={linkClass}
			>
				Manage access
				<Icon name="chevron-right" size={13} />
			</Link>
		) : null;
	return (
		<section
			aria-label="Your workspace"
			// stands on the app's bottom edge like the panel on it: open at the foot, rounded only on top
			className="rim-glass relative isolate overflow-hidden rounded-t-window rounded-b-none !border-b-0 md:col-span-3"
		>
			<div aria-hidden="true" className="galaxy-card absolute inset-0 -z-10" />
			<div className="px-3 pt-3 sm:px-4 sm:pt-4">
				{/* open at the foot: it stands on the card's bottom edge, the planet framing its other three
				    sides; in the page's own colours, dense enough that rows read over the bright planet */}
				<div className="flex h-[clamp(244px,30vh,304px)] w-full flex-col rounded-t-[18px] border-[var(--glass-ring)] border-x border-t border-solid bg-[color-mix(in_srgb,var(--canvas)_80%,transparent)] shadow-[inset_0_1px_0_var(--glass-top),0_-10px_30px_rgb(0_0_0/0.3)] backdrop-blur-[28px] backdrop-saturate-125">
					<div className="flex items-center gap-2 px-4 pt-4 pb-2.5">
						<div
							ref={tabs}
							role="tablist"
							aria-label="What this panel shows"
							onKeyDown={onKey}
							// one sunken track; the chosen view is a raised thumb inside it
							className="flex min-w-0 gap-0.5 overflow-x-auto rounded-full bg-[color-mix(in_srgb,var(--text)_6%,transparent)] p-[3px] shadow-[inset_0_0_0_1px_var(--glass-ring),inset_0_1px_2px_rgb(0_0_0/0.25)]"
						>
							{views.map((v) => (
								<button
									key={v}
									type="button"
									role="tab"
									data-view={v}
									id={`${tabsId}-${v}`}
									aria-selected={v === view}
									aria-controls={`${tabsId}-panel`}
									tabIndex={v === view ? 0 : -1}
									onClick={() => writePref(homeView, v)}
									className={`h-7 shrink-0 cursor-pointer rounded-full border-0 px-3.5 font-medium text-[12px] transition-[background-color,color,box-shadow] duration-200 ${v === view ? "bg-raised text-foreground shadow-[inset_0_1px_0_var(--glass-top),inset_0_0_0_1px_var(--glass-ring),0_2px_6px_rgb(0_0_0/0.3)]" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
								>
									{viewLabels[v]}
								</button>
							))}
						</div>
						{more}
					</div>
					<div
						role="tabpanel"
						id={`${tabsId}-panel`}
						aria-labelledby={`${tabsId}-${view}`}
						className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5"
					>
						{view === "agents" ? (
							<AgentList agents={agents} grants={grants} />
						) : view === "feed" ? (
							<Rows
								rows={activity.map((a) => activityRow(a, timeFormat))}
								empty="Nothing yet. What your agents do shows up here."
							/>
						) : view === "conversations" ? (
							<Rows
								rows={conversations.map((c) => ({
									id: c.id,
									kind: c.state === "expired" ? "done" : c.state,
									title: c.title,
									detail:
										c.state === "waiting"
											? "Waiting for you"
											: c.state === "working"
												? "Working"
												: "Ended",
									when: formatWhen(c.updated_at, timeFormat),
									conversationId: c.id,
								}))}
								empty="No conversations yet. Ask your agent above."
							/>
						) : (
							<Rows
								rows={accessRows(grants ?? [], names, day).map((r) => ({
									...r,
									when: "",
								}))}
								empty="No one has been allowed a tool yet."
							/>
						)}
					</div>
				</div>
			</div>
		</section>
	);
}

/** Each agent with its owner and the grants that name it; the core decides what it may do. */
function AgentList({
	agents,
	grants,
}: {
	agents: Agent[];
	grants: Grant[] | null;
}) {
	if (agents.length === 0)
		return (
			<p className="m-0 px-2.5 pt-1 text-[12px] text-muted-foreground">
				No agents yet. Your organization's admins add them.
			</p>
		);
	return (
		<ul className="m-0 flex list-none flex-col p-0">
			{agents.map((agent) => (
				<AgentLine
					key={agent.id}
					agent={agent}
					access={
						grants === null
							? null
							: // a Set, so "Use a browser"'s five grants read once
								[
									...new Set(
										agentGrants(agent.id, grants).map(
											(g) => `${toolTitle(g.tool)} until ${day(g.expires_at)}`,
										),
									),
								].join(" · ") || "No grants of its own"
					}
				/>
			))}
		</ul>
	);
}
function AgentLine({
	agent,
	access,
}: {
	agent: Agent;
	/** What was granted to it, or null when this person may not see grants. */
	access: string | null;
}) {
	const owner =
		agent.kind === "personal"
			? "Yours"
			: agent.owner
				? agent.owner.name
				: "Removed";
	return (
		<li className="flex items-center gap-3 px-2.5 py-2">
			<AgentMark size={28} />
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate font-semibold text-[13px]">
					{agent.name}
					<span className="ml-2 font-normal text-[11.5px] text-muted-foreground">
						{agent.enabled ? owner : `${owner} · Turned off`}
					</span>
				</span>
				{access === null ? null : (
					<span className="truncate text-[11.5px] text-muted-foreground">
						{access}
					</span>
				)}
			</span>
		</li>
	);
}
