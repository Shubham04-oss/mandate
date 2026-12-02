import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { type FormEvent, useId, useRef, useState } from "react";
import { BusyButton, FormField } from "#/components/app/form.tsx";
import { RowItem } from "#/components/app/row-item.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { type Mark, StatusMark } from "#/components/icons/status-mark.tsx";
import { SettingRow, SettingsCard } from "#/components/settings/parts.tsx";
import { MandateLines } from "#/components/team/mandate-lines.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { describeApproval, feedRow, groupByDay } from "#/lib/activity.ts";
import { MAX_AGENT_NAME, RENAME_RULE, renameError } from "#/lib/agent-name.ts";
import {
	type AgentStatus,
	agentFeed,
	agentStatus,
	asksBot,
	botMandates,
	botTeam,
	isOwn,
	lastActive,
	managesBot,
	offersRename,
	ownerLine,
	type ProfileTab,
	profileError,
	statusLabel,
	weekCounts,
} from "#/lib/agent-profile.ts";
import { lengthBucket, track } from "#/lib/analytics.ts";
import {
	type Activity,
	type Agent,
	ApiError,
	type Approval,
	api,
	type Conversation,
	type Grant,
	type Me,
	type Schedule,
	type Team,
} from "#/lib/api/index.ts";
import { arrowTab, outcome } from "#/lib/approvals.ts";
import { errorText } from "#/lib/errors.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";
import { runModeLabel, whenText } from "#/lib/schedules.ts";

/**
 * The agent pages (ORY-196, ORY-205): a profile for any agent, the viewer's own or a team bot, and
 * All agents. The core decides what each viewer sees and may change; these only show it.
 */

/** The activity back to a week ago; null when it didn't load. */
export type Week = { items: Activity[]; complete: boolean } | null;
/** The agent's schedules; "off" where the core has none set up, null when they didn't load. */
export type AgentSchedules = Schedule[] | "off" | null;
/** A bot's grants, or why they didn't load; null for any other agent. */
export type AgentGrants = { items: Grant[] } | { error: unknown } | null;

const page = "flex flex-1 flex-col items-center px-4 pt-8 pb-12";
const column = "flex w-full max-w-[640px] flex-col gap-6";
const card = "rim m-0 flex list-none flex-col rounded-window bg-raised p-0";
const empty =
	"rim m-0 rounded-window bg-raised px-4 py-3.5 text-muted-foreground text-ui";
const backLink =
	"tap-target -ml-1 flex items-center gap-1.5 self-start text-muted-foreground text-ui no-underline transition-[color] duration-120 ease-finish hover:text-foreground";
const textLink =
	"self-start text-soft-foreground text-ui underline underline-offset-3 hover:text-foreground";
/** Recent runs on the overview; the Runs tab lists the rest of the week. */
const RECENT = 5;

const marks: Record<AgentStatus, Mark> = {
	running: "working",
	waiting: "needs-you",
	idle: "idle",
	paused: "idle",
	disabled: "idle",
};

/** The agent's first letter on a round tile, as people's are on the team pages. */
function Initial({ name, size }: { name: string; size: "sm" | "lg" }) {
	return (
		<span
			aria-hidden="true"
			className={`grid flex-none place-items-center rounded-full bg-selected font-label text-foreground shadow-ring ${size === "lg" ? "size-12 text-title" : "size-8 text-meta"}`}
		>
			{name[0]?.toUpperCase()}
		</span>
	);
}

function Status({ status }: { status: AgentStatus }) {
	return (
		<span className="inline-flex items-center gap-1.5">
			<StatusMark mark={marks[status]} size={14} />
			{statusLabel[status]}
		</span>
	);
}

/** Their chats, when the agent is the viewer's own: web chats are always with your own agent. */
const chatsOf = (agent: Agent, viewer: string, chats: Conversation[]) =>
	isOwn(agent, viewer) ? chats : [];

