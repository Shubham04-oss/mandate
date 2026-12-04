import {
	Link,
	useMatches,
	useNavigate,
	useRouter,
} from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import {
	AgentAvatar,
	agentAvatarState,
} from "#/components/agent/agent-avatar.tsx";
import { SidePanelButton } from "#/components/app/side-panel.tsx";
import { sceneUrl } from "#/components/auth/auth-layout.tsx";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import { OrbitMark } from "#/components/brand/logo.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "#/components/ui/tooltip.tsx";
import { agentStatus } from "#/lib/agent-profile.ts";
import {
	type Agent,
	ApiError,
	api,
	type Me,
	type TeamMember,
} from "#/lib/api/index.ts";
import { avatarFor, avatarStateLabel } from "#/lib/avatars.ts";
import {
	sidebarTeam,
	sidebarView,
	usePref,
	writePref,
} from "#/lib/preferences.ts";
import { shortcutLabel } from "#/lib/shortcuts.ts";
import { agentChat, teammateAgent } from "./model.ts";
import type { SidebarData } from "./sidebar.tsx";
import {
	AGENTS_SHOWN,
	type AgentChip,
	agentChips,
	botState,
	currentTeam,
	type DmRow,
	dmRows,
	type MateAgent,
	type Space,
	spaces,
	teamBots,
	teamRooms,
	teamScene,
} from "./team-model.ts";
import { useSwitchView, ViewSwitch } from "./view-switch.tsx";

const focusRing =
	"outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-0";

/**
 * The team's people and their own agents, as the directory finds them.
 * ponytail: the directory carries no avatar or state, so a teammate's agent shows its default
 * character, never working.
 */
function useTeamPeople(team: string | null, viewer: string) {
	const [got, setGot] = useState<{
		team: string;
		members: TeamMember[];
		mates: MateAgent[];
	} | null>(null);
	useEffect(() => {
		if (!team) return;
		let live = true;
		(async () => {
			const detail = await api.org.team.get(team).catch(() => null);
			const members = detail?.members ?? [];
			const mates = await Promise.all(
				members
					.filter((m) => m.id !== viewer)
					.map(async (m): Promise<MateAgent | null> => {
						const nodes = await api.directory
							.search(m.name, "agent")
							.then((r) => r.items)
							.catch(() => []);
						const node = teammateAgent(nodes, m.id);
						return node
							? {
									id: node.id,
									name: node.name,
									character: avatarFor(node),
									owner: { id: m.id, name: m.name },
								}
							: null;
					}),
			);
			if (live)
				setGot({
					team,
					members: detail ? members : [],
					mates: mates.filter((m): m is MateAgent => m !== null),
				});
		})();
		return () => {
			live = false;
		};
	}, [team, viewer]);
	// another team's people never show while this one's load
	return got?.team === team ? got : null;
}

/** The team the view shows, the spaces to switch between, and how to switch. */
function useTeamView(data: SidebarData) {
	const viewer = data.me.person.id;
	const teamPref = sidebarTeam(viewer);
	const picked = usePref(teamPref);
	const team = currentTeam(data.me.teams, picked);
	const people = useTeamPeople(team?.id ?? null, viewer);
	const navigate = useNavigate();
	// on a team's page, picking another team opens its page too, so the two never disagree
	const onTeamPage = useMatches({
		select: (ms) => ms.some((m) => m.routeId === "/_app/teams/$teamId"),
	});
	const pick = (s: Space) => {
		if (s.id === "personal") writePref(sidebarView(viewer), "personal");
		else {
			writePref(teamPref, s.id);
			// a team page always shows the picked team, from its Overview
			if (onTeamPage)
				void navigate({ to: "/teams/$teamId", params: { teamId: s.id } });
		}
	};
	return {
		team,
		people,
		spaces: spaces(data.me.teams, data.needs),
		pick,
		chips: agentChips(data.agents, viewer, people?.mates ?? []),
		bots: team ? teamBots(data.agents, team.id) : [],
		rooms: data.rooms && team ? teamRooms(data.rooms, team.id) : null,
		dms: data.dms
			? dmRows(data.dms, people?.members ?? null, viewer, data.needs)
			: null,
	};
}

/** How the viewer's own agent stands, from their approvals and chats. */
function ownState(agent: Agent, data: SidebarData) {
	return agentAvatarState(agentStatus(agent, data.pending, data.chats));
}

