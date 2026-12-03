import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { sceneUrl } from "#/components/auth/auth-layout.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { plain, rowLine, smButton } from "#/components/team/look.ts";
import type { Me, Team, TeamDetail } from "#/lib/api/index.ts";
import { avatarStateLabel } from "#/lib/avatars.ts";
import {
	type AgentCard,
	type AgentFilter,
	agentFilterLabel,
	agentFilters,
	filterAgents,
	findTeammates,
	firstName,
	initialOf,
	otherTeams,
	type Teammate,
	teamMeta,
	teamScene,
} from "#/lib/team-space.ts";
import { teamRoleLabel } from "#/lib/teams.ts";

/** One block of the team page (`.blk`): a heading, an optional count and action, then its rows. */
export function Block({
	id,
	title,
	count,
	action,
	className,
	children,
}: {
	id: string;
	title: string;
	count?: ReactNode;
	action?: ReactNode;
	className?: string;
	children: ReactNode;
}) {
	return (
		<section
			aria-labelledby={id}
			className={cn(
				// naked: a section is its heading and content on the page, no box (owner, 2026-12-03)
				"@container flex min-w-0 flex-col",
				className,
			)}
		>
			<div className="mb-4 flex min-h-8 flex-wrap items-center gap-x-2.5 gap-y-2">
				<h3
					id={id}
					className="m-0 font-medium text-[15px] text-[var(--tp-head)] tracking-[-0.01em]"
				>
					{title}
				</h3>
				{count !== undefined && count !== null ? (
					<span className="text-[13px] text-[var(--tp-cnt)] tabular-nums">
						{count}
					</span>
				) : null}
				{action ? (
					<div className="ml-auto flex items-center gap-4">{action}</div>
				) : null}
			</div>
			{children}
		</section>
	);
}

/** A person's letter in a circle (`.fc`); overlapping ones cut into each other with a dark ring. */
function Face({ name, big }: { name: string; big?: boolean }) {
	return (
		<span
			className={cn(
				"-mr-[7px] grid flex-none place-items-center rounded-full bg-[image:var(--tp-face)] font-semibold text-[var(--tp-face-ink)]",
				big
					? "size-8 text-[12px] shadow-[0_0_0_2px_var(--tp-page)]"
					: "size-[26px] text-[11px] shadow-[0_0_0_2px_var(--tp-page)]",
			)}
		>
			{initialOf(name)}
		</span>
	);
}

/** Up to five members' faces, overlapping, with how many more. */
export function Faces({
	names,
	big,
	className,
}: {
	names: string[];
	big?: boolean;
	className?: string;
}) {
	if (names.length === 0) return null;
	const shown = names.slice(0, 5);
	return (
		<span aria-hidden="true" className={cn("flex items-center", className)}>
			{shown.map((n, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: two members may share a name
				<Face key={i} name={n} big={big} />
			))}
			{names.length > shown.length ? (
				<span className="pl-3 text-[12.5px] text-[var(--tp-cnt)] tabular-nums">
					+{names.length - shown.length}
				</span>
			) : null}
		</span>
	);
}

/** The team's name, its size, its faces and, for those who may, Invite (`.mh`). */
export function TeamHeader({
	team,
	me,
	agents,
	bots,
	badge,
	className,
}: {
	team: TeamDetail;
	me: Me;
	/** How many agents the page shows. */
	agents: number;
	/** How many bots it has, or null when they didn't load. */
	bots: number | null;
	badge?: ReactNode;
	className?: string;
}) {
	return (
		<header
			className={cn("flex flex-wrap items-center gap-x-4 gap-y-3", className)}
		>
			<div className="flex min-w-0 flex-1 basis-[220px] flex-col">
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<h2
						id="team-h"
						className="m-0 min-w-0 font-medium text-[30px] text-[var(--tp-ink)] leading-[1.2] tracking-[-0.035em] [overflow-wrap:anywhere]"
					>
						{team.name}
					</h2>
					{badge}
				</div>
				<p className="m-0 mt-1 text-[14px] text-[var(--tp-tab)] tabular-nums">
					{teamMeta(team.members.length, agents, bots)}
				</p>
			</div>
			<Faces names={team.members.map((m) => m.name)} big className="pr-[7px]" />
			{/* invites are the org's: only its owners and admins send them, from Settings › People */}
			{me.is_admin ? (
				<Link
					to="."
					search={(prev) => ({ ...prev, settings: "people" as const })}
					className="g2 ml-3.5 inline-flex h-[38px] flex-none items-center gap-2 rounded-xl bg-[image:var(--tp-pri)] px-4 font-semibold text-[13.5px] text-[var(--tp-pri-ink)] no-underline shadow-[inset_0_1px_0_var(--tp-pri-top)] outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
				>
					<Icon name="plus" size={14} strokeWidth={2} />
					Invite
				</Link>
			) : null}
		</header>
	);
}

