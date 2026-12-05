import {
	getRouteApi,
	Link,
	useMatches,
	useNavigate,
	useRouter,
	useSearch,
} from "@tanstack/react-router";
import { type ReactElement, type ReactNode, useState } from "react";
import { toast } from "sonner";
import { ChatActivityProvider } from "#/components/agent/chat-activity.tsx";
import { ToolsPanel, useAgentPanel } from "#/components/agent/tools-panel.tsx";
import {
	CommandPalette,
	useCommandPalette,
} from "#/components/app/command-palette.tsx";
import {
	HeaderActions,
	NeedsYouAction,
} from "#/components/app/header-actions.tsx";
import { HeaderBar } from "#/components/app/header-bar.tsx";
import { HeaderSlot } from "#/components/app/header-slot.tsx";
import { useLiveRefresh } from "#/components/app/live-refresh.ts";
import { SidePanel, useSidePanel } from "#/components/app/side-panel.tsx";
import {
	type Place,
	places,
	usableAgents,
} from "#/components/app/sidebar/model.ts";
import {
	Sidebar,
	type SidebarData,
	SidebarStrip,
} from "#/components/app/sidebar/sidebar.tsx";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import {
	SettingsDialog,
	type SettingsSection,
} from "#/components/settings/settings-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { TooltipProvider } from "#/components/ui/tooltip.tsx";
import { signedOut } from "#/lib/analytics.ts";
import { type Agent, type Approval, api, type Me } from "#/lib/api/index.ts";
import { chatPageTitle } from "#/lib/conversation.ts";
import { manages } from "#/lib/people.ts";
import { sidebarCollapsed, usePref, writePref } from "#/lib/preferences.ts";
import { shortcutLabel, useShortcut } from "#/lib/shortcuts.ts";
import { signOut } from "#/lib/sign-out.ts";
import {
	chooseTheme,
	parseChoice,
	readChoice,
	themeChoices,
} from "#/lib/theme.ts";

declare module "@tanstack/react-router" {
	interface StaticDataRouteOption {
		/** The page name shown in the header. */
		title?: string;
		/** The page shows its own large title (Page), so a phone's header bar leaves it out. */
		headsItself?: boolean;
	}
}

const appRoute = getRouteApi("/_app");

/** Requests the person can decide now. Their own requests are listed too but aren't theirs to decide. */
const decidable = (pending: Approval[]) => pending.filter((a) => a.can_decide);

/** The page's title in the header; in a chat, the chat's own title and switcher take its place. */
function PageTitle({
	title,
	chat,
	slot,
}: {
	title: string | undefined;
	chat: boolean;
	slot: (node: HTMLElement | null) => void;
}) {
	if (title === undefined) return null;
	if (!chat)
		return (
			<h1 className="m-0 truncate font-label text-body text-foreground">
				{title}
			</h1>
		);
	return (
		<>
			<h1 className="sr-only">{title}</h1>
			<div ref={slot} className="flex min-w-0 max-w-full items-center" />
		</>
	);
}

/** Signs out on the core, then leaves the app; if that fails, says so and stays. */
function useSignOut() {
	const navigate = useNavigate();
	const router = useRouter();
	return () =>
		signOut({
			request: api.auth.signOut,
			leave: async () => {
				signedOut();
				await router.invalidate();
				await navigate({ to: "/sign-in" });
			},
			report: (message) => toast(message),
		});
}

function AccountItems({ me, onSettings }: { me: Me; onSettings: () => void }) {
	const signOut = useSignOut();
	return (
		<DropdownMenuGroup>
			<DropdownMenuItem onClick={onSettings}>
				<Icon name="settings" strokeWidth={1.8} />
				Settings
			</DropdownMenuItem>
			<ThemeItem />
			<DropdownMenuSeparator />
			{/* the one way out, so it reads apart from the rest */}
			<DropdownMenuItem
				variant="destructive"
				onClick={signOut}
				aria-label={`Sign out ${me.person.name}`}
			>
				<Icon name="sign-out" strokeWidth={1.8} />
				Sign out
			</DropdownMenuItem>
		</DropdownMenuGroup>
	);
}

/** The list the sidebar has no row for: every team, for owners and admins. Agents live in chats. */
function DirectoryItems({ me }: { me: Me }) {
	return (
		<DropdownMenuGroup>
			{manages(me.role) ? (
				<DropdownMenuItem render={<Link to="/teams" />}>
					<Icon name="users" strokeWidth={1.8} />
					All teams
				</DropdownMenuItem>
			) : null}
		</DropdownMenuGroup>
	);
}

