import { Link, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import {
	ArchiveDialog,
	ChatMenu,
	useChatActions,
} from "#/components/agent/chat-list.tsx";
import { TitleField } from "#/components/agent/title-field.tsx";
import { SEARCH_LABEL } from "#/components/app/command-palette.tsx";
import { SidePanelButton } from "#/components/app/side-panel.tsx";
import { OrbitMark } from "#/components/brand/logo.tsx";
import { agentStanding, recentChats } from "#/components/home/model.ts";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "#/components/ui/tooltip.tsx";
import {
	type Agent,
	type Approval,
	api,
	type Conversation,
	type Dm,
	type InboxItem,
	type Me,
	type Room,
	type ToolApp,
} from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
import { chatName, titleTags } from "#/lib/conversation.ts";
import {
	clock,
	formatTime,
	sidebarGroupOpen,
	sidebarMainAgent,
	sidebarView,
	usePref,
	writePref,
} from "#/lib/preferences.ts";
import { shortcutLabel } from "#/lib/shortcuts.ts";
import {
	agentChat,
	connectedApps,
	helperAgents,
	mainAgent,
	type Section,
	sidebarSections,
	teamNeedsYou,
} from "./model.ts";
import { TeamSidebar, TeamStrip } from "./team-view.tsx";
import { CollapseButton, useSwitchView, ViewSwitch } from "./view-switch.tsx";

/** A section's glyph, from the app's icon set at the design's 1.5px stroke. */
const sectionIcon = {
	folder: "folder",
	chat: "chat",
	people: "users",
} as const satisfies Record<Section["icon"], IconName>;

function SectionGlyph({
	icon,
	size = 18,
}: {
	icon: Section["icon"];
	size?: number;
}) {
	return (
		<Icon
			name={sectionIcon[icon]}
			size={size}
			strokeWidth={1.5}
			className="flex-none"
		/>
	);
}

/** The sidebar's data, as the app's loader has it. */
export type SidebarData = {
	me: Me;
	agents: Agent[];
	pending: Approval[];
	/** The viewer's own chats, first page: pinned ones list, working ones light the agent. */
	chats: Conversation[];
	/** What needs the viewer now; the ones from a team light that team. */
	needs: InboxItem[];
	/** The inbox's Needs you count. */
	needsYou: number;
	/** The Team view's rooms and DMs; null while the core doesn't serve them (ORY-236). */
	rooms?: Room[] | null;
	dms?: Dm[] | null;
};

type Actions = {
	/** Opens Settings → tools, where apps connect. */
	onApps: () => void;
	/** Refetches the apps when Settings closes, in case one was connected there. */
	settingsOpen: boolean;
	/** The account row and its menu, from the shell. */
	account: ReactNode;
	/** Opens the command palette (⌘K). */
	onJump: () => void;
	/** Folds the sidebar to the strip (⌘B). */
	onCollapse: () => void;
};

const focusRing =
	"outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-0";

/** How an agent stands, as Home tells it: one waiting on an approval says so, never Idle. */
const standing = (agent: Agent, data: SidebarData) =>
	agentStanding(agent, {
		viewer: data.me.person.id,
		pending: data.pending,
		chats: data.chats,
	});

/** The org's enabled apps the viewer has connected; none when apps aren't set up; null until known. */
function useConnectedApps(settingsOpen: boolean): ToolApp[] | null {
	const [apps, setApps] = useState<ToolApp[] | null>(null);
	useEffect(() => {
		if (settingsOpen) return;
		let live = true;
		api.tools.apps().then(
			(p) => live && setApps(connectedApps(p.enabled)),
			// Composio not set up, or a blip: the row shows only the add button
			() => live && setApps([]),
		);
		return () => {
			live = false;
		};
	}, [settingsOpen]);
	return apps;
}

/** The main agent in one row with how it stands, and the viewer's other agents small under it. */
function Agents({ data }: { data: SidebarData }) {
	const viewer = data.me.person.id;
	const pick = sidebarMainAgent(viewer);
	const navigate = useNavigate();
	const picked = usePref(pick);
	const main = mainAgent(data.agents, viewer, picked);
	const helpers = helperAgents(data.agents, viewer, main);
	if (!main)
		// the agents didn't load: still a way to the viewer's own
		return (
			<Link
				to="/agent"
				className={`self-center rounded-[10px] px-3 py-2 text-dim-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`}
			>
				Your agent
			</Link>
		);
	const now = standing(main, data);
	return (
		// one row for the main agent, so the chats below get the room (5 Dec live test)
		<section aria-label="Agents" className="relative flex flex-col gap-2">
			<Link
				{...agentChat(main, data.chats)}
				aria-label={`Chat with ${main.name}, ${now.label}`}
				className={`flex items-center gap-3 rounded-[14px] px-1.5 py-1 transition-[background-color] duration-140 ease-finish hover:bg-state-hover ${focusRing}`}
			>
				<AgentAvatar
					character={avatarFor(main)}
					state={now.state}
					size={44}
					className="flex-none drop-shadow-character"
				/>
				<span className="flex min-w-0 flex-col">
					<span className="truncate font-semibold text-[15px] text-foreground tracking-[-0.01em]">
						{main.name}
					</span>
					<span className="truncate text-meta text-muted-foreground">
						{now.label}
					</span>
				</span>
			</Link>
			{helpers.length ? (
				<ul className="m-0 flex list-none flex-wrap gap-1 px-1 py-0">
					{helpers.map((h) => {
						const s = standing(h, data);
						return (
							<li key={h.id}>
								<button
									type="button"
									onClick={() => {
										// it becomes the main agent, and its chat opens
										writePref(pick, h.id);
										void navigate(agentChat(h, data.chats));
									}}
									aria-label={`Chat with ${h.name}, ${s.label}`}
									title={`${h.name} · ${s.label}`}
									className={`lift-icon grid size-9 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 ${focusRing}`}
								>
									<AgentAvatar
										character={avatarFor(h)}
										state={s.state}
										size={30}
										className="drop-shadow-character"
									/>
								</button>
							</li>
						);
					})}
				</ul>
			) : null}
		</section>
	);
}

/** Connected apps as plain logos, each opening Settings → tools on itself, and a way to connect more. */
function Apps({
	apps,
	onApps,
}: {
	apps: ToolApp[] | null;
	onApps: () => void;
}) {
	// the row's height, held while the apps load, so nothing below it moves when they arrive
	if (!apps) return <div aria-hidden="true" className="h-8 flex-none" />;
	const tile = `lift-icon grid size-8 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-muted-foreground ${focusRing}`;
	return (
		<ul className="relative m-0 flex list-none flex-wrap gap-1 px-1 py-0">
			{apps.map((a) => (
				<li key={a.slug}>
					<Tooltip>
						<TooltipTrigger
							render={
								<Link
									to="."
									search={(prev) => ({
										...prev,
										settings: "tools",
										app: a.slug,
									})}
									aria-label={`${a.name}, connected`}
									className={tile}
								/>
							}
						>
							{a.logo ? (
								<img src={a.logo} alt="" className="size-5 object-contain" />
							) : (
								<span
									aria-hidden="true"
									className="grid size-6 place-items-center rounded-full bg-glass-on font-semibold text-foreground text-meta"
								>
									{a.name[0]}
								</span>
							)}
						</TooltipTrigger>
						{/* the shelf lists connected apps only (connectedApps) */}
						<TooltipContent side="bottom">{a.name} · Connected</TooltipContent>
					</Tooltip>
				</li>
			))}
			<li>
				<button
					type="button"
					onClick={onApps}
					aria-label="Connect an app"
					title="Connect an app"
					className={tile}
				>
					<Icon name="plus" size={18} strokeWidth={1.5} />
				</button>
			</li>
		</ul>
	);
}

/** A section with an icon heading, its count and a chevron; items hang off a branch line. */
function SidebarSection({
	section,
	viewer,
}: {
	section: Section;
	viewer: string;
}) {
	const id = useId();
	const pref = sidebarGroupOpen(section.key, viewer);
	const open = usePref(pref);
	const n = section.items.length;
	return (
		<div>
			<button
				type="button"
				aria-expanded={open}
				aria-controls={open ? id : undefined}
				onClick={() => writePref(pref, !open)}
				className={`flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-[10px] border-0 bg-transparent px-2 text-left font-medium text-body text-foreground transition-[background-color] duration-140 ease-finish hover:bg-state-hover ${focusRing}`}
			>
				<span className="text-muted-foreground">
					<SectionGlyph icon={section.icon} />
				</span>
				{section.label}
				<span className="ml-auto" />
				<Icon
					name="chevron-right"
					size={14}
					strokeWidth={1.5}
					className={`flex-none text-faint-foreground transition-transform duration-140 ease-finish ${open ? "rotate-90" : ""}`}
				/>
			</button>
			{open ? (
				<ul
					id={id}
					className="m-0 list-none fade-in-0 animate-in p-0 duration-120 ease-finish"
				>
					{section.items.map((item, i) => (
						<li key={item.key}>
							<Link
								to={item.to}
								params={item.params}
								className={`relative ml-7 flex h-[34px] items-center gap-2.5 rounded-[10px] px-2 text-body text-dim-foreground transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground data-[status=active]:text-foreground ${focusRing}`}
							>
								{/* the branch: a curve from the line into this row, and the line on to the next */}
								<span
									aria-hidden="true"
									className="-left-3 -top-1.5 absolute h-[23px] w-2.5 rounded-bl-lg border-branch border-b border-l"
								/>
								{i < n - 1 ? (
									<span
										aria-hidden="true"
										className="-left-3 absolute top-3 bottom-0 border-branch border-l"
									/>
								) : null}
								{/* waiting on you reads in gold, not as a dot or count (ORY-319) */}
								<span
									className={`min-w-0 truncate ${item.needsYou ? "font-semibold text-gold-text" : ""}`}
								>
									{item.label}
									{item.needsYou ? (
										<span className="sr-only">, needs you</span>
									) : null}
								</span>
							</Link>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

/** How many recent chats the sidebar lists; the chats page has the rest. */
const RECENT = 8;

/**
 * Your recent chats, newest first, each renamed, pinned or archived from its ⋯ menu as on the chats
 * page; Your chats has the rest, search and the archived ones. None yet: the section isn't there.
 */
function RecentChats({
	chats,
	viewer,
}: {
	chats: Conversation[];
	viewer: string;
}) {
	const id = useId();
	const pref = sidebarGroupOpen("recent", viewer);
	const open = usePref(pref);
	const actions = useChatActions();
	const timeFormat = usePref(clock);
	const recent = recentChats(chats, RECENT);
	const tags = titleTags(recent, (iso) => formatTime(iso, timeFormat));
	if (!recent.length) return null;
	return (
		<div>
			<button
				type="button"
				aria-expanded={open}
				aria-controls={open ? id : undefined}
				onClick={() => writePref(pref, !open)}
				className={`flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-[10px] g2 border-0 bg-transparent px-2 text-left font-medium text-body text-foreground transition-[background-color] duration-140 ease-finish hover:bg-state-hover ${focusRing}`}
			>
				<span className="text-muted-foreground">
					<SectionGlyph icon="chat" />
				</span>
				Recent chats
				<span className="ml-auto" />
				<Icon
					name="chevron-right"
					size={14}
					strokeWidth={1.5}
					className={`flex-none text-faint-foreground transition-transform duration-140 ease-finish ${open ? "rotate-90" : ""}`}
				/>
			</button>
			{open ? (
				<ul
					id={id}
					className="m-0 flex list-none fade-in-0 animate-in flex-col gap-px p-0 duration-120 ease-finish"
				>
					{recent.map((c) => (
						<li
							key={c.id}
							className="group/chat relative flex h-[34px] items-center rounded-[10px] g2 transition-[background-color] duration-140 ease-finish hover:bg-state-hover has-[[data-status=active]]:bg-state-selected"
						>
							{actions.renaming === c.id ? (
								<TitleField
									inputRef={actions.field}
									title={c.title}
									label="Chat title"
									onDone={(t) => void actions.rename(c, t)}
									className="mx-1 h-8 flex-1"
								/>
							) : (
								<Link
									to="/agent/$conversationId"
									params={{ conversationId: c.id }}
									className={`flex h-full min-w-0 flex-1 items-center gap-2 rounded-[10px] pr-8 pl-9 text-body text-dim-foreground no-underline data-[status=active]:text-foreground ${focusRing}`}
								>
									<span className="min-w-0 truncate">
										{chatName(
											actions.saving?.id === c.id
												? actions.saving.title
												: c.title,
										)}
									</span>
									{tags.has(c.id) ? (
										<span className="flex-none text-[12.5px] text-faint-foreground">
											{tags.get(c.id)}
										</span>
									) : null}
									{c.pinned ? (
										<Icon
											name="pin"
											size={12}
											aria-label="pinned"
											className="flex-none text-faint-foreground"
										/>
									) : null}
								</Link>
							)}
							{actions.renaming === c.id ? null : (
								<ChatMenu
									chat={c}
									field={actions.field}
									onRename={() => actions.setRenaming(c.id)}
									onPin={() => void actions.change(c, { pinned: !c.pinned })}
									onArchive={() => actions.setArchiving(c)}
									// quiet until the row is pointed at or reached by keyboard
									className="absolute right-0.5 opacity-0 group-hover/chat:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100"
								/>
							)}
						</li>
					))}
					<li>
						<Link
							to="/agent/chats"
							className={`flex h-[30px] items-center gap-1 rounded-[10px] pl-9 text-[12.5px] text-faint-foreground no-underline hover:text-foreground ${focusRing}`}
						>
							Your chats
							<Icon name="chevron-right" size={13} />
						</Link>
					</li>
				</ul>
			) : null}
			<ArchiveDialog
				chat={actions.archiving}
				onClose={() => actions.setArchiving(null)}
			/>
		</div>
	);
}

const quickRow = `flex h-9 flex-none cursor-pointer items-center gap-2.5 rounded-[10px] g2 border-0 bg-transparent px-2 text-left text-[13.5px] text-muted-foreground no-underline transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground ${focusRing}`;

/** The full sidebar (296px): logo, the view switch, new chat and search, agents, apps, sections, account. */
export function Sidebar({
	data,
	onApps,
	settingsOpen,
	account,
	onJump,
	onCollapse,
}: { data: SidebarData } & Actions) {
	const viewer = data.me.person.id;
	const viewPref = sidebarView(viewer);
	const switchView = useSwitchView(data.me);
	const view = usePref(viewPref);
	const apps = useConnectedApps(settingsOpen);
	const sectionsId = useId();
	// the Team view is its own sidebar (ORY-238): spaces, rooms and DMs
	if (view === "team")
		return (
			<TeamSidebar
				data={data}
				onJump={onJump}
				onCollapse={onCollapse}
				account={account}
			/>
		);
	const sections = sidebarSections(view, {
		teams: data.me.teams,
		chats: data.chats,
		pending: data.pending,
		needs: data.needs,
	});
	return (
		<nav
			aria-label="Sidebar"
			className="surface-sidebar relative flex h-full w-[296px] flex-none flex-col gap-6 overflow-clip px-3.5 pt-4 pb-3.5 text-body text-foreground tabular-nums"
		>
			{/* in the Mac app, the strip beside the window's buttons that drags the window */}
			<span
				aria-hidden="true"
				className="mac-drag absolute inset-x-0 top-0 hidden h-11 mac-app:block"
			/>
			{/* a soft light at the top, as if the sidebar were lit from above */}
			<span
				aria-hidden="true"
				className="-top-[180px] -inset-x-[60px] pointer-events-none absolute h-[360px] [background:var(--sidebar-glow)]"
			/>
			{/* as the artboard: the mark and the name, nothing else; the places live in the account menu */}
			<div className="-mb-1.5 relative flex items-center">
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
				<CollapseButton onCollapse={onCollapse} />
			</div>
			<ViewSwitch
				me={data.me}
				view={view}
				onView={switchView}
				controls={sectionsId}
				teamDot={teamNeedsYou(data.needs)}
			/>
			{/* a new chat and search, one click from any page, as the Team view's Jump */}
			<div className="-mt-3 relative flex flex-col gap-0.5">
				<Link to="/agent" className={quickRow}>
					<Icon name="pencil" size={16} strokeWidth={1.5} />
					New chat
				</Link>
				<button type="button" onClick={onJump} className={quickRow}>
					<Icon name="search" size={16} strokeWidth={1.5} />
					<span className="min-w-0 flex-1 truncate">{SEARCH_LABEL}</span>
					<kbd className="font-sans text-[11.5px] text-faint-foreground">
						{shortcutLabel("k")}
					</kbd>
				</button>
			</div>
			<Agents data={data} />
			<span aria-hidden="true" className="hairline-fade -my-2 relative mx-5" />
			<Apps apps={apps} onApps={onApps} />
			<span aria-hidden="true" className="hairline-fade -my-2 relative mx-5" />
			{/* the sections scroll when there are many teams; teammates and the account stay */}
			<div
				id={sectionsId}
				className="-mx-1 relative flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-1"
			>
				{view === "personal" ? (
					<RecentChats chats={data.chats} viewer={viewer} />
				) : null}
				{sections.map((s) => (
					<SidebarSection key={s.key} section={s} viewer={viewer} />
				))}
			</div>
			<div className="relative flex flex-col gap-4">{account}</div>
		</nav>
	);
}

/**
 * The sidebar as a 76px strip, while the panel is wide or the viewer collapsed it (⌘B): the logo,
 * a way back to the full sidebar, the agents smaller, the sections as icons, the account.
 */
export function SidebarStrip({
	data,
	onExpand,
	onJump,
	account,
}: {
	data: SidebarData;
	onExpand: () => void;
	onJump: () => void;
	account: ReactNode;
}) {
	const viewer = data.me.person.id;
	const view = usePref(sidebarView(viewer));
	const pick = sidebarMainAgent(viewer);
	const navigate = useNavigate();
	const picked = usePref(pick);
	const main = mainAgent(data.agents, viewer, picked);
	const helpers = helperAgents(data.agents, viewer, main);
	const sections = sidebarSections(view, {
		teams: data.me.teams,
		chats: data.chats,
		pending: data.pending,
		needs: data.needs,
	});
	const square = `grid size-8 flex-none cursor-pointer place-items-center rounded-[10px] border-0 bg-transparent p-0 text-muted-foreground hover:bg-state-hover hover:text-foreground ${focusRing}`;
	const now = main ? standing(main, data) : null;
	if (view === "team")
		return (
			<TeamStrip
				data={data}
				onJump={onJump}
				onExpand={onExpand}
				account={account}
			/>
		);
	return (
		<nav
			aria-label="Sidebar"
			className="surface-sidebar relative flex h-full w-[76px] flex-none flex-col items-center gap-5 overflow-y-auto overflow-x-hidden px-2 pt-4 pb-3.5 text-foreground"
		>
			{/* in the Mac app, the strip beside the window's buttons that drags the window */}
			<span
				aria-hidden="true"
				className="mac-drag absolute inset-x-0 top-0 hidden h-11 mac-app:block"
			/>
			<Link
				to="/"
				aria-label="oryxa, Home"
				className={`grid h-7 place-items-center rounded-[8px] text-foreground ${focusRing}`}
			>
				<OrbitMark size={22} />
			</Link>
			<Tooltip>
				<TooltipTrigger
					render={
						<button
							type="button"
							onClick={onExpand}
							aria-label="Show the full sidebar"
							className={square}
						/>
					}
				>
					<Icon name="sidebar" size={18} strokeWidth={1.5} />
				</TooltipTrigger>
				<TooltipContent side="right">
					Show the full sidebar
					<span className="ml-2 text-muted-foreground">
						{shortcutLabel("b")}
					</span>
				</TooltipContent>
			</Tooltip>
			<div className="-mt-3 flex flex-col items-center gap-1">
				<Tooltip>
					<TooltipTrigger
						render={
							<Link to="/agent" aria-label="New chat" className={square} />
						}
					>
						<Icon name="pencil" size={18} strokeWidth={1.5} />
					</TooltipTrigger>
					<TooltipContent side="right">New chat</TooltipContent>
				</Tooltip>
				<Tooltip>
					<TooltipTrigger
						render={
							<button
								type="button"
								onClick={onJump}
								aria-label={SEARCH_LABEL}
								className={square}
							/>
						}
					>
						<Icon name="search" size={18} strokeWidth={1.5} />
					</TooltipTrigger>
					<TooltipContent side="right">
						{SEARCH_LABEL}
						<span className="ml-2 text-muted-foreground">
							{shortcutLabel("k")}
						</span>
					</TooltipContent>
				</Tooltip>
			</div>
			{main && now ? (
				<div className="flex flex-col items-center gap-1.5">
					<Link
						{...agentChat(main, data.chats)}
						aria-label={`Chat with ${main.name}, ${now.label}`}
						title={`${main.name} · ${now.label}`}
						className={`rounded-full ${focusRing}`}
					>
						<AgentAvatar
							character={avatarFor(main)}
							state={now.state}
							size={48}
							className="drop-shadow-character"
						/>
					</Link>
					{helpers.map((h) => {
						const s = standing(h, data);
						return (
							<button
								key={h.id}
								type="button"
								onClick={() => {
									// it becomes the main agent, and its chat opens
									writePref(pick, h.id);
									void navigate(agentChat(h, data.chats));
								}}
								aria-label={`Chat with ${h.name}, ${s.label}`}
								title={`${h.name} · ${s.label}`}
								className={`lift-icon grid size-9 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 ${focusRing}`}
							>
								<AgentAvatar
									character={avatarFor(h)}
									state={s.state}
									size={30}
									className="drop-shadow-character"
								/>
							</button>
						);
					})}
				</div>
			) : null}
			<span aria-hidden="true" className="hairline-fade -my-2 w-10 flex-none" />
			{/* a section's icon opens the full sidebar, where its items are */}
			<div className="flex flex-col items-center gap-1">
				{sections.map((s) => (
					<Tooltip key={s.key}>
						<TooltipTrigger
							render={
								<button
									type="button"
									onClick={onExpand}
									aria-label={s.label}
									className={square}
								/>
							}
						>
							<SectionGlyph icon={s.icon} />
						</TooltipTrigger>
						<TooltipContent side="right">{s.label}</TooltipContent>
					</Tooltip>
				))}
			</div>
			<div className="mt-auto flex flex-none justify-center">{account}</div>
		</nav>
	);
}