/** Opens the DM with a teammate, making it the first time. */
function useOpenDm() {
	const navigate = useNavigate();
	const router = useRouter();
	return async (row: DmRow) => {
		try {
			const dm = row.dm ?? (await api.dms.open(row.person.id));
			if (!row.dm) void router.invalidate();
			await navigate({ to: "/dms/$dmId", params: { dmId: dm.id } });
		} catch (e) {
			toast(
				e instanceof ApiError ? e.message : "Something went wrong. Try again.",
			);
		}
	};
}

/**
 * A space as a segment of the switch, styled as the Personal / Team switch: Personal with the
 * viewer's picture, a team with a small square of its painted cover; the open one says its name.
 */
function SpaceTab({
	space,
	me,
	on,
	iconOnly = false,
	onPick,
}: {
	space: Space;
	me: Me;
	on: boolean;
	/** The 76px strip: every segment is its picture alone. */
	iconOnly?: boolean;
	onPick: () => void;
}) {
	const personal = space.id === "personal";
	return (
		<button
			type="button"
			role="tab"
			aria-selected={on}
			onClick={onPick}
			aria-label={space.needsYou ? `${space.name}, needs you` : space.name}
			title={space.name}
			className={`relative flex h-10 min-w-0 cursor-pointer items-center justify-center gap-2 rounded-[10px] g2 border-0 bg-transparent px-2.5 font-semibold text-body text-muted-foreground transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover aria-selected:bg-glass-on aria-selected:text-foreground ${!iconOnly && on ? "flex-1" : "flex-none"} ${focusRing}`}
		>
			{personal ? (
				<PersonAvatar
					person={me.person}
					className="size-[22px] flex-none text-micro"
				/>
			) : (
				<span
					aria-hidden="true"
					className="g2 size-5 flex-none rounded-[6px] bg-center bg-cover"
					style={{
						backgroundImage: `url(${sceneUrl(teamScene(space.id), "narrow")})`,
					}}
				/>
			)}
			{/* only the open space says its name; the others are their picture */}
			{iconOnly || !on ? null : (
				<span className="min-w-0 truncate">{space.name}</span>
			)}
			{space.needsYou && !on ? (
				<span
					role="img"
					aria-label="needs you"
					className="size-[7px] flex-none rounded-full bg-gold-solid"
				/>
			) : null}
		</button>
	);
}

/** A team's cover as a small squircle, for the switcher and its menu. */
function TeamCover({ id, size }: { id: string; size: number }) {
	return (
		<span
			aria-hidden="true"
			className="g2 flex-none rounded-[5px] bg-center bg-cover"
			style={{
				width: size,
				height: size,
				backgroundImage: `url(${sceneUrl(teamScene(id), "narrow")})`,
			}}
		/>
	);
}

/**
 * The team the Team view shows, as its own button under the Personal / Team switch: the team's
 * cover and name, opening the viewer's teams. A gold dot when another team needs them.
 */