/** Every agent the viewer may use: their own first, then the team bots by name. */
export function AgentsList({
	agents,
	week,
	pending,
	chats,
	me,
}: {
	agents: Agent[];
	week: Week;
	pending: Approval[];
	chats: Conversation[];
	me: Me;
}) {
	const timeFormat = usePref(clock);
	const viewer = me.person.id;
	const sorted = [...agents].sort(
		(a, b) =>
			Number(isOwn(b, viewer)) - Number(isOwn(a, viewer)) ||
			a.name.localeCompare(b.name),
	);
	const lastRun = (a: Agent) => {
		if (week === null) return null;
		const last = lastActive(week.items, a.id);
		return last
			? `Last run ${formatWhen(last.at, timeFormat)}`
			: week.complete
				? "No runs in the last 7 days"
				: null;
	};
	return (
		<div className={page}>
			<section aria-labelledby="agents-h" className={column}>
				<div className="flex flex-wrap items-center gap-2">
					<h2 id="agents-h" className="m-0 text-title">
						Agents
					</h2>
					<span className="text-meta text-muted-foreground tabular-nums">
						{agents.length || null}
					</span>
				</div>
				{sorted.length === 0 ? (
					<p className={empty}>
						No agents yet. Your own agent shows here once it's set up, and your
						teams' bots with it.
					</p>
				) : (
					<ul className={`${card} overflow-hidden`}>
						{sorted.map((a) => {
							const run = lastRun(a);
							return (
								<li
									key={a.id}
									className="border-border border-t first:border-t-0"
								>
									<Link
										to="/agents/$agentId"
										params={{ agentId: a.id }}
										className="flex items-center gap-3 px-4 py-3 text-left no-underline outline-none transition-[background-color] duration-140 ease-finish hover:bg-state-hover focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
									>
										<Initial name={a.name} size="sm" />
										<span className="flex min-w-0 flex-1 flex-col gap-0.5">
											<b className="font-label text-foreground text-ui [overflow-wrap:anywhere]">
												{a.name}
											</b>
											{/* the status mark keeps the parts apart, so a wrap leaves no stray dot */}
											<span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-meta text-muted-foreground tabular-nums">
												<span>
													{ownerLine(a, viewer)}
													{run ? ` · ${run}` : ""}
												</span>
												<Status
													status={agentStatus(
														a,
														pending,
														chatsOf(a, viewer, chats),
													)}
												/>
											</span>
										</span>
										<Icon
											name="chevron-right"
											size={14}
											className="flex-none text-muted-foreground"
										/>
									</Link>
								</li>
							);
						})}
					</ul>
				)}
				{week === null ? (
					<p role="alert" className="m-0 text-meta text-muted-foreground">
						Last runs couldn't be loaded. They show on the next refresh.
					</p>
				) : null}
			</section>
		</div>
	);
}

type TabId = ProfileTab | "overview";
const tabLabel: Record<TabId, string> = {
	overview: "Overview",
	runs: "Runs",
	schedules: "Schedules",
	mandates: "Mandates",
	approvals: "Approvals",
	settings: "Settings",
};
/** Mandates are a team bot's own grants; any other agent acts on its person's. */
const tabsOf = (agent: Agent): TabId[] =>
	botTeam(agent)
		? ["overview", "runs", "schedules", "mandates", "approvals", "settings"]
		: ["overview", "runs", "schedules", "approvals", "settings"];