/** Light, dark, or whatever the device is set to. Kept on this device only. */
function ThemeItem() {
	const [choice, setChoice] = useState(readChoice);
	const current = themeChoices.find((c) => c.value === choice)?.label;
	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger>
				<Icon name="moon" strokeWidth={1.8} />
				<span className="flex-1">Theme</span>
				<span className="text-meta text-muted-foreground">{current}</span>
			</DropdownMenuSubTrigger>
			<DropdownMenuSubContent>
				<DropdownMenuRadioGroup
					value={choice}
					onValueChange={(value) => {
						const next = parseChoice(value);
						setChoice(next);
						chooseTheme(next);
					}}
				>
					{themeChoices.map((c) => (
						<DropdownMenuRadioItem key={c.value} value={c.value} closeOnClick>
							{c.label}
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	);
}

/** A row in the phone menu, lit on its own page. */
function MenuLink({
	label,
	icon,
	count,
	link,
}: {
	label: string;
	icon: Place["icon"];
	count?: number;
	link: ReactElement;
}) {
	return (
		<DropdownMenuItem
			render={link}
			// a menu sits on the overlay, so the current place takes the translucent fill
			className="data-[status=active]:bg-state-selected data-[status=active]:text-foreground"
		>
			<Icon name={icon} strokeWidth={1.8} />
			<span className="min-w-0 flex-1 truncate">{label}</span>
			{count ? (
				<span className="ml-auto inline-grid h-[18px] min-w-[18px] place-items-center rounded-full bg-gold-soft px-[5px] font-label text-foreground text-meta tabular-nums leading-none shadow-ring-gold">
					{count}
				</span>
			) : null}
		</DropdownMenuItem>
	);
}

/**
 * Below the split width the sidebar is gone and the same places open from the header instead, so
 * the page keeps the whole width of a phone.
 */
function HeaderMenu({
	me,
	items,
	agents,
	onSearch,
	onApps,
	onSettings,
}: {
	me: Me;
	items: Place[];
	agents: Agent[];
	onSearch: () => void;
	onApps: () => void;
	onSettings: () => void;
}) {
	const teams = [...me.teams].sort((a, b) => a.name.localeCompare(b.name));
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						aria-label="Menu"
						className="h-8 gap-2 rounded-full pr-2.5 pl-1 text-foreground hover:bg-state-hover"
					/>
				}
			>
				<span
					aria-hidden="true"
					className="grid size-6 place-items-center rounded-[6px] bg-selected font-label text-foreground text-meta shadow-ring"
				>
					{me.org.name[0]}
				</span>
				<Icon
					name="menu"
					size={18}
					strokeWidth={1.8}
					className="text-muted-foreground"
				/>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" sideOffset={6} className="w-60">
				<DropdownMenuGroup>
					<DropdownMenuLabel>{me.org.name}</DropdownMenuLabel>
					{items.map((p) => (
						<MenuLink
							key={p.to}
							label={p.label}
							icon={p.icon}
							count={p.count}
							link={<Link to={p.to} activeOptions={{ exact: p.exact }} />}
						/>
					))}
					<DropdownMenuItem onClick={onSearch}>
						<Icon name="search" strokeWidth={1.8} />
						Search
					</DropdownMenuItem>
				</DropdownMenuGroup>
				{teams.length ? (
					<DropdownMenuGroup>
						<DropdownMenuLabel>Your teams</DropdownMenuLabel>
						{teams.map((t) => (
							<MenuLink
								key={t.id}
								label={t.name}
								icon="users"
								link={<Link to="/teams/$teamId" params={{ teamId: t.id }} />}
							/>
						))}
					</DropdownMenuGroup>
				) : null}
				{agents.length ? (
					<DropdownMenuGroup>
						<DropdownMenuLabel>Agents</DropdownMenuLabel>
						{agents.map((a) => (
							<MenuLink
								key={a.id}
								label={a.name}
								icon={a.kind === "team" ? "bot" : "agent"}
								// an agent opens a chat with it; agents have no page of their own
								link={<Link to="/agent" search={{ with: a.id }} />}
							/>
						))}
					</DropdownMenuGroup>
				) : null}
				<DropdownMenuSeparator />
				<DirectoryItems me={me} />
				<DropdownMenuGroup>
					<DropdownMenuItem onClick={onApps}>
						<Icon name="link" strokeWidth={1.8} />
						Apps
					</DropdownMenuItem>
				</DropdownMenuGroup>
				<AccountItems me={me} onSettings={onSettings} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * The person at the foot of the sidebar, opening their account menu: their name and org in the
 * full sidebar, their picture alone in the strip. The menu also holds the places the artboard's
 * sidebar has no row for.
 */
function AccountRow({
	me,
	strip,
	needsYou,
	onSearch,
	onSettings,
}: {
	me: Me;
	strip: boolean;
	needsYou: number;
	onSearch: () => void;
	onSettings: () => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<button
						type="button"
						aria-label={`${me.person.name}, account`}
						className={
							strip
								? "grid size-9 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 outline-none hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring/60"
								: "flex h-12 w-full cursor-pointer items-center gap-2.5 rounded-[14px] border-0 bg-transparent px-2 text-left outline-none transition-[background-color] duration-140 ease-finish hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring/60"
						}
					/>
				}
			>
				<PersonAvatar person={me.person} className="size-7 flex-none" />
				{strip ? null : (
					<>
						<span className="flex min-w-0 flex-1 flex-col leading-tight">
							<span className="truncate font-medium text-body text-foreground">
								{me.person.name}
							</span>
							<span className="truncate text-meta text-muted-foreground">
								{me.org.name}
							</span>
						</span>
						<Icon
							name="chevron-right"
							size={14}
							strokeWidth={1.5}
							className="flex-none text-faint-foreground"
						/>
					</>
				)}
			</DropdownMenuTrigger>
			<DropdownMenuContent
				side={strip ? "right" : "top"}
				align={strip ? "end" : "start"}
				sideOffset={8}
				className="w-60"
			>
				<DropdownMenuGroup>
					<DropdownMenuLabel>{me.person.email}</DropdownMenuLabel>
					{places(needsYou).map((p) => (
						<MenuLink
							key={p.to}
							label={p.label}
							icon={p.icon}
							count={p.count}
							link={<Link to={p.to} activeOptions={{ exact: p.exact }} />}
						/>
					))}
					<DropdownMenuItem onClick={onSearch}>
						<Icon name="search" strokeWidth={1.8} />
						<span className="flex-1">Search</span>
						<span className="text-meta text-muted-foreground">
							{shortcutLabel("k")}
						</span>
					</DropdownMenuItem>
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				<DirectoryItems me={me} />
				<DropdownMenuSeparator />
				<AccountItems me={me} onSettings={onSettings} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * The app frame: the sidebar (296px, or the 76px strip while the panel is wide or ⌘B folded it),
 * then the page under its header, then on a chat the agent's panel (340px, or the rest when wide).
 */
export function AppShell({ children }: { children: ReactNode }) {
	const {
		me,
		pending,
		inbox,
		asking,
		handoffs,
		agents,
		chats,
		needs,
		rooms,
		dms,
	} = appRoute.useLoaderData();
	useLiveRefresh();
	const waiting = decidable(pending);
	const needsYou = inbox?.needs_you ?? 0;
	// a chat with a team bot is headed by the bot's name, not Your agent
	const chat = useMatches({
		select: (matches) =>
			matches.find((m) => m.routeId === "/_app/agent/$conversationId")
				?.loaderData?.conversation,
	});
	const pageTitle = useMatches({
		select: (matches) =>
			[...matches].reverse().find((m) => m.staticData.title)?.staticData.title,
	});
	const headsItself = useMatches({
		select: (matches) => matches.some((m) => m.staticData.headsItself),
	});
	const title = chat
		? chatPageTitle(chat, agents)
		: headsItself
			? undefined
			: pageTitle;
	// Settings is a pop-up kept in the address (?settings=appearance), so it survives a reload and
	// Back closes it.
	const settings = useSearch({ strict: false, select: (s) => s.settings });
	const navigate = useNavigate();
	// Moving between sections replaces the entry, so Back still closes Settings in one step.
	const showSettings = (section: SettingsSection | undefined) =>
		navigate({
			to: ".",
			search: (prev) => ({ ...prev, settings: section }),
			replace: settings !== undefined && section !== undefined,
		});
	const setSettings = (open: boolean) =>
		showSettings(open ? "appearance" : undefined);
	useShortcut(",", () => setSettings(true));
	// the agent's panel sits beside a chat, or a new chat, only
	const onChat = useMatches({
		select: (matches) =>
			matches.some(
				(m) =>
					m.routeId === "/_app/agent/$conversationId" ||
					m.routeId === "/_app/agent/",
			),
	});
	// a chat puts its own title and switcher where the page title would be
	const inChat = useMatches({
		select: (matches) =>
			matches.some((m) => m.routeId === "/_app/agent/$conversationId"),
	});
	const [slot, setSlot] = useState<HTMLElement | null>(null);
	const panel = useAgentPanel();
	const sideOn = useSidePanel().side !== null;
	const panelOn = onChat && panel.open && !sideOn;
	const wide = panelOn && panel.wide;
	const collapsed = usePref(sidebarCollapsed);
	// the wide panel takes the room, so the sidebar folds to the strip without forgetting ⌘B's choice
	const strip = wide || collapsed;
	const toggleSidebar = () => {
		if (wide) panel.setWide(false);
		else writePref(sidebarCollapsed, !collapsed);
	};
	const expand = () => {
		if (wide) panel.setWide(false);
		writePref(sidebarCollapsed, false);
	};
	useShortcut("b", toggleSidebar);
	const palette = useCommandPalette();
	const data: SidebarData = {
		me,
		agents,
		pending,
		chats,
		needs,
		needsYou,
		rooms,
		dms,
	};
	const jump = () => palette.onOpenChange(true);
	const account = (
		<AccountRow
			me={me}
			strip={strip}
			needsYou={needsYou}
			onSearch={() => palette.onOpenChange(true)}
			onSettings={() => setSettings(true)}
		/>
	);

	return (
		<TooltipProvider>
			{/* exactly the window's height: the page inside scrolls, never the shell around it. Clear
			    of a notch and the home bar, which the surround colour fills. */}
			<div className="flex h-dvh overflow-hidden bg-background mac-app:bg-transparent pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-foreground">
				<div className="hidden flex-none split:flex">
					{strip ? (
						<SidebarStrip
							data={data}
							onExpand={expand}
							onJump={jump}
							account={account}
						/>
					) : (
						<Sidebar
							data={data}
							onApps={() => showSettings("tools")}
							settingsOpen={settings !== undefined}
							account={account}
							onJump={jump}
							onCollapse={toggleSidebar}
						/>
					)}
				</div>

				<div className="surface-main flex min-h-0 min-w-0 flex-1 flex-col">
					<HeaderBar
						// every page heads itself (components/app/page.tsx), as Home and chats do
						bare
						menu={
							<HeaderMenu
								me={me}
								items={places(needsYou)}
								agents={usableAgents(agents, me.person.id)}
								onSearch={() => palette.onOpenChange(true)}
								onApps={() => showSettings("tools")}
								onSettings={() => setSettings(true)}
							/>
						}
						actions={
							<>
								{/* the sidebar carries Needs you from the split up; phones keep the tray here */}
								<HeaderActions>
									<NeedsYouAction
										waiting={waiting}
										requests={asking}
										handoffs={handoffs}
									/>
								</HeaderActions>
								<PersonAvatar person={me.person} className="size-7" />
							</>
						}
					>
						<PageTitle title={title} chat={inChat} slot={setSlot} />
					</HeaderBar>
					<main className="relative flex min-h-0 min-w-0 flex-1 pb-[env(safe-area-inset-bottom)]">
						<ChatActivityProvider>
							<HeaderSlot.Provider value={slot}>
								<div
									// a phone has no panel beside the chat, so the chat keeps the width there;
									// the side panel, though, takes a phone's screen until it's closed
									className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto ${wide ? "split:w-[460px] split:flex-none" : ""} ${sideOn ? "max-split:hidden" : ""}`}
								>
									{children}
								</div>
								{/* Needs you and Activity take the right panel's place, beside any page */}
								{sideOn ? (
									// narrower on a laptop, so the page beside it keeps the room
									<div className="flex min-h-0 flex-1 split:w-[300px] split:flex-none min-[1440px]:w-[340px]">
										<SidePanel me={me.person.id} />
									</div>
								) : panelOn ? (
									<div
										className={`hidden min-h-0 split:flex ${wide ? "min-w-0 flex-1" : "w-[340px] flex-none"}`}
									>
										<ToolsPanel
											wide={panel.wide}
											onWide={panel.setWide}
											onClose={panel.toggle}
										/>
									</div>
								) : null}
							</HeaderSlot.Provider>
						</ChatActivityProvider>
					</main>
				</div>
			</div>
			<SettingsDialog section={settings} onSection={showSettings} />
			<CommandPalette {...palette} viewer={me} />
		</TooltipProvider>
	);
}