function TeamPicker({
	spaces: all,
	current,
	onPick,
}: {
	spaces: Space[];
	current: Space | null;
	onPick: (s: Space) => void;
}) {
	const teams = all.filter((s) => s.id !== "personal");
	const elsewhere = teams.some((t) => t.needsYou && t.id !== current?.id);
	// no team yet: the one thing to do here is make or join one
	if (!teams.length)
		return (
			<Link
				to="/teams"
				className={`relative -mt-1 flex h-11 w-full flex-none items-center gap-2.5 rounded-[8px] g2 px-2 font-semibold text-body text-foreground no-underline transition-[background-color] duration-140 ease-finish hover:bg-state-hover ${focusRing}`}
			>
				<span
					aria-hidden="true"
					className="grid size-[26px] flex-none place-items-center rounded-[7px] g2 bg-glass-on text-muted-foreground"
				>
					<Icon name="plus" size={15} strokeWidth={1.8} />
				</span>
				Create or join a team
			</Link>
		);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<button
						type="button"
						aria-label={`Team: ${current?.name ?? "none"}. Switch team`}
						className={`relative -mt-1 flex h-11 w-full flex-none cursor-pointer items-center gap-2.5 rounded-[8px] g2 border-0 bg-transparent px-2 text-left font-semibold text-body text-foreground transition-[background-color] duration-140 ease-finish hover:bg-state-hover aria-expanded:bg-state-hover ${focusRing}`}
					/>
				}
			>
				{current ? <TeamCover id={current.id} size={26} /> : null}
				<span className="min-w-0 flex-1 truncate">
					{current?.name ?? "No team yet"}
				</span>
				{elsewhere ? (
					<span
						role="img"
						aria-label="another team needs you"
						className="size-[7px] flex-none rounded-full bg-gold-solid"
					/>
				) : null}
				<Icon
					name="chevrons-up-down"
					size={15}
					strokeWidth={1.5}
					className="flex-none text-faint-foreground"
				/>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" sideOffset={6} className="w-[264px]">
				<DropdownMenuGroup>
					<DropdownMenuLabel>Your teams</DropdownMenuLabel>
					{teams.map((t) => (
						<DropdownMenuItem key={t.id} onClick={() => onPick(t)}>
							<TeamCover id={t.id} size={20} />
							<span className="min-w-0 flex-1 truncate">{t.name}</span>
							{t.needsYou ? (
								<span
									role="img"
									aria-label="needs you"
									className="size-1.5 flex-none rounded-full bg-gold-solid"
								/>
							) : null}
							{t.id === current?.id ? (
								<Icon name="check" size={14} strokeWidth={1.8} />
							) : null}
						</DropdownMenuItem>
					))}
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DropdownMenuItem render={<Link to="/teams" />}>
					<Icon name="users" strokeWidth={1.8} />
					All teams
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** A section: a quiet label with a count, then its content. */
function Group({
	label,
	meta,
	children,
}: {
	label: string;
	meta?: string;
	children: ReactNode;
}) {
	return (
		<section aria-label={label} className="flex flex-col gap-1.5">
			<h2 className="m-0 flex h-6 items-center gap-2 px-2 font-medium text-[12.5px] text-muted-foreground">
				{label}
				{meta ? (
					<span className="font-normal text-faint-foreground">{meta}</span>
				) : null}
			</h2>
			{children}
		</section>
	);
}

const chipClass = `lift-icon flex w-[43px] flex-none flex-col items-center gap-1 rounded-[12px] g2 px-0 pt-1.5 pb-1 text-faint-foreground no-underline transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground ${focusRing}`;

/** One agent as a small character with its name. */
function Chip({ chip, data }: { chip: AgentChip; data: SidebarData }) {
	if (chip.kind === "own") {
		const state = ownState(chip.agent, data);
		const label = `${chip.agent.name}, yours, ${avatarStateLabel[state]}`;
		return (
			<Link
				{...agentChat(chip.agent, data.chats)}
				aria-label={label}
				title={label}
				className={chipClass}
			>
				<AgentAvatar
					character={avatarFor(chip.agent)}
					state={state}
					size={38}
					className="drop-shadow-character"
				/>
				<ChipName live={state === "working"}>{chip.agent.name}</ChipName>
			</Link>
		);
	}
	const first = chip.agent.owner.name.split(" ")[0];
	return (
		<Link
			// a new chat with your agent, ready to ask its owner
			to="/agent"
			search={{ ask: first }}
			aria-label={`${chip.agent.name}, ${first}'s agent`}
			title={`${chip.agent.name} · ${first}'s`}
			className={chipClass}
		>
			<AgentAvatar
				character={chip.agent.character}
				size={38}
				className="drop-shadow-character"
			/>
			<ChipName live={false}>{chip.agent.name}</ChipName>
		</Link>
	);
}

const ChipName = ({ live, children }: { live: boolean; children: string }) => (
	<span
		className={`max-w-full truncate font-medium text-[11.5px] ${live ? "text-soft-foreground" : ""}`}
	>
		{children}
	</span>
);

/** A team bot as a chip; a paused one dimmed, with no chat to open. */
function BotChip({ bot, data }: { bot: Agent; data: SidebarData }) {
	const state = botState(bot);
	const label = `${bot.name}, ${state}`;
	const face = (
		<>
			<AgentAvatar
				character={avatarFor(bot)}
				size={32}
				className={`drop-shadow-character ${state === "Paused" ? "opacity-45 grayscale" : ""}`}
			/>
			<ChipName live={false}>{bot.name}</ChipName>
		</>
	);
	return state === "Paused" ? (
		<span role="img" aria-label={label} title={label} className={chipClass}>
			{face}
		</span>
	) : (
		<Link
			{...agentChat(bot, data.chats)}
			aria-label={label}
			title={label}
			className={chipClass}
		>
			{face}
		</Link>
	);
}

const rowClass = `flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-[10px] g2 border-0 bg-transparent px-2 text-left font-medium text-[14px] text-dim-foreground no-underline transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground data-[status=active]:bg-state-selected data-[status=active]:text-foreground data-[status=active]:shadow-hair ${focusRing}`;