/** A tile's frame (`.tcard`). */
const tile =
	"relative flex h-[148px] flex-col justify-end overflow-hidden rounded-[18px] p-[18px] no-underline outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

/** The viewer's other teams, each a tile with its painted cover; the join tile while there's room. */
export function TeamTiles({
	current,
	me,
	teams,
}: {
	current: TeamDetail;
	me: Me;
	/** The org's teams with their sizes, or null when the list didn't load (names only then). */
	teams: Team[] | null;
}) {
	const sizes = new Map((teams ?? []).map((t) => [t.id, t.members]));
	const { tiles, joinTile } = otherTeams(me.teams, current.id);
	return (
		<ul className="m-0 grid list-none grid-cols-1 gap-4 p-0 @min-[400px]:grid-cols-2 @min-[600px]:grid-cols-3">
			{tiles.map((t) => {
				const on = t.id === current.id;
				const size = on ? current.members.length : sizes.get(t.id);
				return (
					<li key={t.id}>
						<Link
							to="/teams/$teamId"
							params={{ teamId: t.id }}
							aria-current={on ? "page" : undefined}
							className={cn(
								tile,
								"group bg-[#111]",
								on
									? "shadow-[inset_0_0_0_1px_#ffffff80]"
									: "shadow-[inset_0_0_0_0.5px_var(--tp-line)]",
							)}
						>
							<img
								src={sceneUrl(teamScene(t.id), "narrow")}
								alt=""
								loading="lazy"
								// fixed: the cover never moves or brightens under the pointer
								className="absolute inset-0 size-full object-cover opacity-75"
							/>
							<span
								aria-hidden="true"
								// an even shade, so the name reads in the middle
								className="absolute inset-0 bg-black/35"
							/>
							{/* the ring sits above the picture */}
							{on ? (
								<span
									aria-hidden="true"
									className="absolute inset-0 rounded-[18px] shadow-[inset_0_0_0_1px_#ffffff80]"
								/>
							) : null}
							{on ? (
								<Faces
									names={current.members.map((m) => m.name)}
									className="absolute top-3 right-[18px]"
								/>
							) : null}
							{/* the team's name, bold in the middle of its cover */}
							<span className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 px-4 text-center">
								<b className="font-bold text-[20px] text-white tracking-[-0.02em] [overflow-wrap:anywhere] [text-shadow:0_1px_12px_#000000a6]">
									{t.name}
								</b>
								{size !== undefined ? (
									<small className="text-[#d4d4d8] text-[12.5px] tabular-nums [text-shadow:0_1px_8px_#000000a6]">
										{teamMeta(size, null, null)}
									</small>
								) : null}
							</span>
						</Link>
					</li>
				);
			})}
			{joinTile ? (
				<li>
					<Link
						to="/teams"
						className={cn(
							tile,
							"items-center justify-center gap-0.5 text-center shadow-[inset_0_0_0_0.5px_var(--tp-hair)] transition-[background-color] duration-150 hover:bg-[var(--tp-hov)]",
						)}
					>
						<b className="flex items-center justify-center gap-2 font-medium text-[14px] text-[var(--tp-btn)]">
							<Icon name="plus" size={14} strokeWidth={2} />
							Join or create a team
						</b>
						<small className="text-[13px] text-[var(--tp-cnt)]">
							Teams share bots, projects and a room
						</small>
					</Link>
				</li>
			) : null}
		</ul>
	);
}

