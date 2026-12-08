import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { sceneUrl } from "#/components/auth/auth-layout.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { face, plain, rowLine } from "#/components/team/look.ts";
import { buttonVariants } from "#/components/ui/button.tsx";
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
				{/* focusable, so focus can land here when a row it held goes */}
				<h3
					id={id}
					tabIndex={-1}
					className="m-0 font-semibold text-foreground text-read outline-none"
				>
					{title}
				</h3>
				{count !== undefined && count !== null ? (
					<span className="text-muted-foreground text-ui tabular-nums">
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
				"-mr-[7px] grid flex-none place-items-center rounded-full shadow-[0_0_0_2px_var(--base)]",
				face,
				big ? "size-8 text-meta" : "size-[26px] text-micro",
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
				<span className="pl-3 text-meta text-muted-foreground tabular-nums">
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
						className="m-0 min-w-0 text-foreground text-hero [overflow-wrap:anywhere]"
					>
						{team.name}
					</h2>
					{badge}
				</div>
				<p className="m-0 mt-1 text-body text-muted-foreground tabular-nums">
					{teamMeta(team.members.length, agents, bots)}
				</p>
			</div>
			<Faces names={team.members.map((m) => m.name)} big className="pr-[7px]" />
			{/* invites are the org's: only its owners and admins send them, from Settings › People */}
			{me.is_admin ? (
				<Link
					to="."
					search={(prev) => ({ ...prev, settings: "people" as const })}
					className={buttonVariants()}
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
	"relative flex h-[148px] flex-col justify-end overflow-hidden rounded-section p-[18px] no-underline outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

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
				const size = sizes.get(t.id);
				return (
					<li key={t.id}>
						<Link
							to="/teams/$teamId"
							params={{ teamId: t.id }}
							className={cn(tile, "group bg-raised")}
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
								// an even shade, so the name reads in the middle; its ring sits above the picture
								className="absolute inset-0 rounded-section bg-black/35 shadow-ring transition-[box-shadow] duration-140 ease-finish group-hover:shadow-ring-strong"
							/>
							{/* the team's name, bold in the middle of its cover */}
							<span className="absolute inset-0 flex flex-col items-center justify-center gap-0.5 px-4 text-center">
								<b className="text-on-scene text-title [overflow-wrap:anywhere] [text-shadow:0_1px_12px_#000000a6]">
									{t.name}
								</b>
								{size !== undefined ? (
									<small className="text-meta text-on-scene-soft tabular-nums [text-shadow:0_1px_8px_#000000a6]">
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
							"items-center justify-center gap-0.5 text-center shadow-ring-strong transition-[background-color] duration-140 ease-finish hover:bg-state-hover",
						)}
					>
						<b className="flex items-center justify-center gap-2 font-label text-body text-soft-foreground">
							<Icon name="plus" size={14} strokeWidth={2} />
							Join or create a team
						</b>
						<small className="text-muted-foreground text-ui">
							Teams share bots, projects and a room
						</small>
					</Link>
				</li>
			) : null}
		</ul>
	);
}

// one grid for the head and every row (subgrid), so the auto action column lines up
const cols =
	"@min-[600px]:grid @min-[600px]:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(128px,0.9fr)_auto] @min-[600px]:gap-x-4";
const row =
	"@min-[600px]:col-span-full @min-[600px]:grid @min-[600px]:grid-cols-subgrid";
const strong = "block truncate font-label text-foreground text-ui";
const small =
	"block truncate text-meta text-muted-foreground [&.live]:text-soft-foreground";

/**
 * The teammates as table rows (`.tbl`): who, their agent and what it is doing, their access in the
 * team, and ways to reach them. In a narrow block each row stacks.
 */
export function TeammatesTable({ list }: { list: Teammate[] }) {
	return (
		<div className={cn("flex flex-col", cols)}>
			<div
				aria-hidden="true"
				className={cn(
					"hidden min-h-[30px] items-center font-label text-meta text-muted-foreground",
					row,
				)}
			>
				<span>Person</span>
				<span>Their agent</span>
				<span>Access</span>
				<span />
			</div>
			<ul className={cn("m-0 flex list-none flex-col p-0", row)}>
				{list.map(({ member: m, you, agent }) => (
					<li
						key={m.id}
						className={cn(
							"group/row flex flex-col gap-2.5 py-3 @min-[600px]:min-h-16 @min-[600px]:items-center @min-[600px]:gap-x-4 @min-[600px]:py-0",
							row,
							rowLine,
							"@min-[600px]:first:shadow-[0_-0.5px_0_var(--hair)]",
						)}
					>
						<span className="flex min-w-0 items-center gap-2.5">
							<span
								aria-hidden="true"
								className={cn(
									"grid size-[34px] flex-none place-items-center rounded-full text-ui shadow-ring-strong",
									face,
								)}
							>
								{initialOf(m.name)}
							</span>
							<span className="flex min-w-0 flex-col">
								{/* "You" sits outside the name, so a long name truncates without hiding it */}
								<span className="flex min-w-0 items-baseline gap-2">
									<b className={strong}>{m.name}</b>
									{you ? (
										<span className="flex-none text-meta text-muted-foreground">
											You
										</span>
									) : null}
								</span>
								<small className={small} title={m.email ?? undefined}>
									{m.email ?? "No email"}
								</small>
							</span>
						</span>
						<span className="flex min-w-0 items-center gap-2.5">
							<AgentAvatar
								character={agent.character}
								state={agent.state}
								size={30}
							/>
							<span className="flex min-w-0 flex-col">
								<b className={strong}>{agent.name}</b>
								<small
									className={cn(small, agent.state === "working" && "live")}
								>
									{avatarStateLabel[agent.state]}
								</small>
							</span>
						</span>
						<span className="text-dim-foreground text-ui">
							{teamRoleLabel[m.role]}
							{m.approver ? " · Approver" : ""}
						</span>
						<span className="flex whitespace-nowrap transition-[opacity] duration-140 ease-finish @min-[600px]:justify-end @min-[600px]:opacity-50 @min-[600px]:focus-within:opacity-100 @min-[600px]:group-hover/row:opacity-100">
							{/* one way to reach them: the web can't reach someone's agent yet, so yours asks them */}
							{you ? null : (
								<Link
									to="/agent"
									search={{ ask: firstName(m.name) }}
									aria-label={`Ask ${m.name}`}
									className={buttonVariants({ size: "sm", variant: "outline" })}
								>
									<Icon name="sparkles" size={14} strokeWidth={1.8} />
									Ask {firstName(m.name)}
								</Link>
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
			action={
				list.length > 1 ? (
					<label className="g2 flex h-8 w-[200px] max-w-full items-center gap-2 rounded-xl px-2.5 shadow-field transition-[box-shadow] duration-140 ease-finish focus-within:shadow-field-focus">
						<Icon
							name="search"
							size={14}
							strokeWidth={1.8}
							className="flex-none text-muted-foreground"
						/>
						<span className="sr-only">Find a teammate</span>
						<input
							type="search"
							value={q}
							placeholder="Find a teammate"
							onChange={(e) => setQ(e.target.value)}
							// 16px on a phone, so iOS doesn't zoom the page on focus
							className="min-w-0 flex-1 border-0 bg-transparent p-0 text-foreground text-ui outline-none placeholder:text-muted-foreground max-md:text-[16px]"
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
	return (
		<Block
			id="team-agents-h"
			title="Their agents"
			action={
				<fieldset className="m-0 flex gap-1 rounded-full border-0 p-[3px] shadow-field">
					<legend className="sr-only">Show agents</legend>
					{agentFilters.map((f) => (
						<button
							key={f}
							type="button"
							aria-pressed={filter === f}
							onClick={() => setFilter(f)}
							className={cn(
								"h-[26px] cursor-pointer rounded-full border-0 px-2.5 font-label text-meta outline-none transition-[background-color,color] duration-140 ease-finish focus-visible:ring-2 focus-visible:ring-ring/60",
								filter === f
									? "bg-state-selected text-foreground shadow-hair"
									: "bg-transparent text-muted-foreground hover:text-foreground",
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
							<b className="max-w-full truncate font-label text-body text-foreground">
								{a.name}
							</b>
							<small className="max-w-full truncate text-meta text-muted-foreground">
								{a.owner}
							</small>
							<span
								className={cn(
									"mt-2 text-meta",
									a.state === "working"
										? "text-foreground"
										: "text-muted-foreground",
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