/** An unread count; gold when it waits on the viewer. */
function Badge({ n, gold }: { n: number; gold: boolean }) {
	if (!n && !gold) return null;
	// nothing unread but it waits on the viewer: a dot, not an empty pill
	if (!n)
		return (
			<span
				role="img"
				aria-label="needs you"
				className="mr-1.5 ml-auto size-2 flex-none rounded-full bg-gold-solid"
			/>
		);
	return (
		<span
			role="img"
			aria-label={gold ? `${n} unread, needs you` : `${n} unread`}
			className={`ml-auto grid h-[18px] min-w-[18px] flex-none place-items-center rounded-full px-[5px] font-semibold text-[11px] tabular-nums ${gold ? "bg-gold-solid text-gold-ink" : "bg-glass-on text-foreground"}`}
		>
			{n || ""}
		</span>
	);
}

/** The full Team view: spaces, Jump, Agents, Team bots, Rooms, Direct messages, the account. */
export function TeamSidebar({
	data,
	onJump,
	onCollapse,
	account,
}: {
	data: SidebarData;
	onJump: () => void;
	onCollapse: () => void;
	account: ReactNode;
}) {
	const v = useTeamView(data);
	const switchView = useSwitchView(data.me);
	const openDm = useOpenDm();
	const [allAgents, setAllAgents] = useState(false);
	const shown = allAgents ? v.chips : v.chips.slice(0, AGENTS_SHOWN);
	const working = v.chips.filter(
		(c) => c.kind === "own" && ownState(c.agent, data) === "working",
	).length;
	return (
		<nav
			aria-label="Sidebar"
			className="surface-sidebar relative flex h-full w-[296px] flex-none flex-col gap-4 overflow-clip px-3.5 pt-4 pb-3 text-body text-foreground tabular-nums"
		>
			<span
				aria-hidden="true"
				className="-top-[180px] -inset-x-[60px] pointer-events-none absolute h-[360px] [background:var(--sidebar-glow)]"
			/>
			<div className="relative flex items-center">
				<Link
					to="/"
					aria-label="oryxa, Home"
					className={`flex h-7 items-center gap-2.5 rounded-[8px] px-1.5 text-foreground ${focusRing}`}
				>
					<OrbitMark size={22} />
					<span
						aria-hidden="true"
						className="font-bold text-[18px] tracking-[-0.03em]"
					>
						oryxa
					</span>
				</Link>
				<SidePanelButton waiting={data.needsYou > 0} className="ml-auto" />
				<button
					type="button"
					onClick={onCollapse}
					aria-label="Collapse the sidebar"
					title={`Collapse the sidebar ${shortcutLabel("b")}`}
					className={`grid size-[30px] cursor-pointer place-items-center rounded-[9px] g2 border-0 bg-transparent text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}
				>
					<Icon name="sidebar" size={18} strokeWidth={1.5} />
				</button>
			</div>
			<ViewSwitch
				me={data.me}
				view="team"
				onView={switchView}
				teamDot={false}
			/>
			<TeamPicker
				spaces={v.spaces}
				current={v.spaces.find((s) => s.id === v.team?.id) ?? null}
				onPick={v.pick}
			/>
			<button
				type="button"
				onClick={onJump}
				className={`relative -mt-1 flex h-9 flex-none cursor-pointer items-center gap-2.5 rounded-[10px] g2 border-0 bg-transparent px-2 text-left text-[13.5px] text-muted-foreground transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground ${focusRing}`}
			>
				<Icon name="search" size={16} strokeWidth={1.5} />
				<span className="min-w-0 flex-1 truncate">
					Jump to a room, person or agent
				</span>
				<kbd className="font-sans text-[11.5px] text-faint-foreground">
					{shortcutLabel("k")}
				</kbd>
			</button>
			<div className="relative flex min-h-0 flex-1 flex-col gap-[18px] overflow-y-auto [scrollbar-width:none]">
				<Group label="Agents" meta={working ? `${working} working` : undefined}>
					<div className="flex flex-wrap gap-x-0.5 gap-y-1 px-0.5">
						{shown.map((c) => (
							<Chip key={c.agent.id} chip={c} data={data} />
						))}
						{!allAgents && v.chips.length > AGENTS_SHOWN ? (
							<button
								type="button"
								onClick={() => setAllAgents(true)}
								aria-label={`Show ${v.chips.length - AGENTS_SHOWN} more ${v.chips.length - AGENTS_SHOWN === 1 ? "agent" : "agents"}`}
								className={`ml-1 h-7 min-w-9 cursor-pointer self-center rounded-full border-0 bg-glass-on px-2 font-semibold text-[12px] text-muted-foreground ${focusRing}`}
							>
								+{v.chips.length - AGENTS_SHOWN}
							</button>
						) : null}
					</div>
				</Group>
				{v.bots.length ? (
					<Group
						label="Team bots"
						meta={`${v.bots.filter((b) => botState(b) === "Idle").length} on`}
					>
						<div className="flex flex-wrap gap-x-0.5 gap-y-1 px-0.5">
							{v.bots.map((b) => (
								<BotChip key={b.id} bot={b} data={data} />
							))}
						</div>
					</Group>
				) : null}
				{/* rooms and DMs only when there are some; none yet is no news */}
				{v.rooms?.length || v.dms?.length ? (
					<span aria-hidden="true" className="hairline-fade mx-4 flex-none" />
				) : null}
				{v.rooms?.length ? (
					<Group label="Rooms">
						<ul className="m-0 flex list-none flex-col gap-px p-0">
							{v.rooms.map((r) => (
								<li key={r.id}>
									<Link
										to="/rooms/$roomId"
										params={{ roomId: r.id }}
										className={`${rowClass} ${r.unread ? "font-semibold text-foreground" : ""}`}
									>
										<span className="grid w-6 flex-none place-items-center text-faint-foreground">
											<Icon name="hash" size={16} strokeWidth={1.5} />
										</span>
										<span className="min-w-0 flex-1 truncate">{r.name}</span>
										<Badge n={r.unread} gold={false} />
									</Link>
								</li>
							))}
						</ul>
					</Group>
				) : null}
				{v.dms?.length ? (
					<Group label="Direct messages">
						<ul className="m-0 flex list-none flex-col gap-px p-0">
							{v.dms.map((d) => {
								const inner = (
									<>
										<PersonAvatar
											person={{ ...d.person, email: null }}
											className="size-6 flex-none text-[10.5px]"
										/>
										<span className="min-w-0 flex-1 truncate">
											{d.person.name}
										</span>
										<Badge n={d.unread} gold={d.needsYou} />
									</>
								);
								const strong =
									d.unread || d.needsYou ? "font-semibold text-foreground" : "";
								return (
									<li key={d.person.id}>
										{d.dm ? (
											<Link
												to="/dms/$dmId"
												params={{ dmId: d.dm.id }}
												className={`${rowClass} ${strong}`}
											>
												{inner}
											</Link>
										) : (
											<button
												type="button"
												onClick={() => void openDm(d)}
												aria-label={`Message ${d.person.name}`}
												className={`${rowClass} ${strong}`}
											>
												{inner}
											</button>
										)}
									</li>
								);
							})}
						</ul>
					</Group>
				) : null}
			</div>
			<div className="relative">{account}</div>
		</nav>
	);
}

const railItem = `relative grid size-[46px] flex-none cursor-pointer place-items-center rounded-[14px] g2 border-0 bg-transparent p-0 text-muted-foreground no-underline hover:bg-state-hover data-[status=active]:bg-state-selected data-[status=active]:shadow-hair ${focusRing}`;

/** A dot in a rail item's corner: white for unread, gold when it waits on the viewer. */
const RailDot = ({ on, gold }: { on: boolean; gold: boolean }) =>
	on || gold ? (
		<span
			aria-hidden="true"
			className={`absolute top-[7px] right-[7px] size-[7px] rounded-full shadow-[0_0_0_2px_var(--background)] ${gold ? "bg-gold-solid" : "bg-foreground"}`}
		/>
	) : null;

/** A rail icon with its name in a tooltip. */
function RailTip({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Tooltip>
			<TooltipTrigger render={<span className="flex" />}>
				{children}
			</TooltipTrigger>
			<TooltipContent side="right">{label}</TooltipContent>
		</Tooltip>
	);
}

/** The Team view folded to the 76px strip (⌘B): spaces, Jump, agents, rooms and DMs as icons. */
export function TeamStrip({
	data,
	onJump,
	onExpand,
	account,
}: {
	data: SidebarData;
	onJump: () => void;
	onExpand: () => void;
	account: ReactNode;
}) {
	const v = useTeamView(data);
	const openDm = useOpenDm();
	const square = `grid size-8 flex-none cursor-pointer place-items-center rounded-[10px] g2 border-0 bg-transparent p-0 text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`;
	return (
		<nav
			aria-label="Sidebar"
			className="surface-sidebar relative flex h-full w-[76px] flex-none flex-col items-center gap-3 overflow-hidden px-2 pt-4 pb-3.5 text-foreground"
		>
			<span
				aria-hidden="true"
				className="-top-[180px] -inset-x-[60px] pointer-events-none absolute h-[360px] [background:var(--sidebar-glow)]"
			/>
			<Link
				to="/"
				aria-label="oryxa, Home"
				className={`relative grid h-7 place-items-center rounded-[8px] text-foreground ${focusRing}`}
			>
				<OrbitMark size={22} />
			</Link>
			<div
				role="tablist"
				aria-label="Spaces"
				aria-orientation="vertical"
				className="g2 relative flex flex-col gap-1 rounded-[14px] bg-state-hover p-1"
			>
				{v.spaces.map((s) => (
					<SpaceTab
						key={s.id}
						space={s}
						me={data.me}
						on={s.id === v.team?.id}
						iconOnly
						onPick={() => v.pick(s)}
					/>
				))}
			</div>
			<button
				type="button"
				onClick={onJump}
				aria-label="Jump to a room, person or agent"
				title={`Jump to ${shortcutLabel("k")}`}
				className={`relative ${square}`}
			>
				<Icon name="search" size={18} strokeWidth={1.5} />
			</button>
			<span aria-hidden="true" className="hairline-fade w-8 flex-none" />
			<div className="relative flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 overflow-y-auto [scrollbar-width:none]">
				{v.chips.map((c) =>
					c.kind === "own" ? (
						<RailTip key={c.agent.id} label={c.agent.name}>
							<Link
								{...agentChat(c.agent, data.chats)}
								aria-label={c.agent.name}
								className={railItem}
							>
								<AgentAvatar
									character={avatarFor(c.agent)}
									state={ownState(c.agent, data)}
									size={36}
									className="drop-shadow-character"
								/>
							</Link>
						</RailTip>
					) : (
						<RailTip key={c.agent.id} label={c.agent.name}>
							<Link
								to="/agent"
								search={{ ask: c.agent.owner.name.split(" ")[0] }}
								aria-label={c.agent.name}
								className={railItem}
							>
								<AgentAvatar
									character={c.agent.character}
									size={36}
									className="opacity-70 drop-shadow-character"
								/>
							</Link>
						</RailTip>
					),
				)}
				<span aria-hidden="true" className="hairline-fade my-1 w-8 flex-none" />
				{(v.rooms ?? []).map((r) => (
					<RailTip key={r.id} label={`#${r.name}`}>
						<Link
							to="/rooms/$roomId"
							params={{ roomId: r.id }}
							aria-label={r.unread ? `#${r.name}, unread` : `#${r.name}`}
							className={`group ${railItem}`}
						>
							<span className="grid size-[30px] place-items-center rounded-[9px] g2 bg-state-hover font-semibold text-[12px] text-soft-foreground shadow-hair group-data-[status=active]:text-foreground">
								{r.name[0]?.toUpperCase()}
							</span>
							<RailDot on={r.unread > 0} gold={false} />
						</Link>
					</RailTip>
				))}
				{(v.dms ?? []).map((d) => {
					const face = (
						<>
							<PersonAvatar
								person={{ ...d.person, email: null }}
								className="size-[30px] text-[12px]"
							/>
							<RailDot on={d.unread > 0} gold={d.needsYou} />
						</>
					);
					const label = d.needsYou
						? `${d.person.name}, needs you`
						: d.unread
							? `${d.person.name}, unread`
							: d.person.name;
					return (
						<RailTip key={d.person.id} label={d.person.name}>
							{d.dm ? (
								<Link
									to="/dms/$dmId"
									params={{ dmId: d.dm.id }}
									aria-label={label}
									className={railItem}
								>
									{face}
								</Link>
							) : (
								<button
									type="button"
									onClick={() => void openDm(d)}
									aria-label={`Message ${d.person.name}`}
									className={railItem}
								>
									{face}
								</button>
							)}
						</RailTip>
					);
				})}
			</div>
			<button
				type="button"
				onClick={onExpand}
				aria-label="Show the full sidebar"
				title={`Show the full sidebar ${shortcutLabel("b")}`}
				className={`relative ${square}`}
			>
				<Icon name="sidebar" size={18} strokeWidth={1.5} />
			</button>
			<div className="relative flex flex-none justify-center">{account}</div>
		</nav>
	);
}