/** Opens a new chat with your agent, the teammate already named in the box. */
function AskLink({
	who,
	label,
	children,
}: {
	who: string;
	label: string;
	children: ReactNode;
}) {
	return (
		<Link
			to="/agent"
			search={{ ask: firstName(who) }}
			aria-label={label}
			className={cn("g2", smButton)}
		>
			{children}
		</Link>
	);
}

const cols =
	"@min-[600px]:grid @min-[600px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1.4fr)_100px_252px]";
const strong = "block truncate font-medium text-[13.5px] text-[var(--tp-ink)]";
const small =
	"block truncate text-[12.5px] text-[var(--tp-cnt)] [&.live]:text-[var(--tp-live)]";

/**
 * The teammates as table rows (`.tbl`): who, their agent and what it is doing, their access in the
 * team, and ways to reach them. In a narrow block each row stacks.
 */
export function TeammatesTable({ list }: { list: Teammate[] }) {
	return (
		<div className="flex flex-col">
			<div
				aria-hidden="true"
				className={cn(
					"hidden min-h-[30px] items-center gap-4 font-medium text-[12.5px] text-[var(--tp-th)]",
					cols,
				)}
			>
				<span>Person</span>
				<span>Their agent</span>
				<span>Access</span>
				<span />
			</div>
			<ul className="m-0 flex list-none flex-col p-0">
				{list.map(({ member: m, you, agent }) => (
					<li
						key={m.id}
						className={cn(
							"group/row flex flex-col gap-2.5 py-3 @min-[600px]:min-h-16 @min-[600px]:items-center @min-[600px]:gap-4 @min-[600px]:py-0",
							cols,
							rowLine,
							"@min-[600px]:first:shadow-[0_-0.5px_0_var(--tp-ring)]",
						)}
					>
						<span className="flex min-w-0 items-center gap-2.5">
							<span
								aria-hidden="true"
								className="grid size-[34px] flex-none place-items-center rounded-full bg-[image:var(--tp-face)] font-semibold text-[13px] text-[var(--tp-face-ink)] shadow-[inset_0_0_0_0.5px_#ffffff26]"
							>
								{initialOf(m.name)}
							</span>
							<span className="flex min-w-0 flex-col">
								<b className={cn(strong, "[overflow-wrap:anywhere]")}>
									{m.name}
									{you ? (
										<span className="ml-2 font-normal text-[12.5px] text-[var(--tp-cnt)]">
											You
										</span>
									) : null}
								</b>
								<small className={small}>{m.email ?? "No email"}</small>
							</span>
						</span>
						<span className="flex min-w-0 items-center gap-2.5">
							<AgentAvatar
								character={agent.character}
								state={agent.state}
								size={30}
							/>
							<span className="flex min-w-0 flex-col">
								<b className={cn(strong, "truncate")}>{agent.name}</b>
								<small
									className={cn(small, agent.state === "working" && "live")}
								>
									{avatarStateLabel[agent.state]}
								</small>
							</span>
						</span>
						<span className="text-[13px] text-[var(--tp-acc)]">
							{teamRoleLabel[m.role]}
							{m.approver ? " · Approver" : ""}
						</span>
						<span className="flex flex-wrap gap-1.5 whitespace-nowrap transition-opacity duration-150 @min-[600px]:flex-nowrap @min-[600px]:justify-end @min-[600px]:opacity-50 @min-[600px]:group-hover/row:opacity-100 @min-[600px]:focus-within:opacity-100">
							{you ? null : (
								<>
									<AskLink who={m.name} label={`Message ${m.name}`}>
										<Icon name="chat" size={14} strokeWidth={1.8} />
										Message
									</AskLink>
									{/* the web can't reach someone's agent yet, so your agent asks them */}
									<AskLink who={m.name} label={`Ask ${agent.name}`}>
										<Icon name="sparkles" size={14} strokeWidth={1.8} />
										Ask {agent.name}
									</AskLink>
								</>
							)}
						</span>
					</li>
				))}
			</ul>
		</div>
	);
}