/** One agent: who it is, what it did this week, its schedules, mandates, asks and settings. */
export function AgentProfile({
	agent,
	week,
	schedules,
	chats,
	teams = null,
	grants = null,
	approvals = [],
	pending,
	me,
	tab: asked = "overview",
	onTab,
}: {
	agent: Agent;
	week: Week;
	schedules: AgentSchedules;
	chats: Conversation[];
	/** The org's teams, for whether the viewer manages a bot's; null when they didn't load. */
	teams?: Team[] | null;
	grants?: AgentGrants;
	/** Its asks, newest first; null when they didn't load. */
	approvals?: Approval[] | null;
	pending: Approval[];
	me: Me;
	tab?: TabId;
	onTab: (tab: ProfileTab | undefined) => void;
}) {
	const viewer = me.person.id;
	const status = agentStatus(agent, pending, chatsOf(agent, viewer, chats));
	const ids = useId();
	const tabList = useRef<HTMLDivElement>(null);
	const tabs = tabsOf(agent);
	// a link to Mandates on an agent without them opens the overview
	const tab = tabs.includes(asked) ? asked : "overview";
	const pick = (t: TabId) => onTab(t === "overview" ? undefined : t);
	const [asking, setAsking] = useState(false);
	// the core's hint offers the bot's controls; once it refuses one, they all go
	const [refused, setRefused] = useState(false);
	const manage = managesBot(agent, teams) && !refused;
	return (
		<div className={page}>
			<article aria-labelledby="agent-h" className={column}>
				<Link to="/agents" className={backLink}>
					<Icon name="arrow-left" size={14} strokeWidth={1.8} />
					All agents
				</Link>
				<header className="flex flex-wrap items-center gap-x-3 gap-y-3">
					<Initial name={agent.name} size="lg" />
					<div className="flex min-w-0 flex-1 basis-[180px] flex-col gap-0.5">
						<h2
							id="agent-h"
							className="m-0 text-title [overflow-wrap:anywhere]"
						>
							{agent.name}
						</h2>
						<span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-meta text-muted-foreground">
							<span>{ownerLine(agent, viewer)}</span>
							<Status status={status} />
						</span>
					</div>
					<div className="flex flex-wrap items-start gap-2">
						{manage ? (
							<PauseResume agent={agent} onRefused={() => setRefused(true)} />
						) : null}
						<Ask agent={agent} me={me} onAsk={() => setAsking(true)} />
					</div>
				</header>
				{refused ? (
					<p className="m-0 text-meta text-muted-foreground">
						Only this team's admins, or an org owner or admin, can change this
						bot.
					</p>
				) : null}
				{asking ? (
					<AskBot agent={agent} onCancel={() => setAsking(false)} />
				) : null}

				<div className="flex flex-col gap-4">
					<div
						ref={tabList}
						role="tablist"
						aria-label="About this agent"
						// arrow keys move between the tabs, as on Approvals
						onKeyDown={(e) => {
							const next = arrowTab(tabs, tab, e.key);
							if (!next) return;
							e.preventDefault();
							pick(next);
							tabList.current
								?.querySelector<HTMLElement>(`[data-tab="${next}"]`)
								?.focus();
						}}
						className="inline-flex max-w-full gap-0.5 self-start overflow-x-auto rounded-full bg-state-hover p-[3px] shadow-hair"
					>
						{tabs.map((t) => (
							<button
								key={t}
								type="button"
								role="tab"
								id={`${ids}-${t}`}
								data-tab={t}
								aria-selected={t === tab}
								aria-controls={`${ids}-panel`}
								tabIndex={t === tab ? 0 : -1}
								onClick={() => pick(t)}
								className={`flex h-7 flex-none cursor-pointer items-center rounded-full border-0 px-3 font-label text-ui transition-[background-color,color,box-shadow] duration-140 ease-finish ${t === tab ? "bg-raised text-foreground shadow-raised" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
							>
								{tabLabel[t]}
							</button>
						))}
					</div>
					<div
						role="tabpanel"
						id={`${ids}-panel`}
						aria-labelledby={`${ids}-${tab}`}
						className="flex flex-col gap-6"
					>
						{tab === "overview" ? (
							<Overview
								agent={agent}
								week={week}
								viewer={viewer}
								onRuns={() => pick("runs")}
							/>
						) : tab === "runs" ? (
							<Runs agent={agent} week={week} viewer={viewer} />
						) : tab === "schedules" ? (
							<Schedules agent={agent} schedules={schedules} viewer={viewer} />
						) : tab === "mandates" ? (
							<BotMandates agent={agent} grants={grants} me={me} />
						) : tab === "approvals" ? (
							<AgentApprovals approvals={approvals} />
						) : (
							<AgentSettings
								key={agent.id}
								agent={agent}
								me={me}
								manage={manage}
								onRefused={() => setRefused(true)}
							/>
						)}
					</div>
				</div>
			</article>
		</div>
	);
}

/**
 * Ask opens a chat with the viewer's own agent, or a box to start one with a bot of their team;
 * anyone else's agent can't be asked from here.
 */
function Ask({
	agent,
	me,
	onAsk,
}: {
	agent: Agent;
	me: Me;
	onAsk: () => void;
}) {
	const hintId = useId();
	if (isOwn(agent, me.person.id) && agent.enabled)
		return (
			<Button nativeButton={false} render={<Link to="/agent" />}>
				<Icon name="chat" size={16} strokeWidth={1.8} />
				Ask
			</Button>
		);
	if (asksBot(agent, me) && agent.enabled)
		return (
			<Button onClick={onAsk}>
				<Icon name="chat" size={16} strokeWidth={1.8} />
				Ask
			</Button>
		);
	const why = !agent.enabled
		? agent.paused
			? "This bot is paused."
			: "This agent is turned off."
		: agent.kind === "team"
			? agent.owner
				? `Only members of ${agent.owner.name} can ask this bot.`
				: "This agent can't be asked."
			: agent.owner
				? `Ask your own agent to reach ${agent.owner.name}.`
				: "This agent can't be asked.";
	return (
		<div className="flex flex-col items-start gap-1 sm:items-end">
			<Button
				disabled
				focusableWhenDisabled
				aria-describedby={hintId}
				// focusable while off, so it's marked off by aria-disabled rather than :disabled
				className="aria-disabled:cursor-default aria-disabled:opacity-50"
			>
				<Icon name="chat" size={16} strokeWidth={1.8} />
				Ask
			</Button>
			<span id={hintId} className="text-meta text-muted-foreground">
				{why}
			</span>
		</div>
	);
}

/** The first message to a team bot; sending it starts the chat and opens it. */
function AskBot({ agent, onCancel }: { agent: Agent; onCancel: () => void }) {
	const navigate = useNavigate();
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const send = async (e: FormEvent) => {
		e.preventDefault();
		const message = text.trim();
		if (busy || !message) return;
		setBusy(true);
		setError(null);
		try {
			const c = await api.conversations.start(message, agent.id);
			// The core counts the conversation; this counts the message, as its length only.
			track("message_sent", { length: lengthBucket(message), first: true });
			await navigate({
				to: "/agent/$conversationId",
				params: { conversationId: c.id },
			});
		} catch (err) {
			setError(errorText(err));
			setBusy(false);
		}
	};
	return (
		<form
			onSubmit={send}
			className="rim flex flex-col gap-2 rounded-window bg-raised px-4 py-3.5"
		>
			<FormField id="agent-ask" label={`Ask ${agent.name}`} error={error}>
				{(control) => (
					<Textarea
						{...control}
						// it opens because the person asked to type
						autoFocus
						value={text}
						onChange={(e) => setText(e.target.value)}
						placeholder="What should it do?"
					/>
				)}
			</FormField>
			<div className="flex justify-end gap-2">
				<Button type="button" variant="outline" onClick={onCancel}>
					Cancel
				</Button>
				<BusyButton type="submit" busy={busy} saving="Sending…">
					Send
				</BusyButton>
			</div>
		</form>
	);
}

/** Pause or Resume for whoever may manage the bot's team; a 403 hides it. */
function PauseResume({
	agent,
	onRefused,
}: {
	agent: Agent;
	onRefused: () => void;
}) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const team = botTeam(agent);
	// a bot turned off outside its team can't be resumed here
	if (!team || (!agent.enabled && !agent.paused)) return null;
	const pause = agent.enabled;
	const toggle = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await api.org.team.agents.update(team, agent.id, { paused: pause });
			await router.invalidate();
		} catch (e) {
			if (e instanceof ApiError && e.status === 403) onRefused();
			else setError(errorText(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="flex flex-col items-start gap-1 sm:items-end">
			<BusyButton
				variant="outline"
				busy={busy}
				saving={pause ? "Pausing…" : "Resuming…"}
				onClick={toggle}
			>
				{pause ? "Pause" : "Resume"}
			</BusyButton>
			{error ? (
				<span role="alert" className="text-meta text-muted-foreground">
					{error}
				</span>
			) : null}
		</div>
	);
}

/** A bot's own grants, read-only, and where its team's are. */
function BotMandates({
	agent,
	grants,
	me,
}: {
	agent: Agent;
	grants: AgentGrants;
	me: Me;
}) {
	const router = useRouter();
	const team = botTeam(agent);
	if (grants === null || !team) return null;
	if ("error" in grants) {
		if (grants.error instanceof ApiError && grants.error.status === 403)
			return (
				<div className="rim flex items-start gap-3 rounded-window bg-raised px-4 py-3.5">
					<span className="grid size-5 flex-none place-items-center text-muted-foreground">
						<Icon name="lock" size={16} strokeWidth={1.8} />
					</span>
					<p className="m-0 text-soft-foreground text-ui">
						Only admins of {me.org.name} can see mandates for now. If this bot
						needs a tool, ask one of them.
					</p>
				</div>
			);
		return (
			<div className={`${empty} flex flex-col items-start gap-2`}>
				<p role="alert" className="m-0">
					{errorText(grants.error)}
				</p>
				<Button size="xs" variant="outline" onClick={() => router.invalidate()}>
					Try again
				</Button>
			</div>
		);
	}
	return (
		<>
			<div className={card}>
				<MandateLines mandates={botMandates(grants.items, agent)} />
			</div>
			<p className="m-0 text-meta text-muted-foreground">
				Grants to {agent.owner?.name ?? "its team"} reach this bot too.{" "}
				<Link
					to="/teams/$teamId"
					params={{ teamId: team }}
					search={{ tab: "mandates" }}
					className="text-soft-foreground underline underline-offset-3 hover:text-foreground"
				>
					See the team's mandates
				</Link>
			</p>
		</>
	);
}

const approvalMarks: Record<Approval["state"], Mark> = {
	pending: "needs-you",
	approved: "done",
	used: "done",
	denied: "failed",
	expired: "failed",
};

/** The agent's asks, newest first, each opening its approval. */
function AgentApprovals({ approvals }: { approvals: Approval[] | null }) {
	const timeFormat = usePref(clock);
	const router = useRouter();
	if (approvals === null)
		return (
			<div className={`${empty} flex flex-col items-start gap-2`}>
				<p role="alert" className="m-0">
					This agent's approvals couldn't be loaded.
				</p>
				<Button size="xs" variant="outline" onClick={() => router.invalidate()}>
					Try again
				</Button>
			</div>
		);
	if (approvals.length === 0)
		return <p className={empty}>No asks for approval you can see yet.</p>;
	return (
		<ul className={`${card} gap-0.5 p-1.5`} aria-label="Approvals">
			{approvals.map((a) => (
				<li key={a.id}>
					<Link
						to="/approvals/$approvalId"
						params={{ approvalId: a.id }}
						className="flex min-h-13 items-center gap-3 rounded-row px-3 py-2 no-underline transition-[background-color] duration-140 ease-finish hover:bg-state-hover"
					>
						<StatusMark mark={approvalMarks[a.state]} size={18} />
						<span className="flex min-w-0 flex-1 flex-col gap-0.5">
							<span className="truncate font-label text-foreground text-ui">
								{describeApproval(a)}
							</span>
							<span className="truncate text-meta text-muted-foreground tabular-nums">
								{[
									`Asked by ${a.requested_by.name}`,
									outcome(a),
									formatWhen(a.requested_at, timeFormat),
								].join(" · ")}
							</span>
						</span>
					</Link>
				</li>
			))}
		</ul>
	);
}

/** Says the week's activity didn't load, with a way to try again. */
function WeekFailed() {
	const router = useRouter();
	return (
		<div className={`${empty} flex flex-col items-start gap-2`}>
			<p role="alert" className="m-0">
				This agent's runs couldn't be loaded.
			</p>
			<Button size="xs" variant="outline" onClick={() => router.invalidate()}>
				Try again
			</Button>
		</div>
	);
}

function Overview({
	agent,
	week,
	viewer,
	onRuns,
}: {
	agent: Agent;
	week: Week;
	viewer: string;
	onRuns: () => void;
}) {
	const timeFormat = usePref(clock);
	if (week === null) return <WeekFailed />;
	const rows = agentFeed(week.items, agent.id);
	const counts = weekCounts(rows);
	const tiles = [
		{ label: "Runs", value: counts.runs },
		{ label: "Asks", value: counts.asks },
		{ label: "Approvals", value: counts.approvals },
		{ label: "Refusals", value: counts.refusals },
	];
	return (
		<>
			<section aria-labelledby="agent-week-h" className="flex flex-col gap-2.5">
				<h3 id="agent-week-h" className="m-0 font-label text-ui">
					Last 7 days
				</h3>
				<dl className="m-0 grid grid-cols-2 gap-2 sm:grid-cols-4">
					{tiles.map((t) => (
						<div
							key={t.label}
							className="rim flex flex-col-reverse gap-0.5 rounded-window bg-raised px-4 py-3"
						>
							<dt className="text-meta text-muted-foreground">{t.label}</dt>
							<dd className="m-0 text-title tabular-nums">{t.value}</dd>
						</div>
					))}
				</dl>
				{week.complete ? null : (
					<p className="m-0 text-meta text-muted-foreground">
						A busy week: these count its newest {week.items.length} steps.
					</p>
				)}
			</section>
			<section
				aria-labelledby="agent-recent-h"
				className="flex flex-col gap-2.5"
			>
				<h3 id="agent-recent-h" className="m-0 font-label text-ui">
					Recent runs
				</h3>
				{rows.length === 0 ? (
					<p className={empty}>Nothing in the last 7 days.</p>
				) : (
					<>
						<ul className={`${card} gap-0.5 p-1.5`} aria-label="Recent runs">
							{rows.slice(0, RECENT).map((e) => (
								<li key={e.id}>
									<RowItem row={feedRow(e, viewer, timeFormat)} />
								</li>
							))}
						</ul>
						{rows.length > RECENT ? (
							<button
								type="button"
								onClick={onRuns}
								className={`${textLink} cursor-pointer border-0 bg-transparent p-0`}
							>
								All {rows.length} runs this week
							</button>
						) : null}
					</>
				)}
			</section>
		</>
	);
}

/** The week's rows for this agent, by day, as Activity shows them. */
function Runs({
	agent,
	week,
	viewer,
}: {
	agent: Agent;
	week: Week;
	viewer: string;
}) {
	const timeFormat = usePref(clock);
	const ids = useId();
	if (week === null) return <WeekFailed />;
	const days = groupByDay(agentFeed(week.items, agent.id));
	return (
		<>
			{days.length === 0 ? (
				<p className={empty}>Nothing in the last 7 days.</p>
			) : (
				days.map((day, i) => (
					<section
						key={day.key}
						aria-labelledby={`${ids}-${i}`}
						className={`${card} gap-0.5 px-1.5 pt-2 pb-1.5`}
					>
						<div className="flex h-9 items-center px-2.5">
							<h3 id={`${ids}-${i}`} className="eyebrow m-0">
								{day.label}
							</h3>
						</div>
						<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
							{day.entries.map((e) => (
								<li key={e.id}>
									<RowItem row={feedRow(e, viewer, timeFormat)} />
								</li>
							))}
						</ul>
					</section>
				))
			)}
			<Link to="/activity" search={{ agent: agent.id }} className={textLink}>
				See it in Activity
			</Link>
		</>
	);
}

function Schedules({
	agent,
	schedules,
	viewer,
}: {
	agent: Agent;
	schedules: AgentSchedules;
	viewer: string;
}) {
	const timeFormat = usePref(clock);
	const router = useRouter();
	if (schedules === null)
		return (
			<div className={`${empty} flex flex-col items-start gap-2`}>
				<p role="alert" className="m-0">
					Schedules couldn't be loaded.
				</p>
				<Button size="xs" variant="outline" onClick={() => router.invalidate()}>
					Try again
				</Button>
			</div>
		);
	if (schedules === "off")
		return (
			<p className={empty}>Schedules aren't set up on this workspace yet.</p>
		);
	const own = isOwn(agent, viewer);
	return (
		<>
			{schedules.length === 0 ? (
				<p className={empty}>
					{own
						? "None yet. Ask your agent to do something every morning, or once next week, and it shows here."
						: "No schedules you can see use this agent."}
				</p>
			) : (
				<SettingsCard>
					{schedules.map((s) => (
						<SettingRow
							key={s.id}
							title={s.title}
							description={[
								s.created_by.id === viewer
									? null
									: `Created by ${s.created_by.name ?? "someone else"}`,
								whenText(s.when, timeFormat),
								s.state === "paused"
									? "Paused"
									: s.next_run_at
										? `Next ${formatWhen(s.next_run_at, timeFormat)}`
										: "Won't run again",
								runModeLabel[s.effective_run_mode],
								s.target === "slack" ? "In Slack" : "On the web",
							]
								.filter(Boolean)
								.join(" · ")}
							control={null}
						/>
					))}
				</SettingsCard>
			)}
			{own && schedules.length > 0 ? (
				<Link
					to="."
					search={(prev) => ({ ...prev, settings: "agent" as const })}
					className={textLink}
				>
					Pause or remove them in Settings
				</Link>
			) : null}
		</>
	);
}

/**
 * The agent's name, for whoever the core lets rename it, and a bot's description for whoever
 * manages its team; read-only for anyone else.
 */
function AgentSettings({
	agent,
	me,
	manage,
	onRefused,
}: {
	agent: Agent;
	me: Me;
	manage: boolean;
	onRefused: () => void;
}) {
	const router = useRouter();
	const [name, setName] = useState(agent.name);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState("");
	const [busy, setBusy] = useState(false);
	// the role is only a hint: once the core refuses a rename, the form goes
	const [refused, setRefused] = useState(false);
	const editable = offersRename(agent, me) && !refused;
	const save = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		setSaved("");
		setBusy(true);
		setError(null);
		try {
			const renamed = await api.agent.rename(agent.id, name);
			setName(renamed.name);
			setSaved(`Saved. It's called ${renamed.name} now.`);
			// the header and the sidebar say the new name
			void router.invalidate();
		} catch (err) {
			if (err instanceof ApiError && err.status === 403) setRefused(true);
			else setError(renameError(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<section
			aria-labelledby="agent-settings-h"
			className="flex flex-col gap-2.5"
		>
			<h3 id="agent-settings-h" className="m-0 font-label text-ui">
				Settings
			</h3>
			{editable ? (
				<form
					onSubmit={save}
					className="rim flex flex-col gap-2 rounded-window bg-raised px-4 py-3.5"
				>
					<FormField
						id="agent-profile-name"
						label="Name"
						hint="What people call this agent. It changes everywhere it shows."
						error={error}
					>
						{(control) => (
							<div className="flex gap-2">
								<Input
									{...control}
									value={name}
									maxLength={MAX_AGENT_NAME}
									autoComplete="off"
									onChange={(e) => {
										setName(e.target.value);
										setSaved("");
									}}
									className="h-10"
								/>
								<BusyButton
									type="submit"
									busy={busy}
									saving="Saving…"
									className="h-10"
								>
									Save
								</BusyButton>
							</div>
						)}
					</FormField>
					<output className="text-meta text-muted-foreground">{saved}</output>
				</form>
			) : (
				<SettingsCard>
					<SettingRow
						title="Name"
						description={agent.name}
						control={null}
						// a gone agent has no one to rename it
						note={agent.kind !== null ? RENAME_RULE : undefined}
					/>
				</SettingsCard>
			)}
			{botTeam(agent) ? (
				<BotDescription agent={agent} manage={manage} onRefused={onRefused} />
			) : null}
		</section>
	);
}

/** The core's longest description (core/src/api/team_agents.rs `MAX_DESCRIPTION_CHARS`). */
const MAX_DESCRIPTION = 280;

/** What a bot is for, in a line its team reads; empty clears it. */
function BotDescription({
	agent,
	manage,
	onRefused,
}: {
	agent: Agent;
	manage: boolean;
	onRefused: () => void;
}) {
	const router = useRouter();
	const [text, setText] = useState(agent.description ?? "");
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState("");
	const [busy, setBusy] = useState(false);
	const team = botTeam(agent);
	if (!manage || !team)
		return (
			<SettingsCard>
				<SettingRow
					title="Description"
					description={agent.description || "None yet."}
					control={null}
					note="Only this team's admins, or an org owner or admin, can change it."
				/>
			</SettingsCard>
		);
	const save = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		setSaved("");
		setBusy(true);
		setError(null);
		try {
			const bot = await api.org.team.agents.update(team, agent.id, {
				description: text,
			});
			setText(bot.description ?? "");
			setSaved(
				bot.description ? "Saved." : "Saved. It has no description now.",
			);
			void router.invalidate();
		} catch (err) {
			if (err instanceof ApiError && err.status === 403) onRefused();
			else
				setError(
					errorText(err, {
						invalid_input: `Up to ${MAX_DESCRIPTION} characters, on one line.`,
					}),
				);
		} finally {
			setBusy(false);
		}
	};
	return (
		<form
			onSubmit={save}
			className="rim flex flex-col gap-2 rounded-window bg-raised px-4 py-3.5"
		>
			<FormField
				id="agent-profile-description"
				label="Description"
				optional
				hint="What this bot is for, so its team knows when to ask it."
				error={error}
			>
				{(control) => (
					<Textarea
						{...control}
						value={text}
						maxLength={MAX_DESCRIPTION}
						onChange={(e) => {
							setText(e.target.value);
							setSaved("");
						}}
					/>
				)}
			</FormField>
			<div className="flex items-center gap-3">
				<output className="flex-1 text-meta text-muted-foreground">
					{saved}
				</output>
				<BusyButton type="submit" busy={busy} saving="Saving…">
					Save
				</BusyButton>
			</div>
		</form>
	);
}

/** Why an agent, or the list, can't be shown: refused and gone are final, anything else can be tried again. */
export function AgentUnavailable({
	error,
	what,
}: {
	error: unknown;
	what: "agent" | "list";
}) {
	const router = useRouter();
	// Already on its way to /sign-in: nothing to say meanwhile.
	if (error instanceof ApiError && error.signedOut) return null;
	const final =
		error instanceof ApiError && (error.status === 403 || error.status === 404);
	return (
		<div className="grid flex-1 place-items-center p-6 text-center">
			<div className="flex max-w-sm flex-col items-center gap-3">
				<StatusMark mark="error" size={18} />
				<p role="alert" className="m-0 text-soft-foreground text-ui">
					{profileError(error, what)}
				</p>
				{!final ? (
					<Button onClick={() => router.invalidate()}>Try again</Button>
				) : what === "agent" ? (
					<Link
						to="/agents"
						className="text-foreground text-ui underline underline-offset-3"
					>
						All agents
					</Link>
				) : null}
			</div>
		</div>
	);
}