/** The teammates with a box to find one by name. */
export function TeammatesBlock({
	list,
	limit,
	more,
}: {
	list: Teammate[];
	/** Rows to show before "See all" (the Overview); every row when unset. */
	limit?: number;
	more?: ReactNode;
}) {
	const [q, setQ] = useState("");
	const found = findTeammates(list, q);
	const shown = limit ? found.slice(0, limit) : found;
	return (
		<Block
			id="team-mates-h"
			title="Teammates"
			count={list.length}
			action={
				list.length > 1 ? (
					<label className="g2 flex h-8 w-[200px] max-w-full items-center gap-2 rounded-[10px] bg-[var(--tp-field)] px-2.5 shadow-[inset_0_0_0_0.5px_var(--tp-field-ring)] focus-within:shadow-[inset_0_0_0_0.5px_#ffffff40]">
						<Icon
							name="search"
							size={14}
							strokeWidth={1.8}
							className="flex-none text-[var(--tp-cnt)]"
						/>
						<span className="sr-only">Find a teammate</span>
						<input
							type="search"
							value={q}
							placeholder="Find a teammate"
							onChange={(e) => setQ(e.target.value)}
							className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[13px] text-[var(--tp-ink)] outline-none placeholder:text-[var(--tp-th)]"
						/>
					</label>
				) : null
			}
		>
			{list.length === 0 ? (
				<p className={plain}>No one is in this team yet.</p>
			) : shown.length === 0 ? (
				<p className={plain}>No teammate matches “{q.trim()}”.</p>
			) : (
				<TeammatesTable list={shown} />
			)}
			{limit && found.length > limit ? more : null}
		</Block>
	);
}

/** The team's agents as character cards (`.acard`), filtered by whose they are. */
export function AgentsBlock({ cards }: { cards: AgentCard[] }) {
	const [filter, setFilter] = useState<AgentFilter>("all");
	const shown = filterAgents(cards, filter);
	const working = cards.filter((a) => a.state === "working").length;
	return (
		<Block
			id="team-agents-h"
			title="Their agents"
			count={`${cards.length} · ${working} working`}
			action={
				<fieldset className="m-0 flex gap-1 rounded-full border-0 p-[3px] shadow-[inset_0_0_0_0.5px_var(--tp-field-ring)]">
					<legend className="sr-only">Show agents</legend>
					{agentFilters.map((f) => (
						<button
							key={f}
							type="button"
							aria-pressed={filter === f}
							onClick={() => setFilter(f)}
							className={cn(
								"h-[26px] cursor-pointer rounded-full border-0 px-2.5 font-medium text-[12.5px] outline-none transition-[background-color,color] duration-150 focus-visible:ring-3 focus-visible:ring-ring/50",
								filter === f
									? "bg-[var(--tp-seg)] text-[var(--tp-ink)] shadow-[inset_0_0_0_0.5px_var(--tp-seg)]"
									: "bg-transparent text-[var(--tp-task)] hover:text-[var(--tp-ink)]",
							)}
						>
							{agentFilterLabel[f]}
						</button>
					))}
				</fieldset>
			}
		>
			{shown.length === 0 ? (
				<p className={plain}>
					{filter === "yours" ? "You have no agent here." : "No agents here."}
				</p>
			) : (
				<ul className="m-0 grid list-none grid-cols-2 gap-3 p-0 @min-[400px]:grid-cols-[repeat(auto-fill,minmax(160px,1fr))]">
					{shown.map((a) => (
						<li
							key={a.key}
							className="flex min-w-0 flex-col items-center gap-0.5 px-3 pt-3 pb-2 text-center"
						>
							<AgentAvatar
								character={a.character}
								state={a.state}
								size={64}
								className="mb-1.5"
							/>
							<b className="max-w-full truncate font-medium text-[14.5px] text-[var(--tp-ink)]">
								{a.name}
							</b>
							<small className="max-w-full truncate text-[12.5px] text-[var(--tp-cnt)]">
								{a.owner}
							</small>
							<span
								className={cn(
									"mt-2 text-[12.5px] leading-[1.35]",
									a.state === "working"
										? "text-[var(--tp-task-live)]"
										: "text-[var(--tp-task)]",
								)}
							>
								{avatarStateLabel[a.state]}
							</span>
						</li>
					))}
				</ul>
			)}
		</Block>
	);
}
