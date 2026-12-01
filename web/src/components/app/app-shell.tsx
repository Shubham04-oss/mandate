import {
	getRouteApi,
	Link,
	useMatches,
	useNavigate,
	useParams,
	useRouter,
	useSearch,
} from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import {
	ActivityView,
	type ChatActivity,
	ChatActivityContext,
} from "#/components/agent/chat-activity.tsx";
import {
	AgentPanel,
	PanelTabs,
	useBrowserSessions,
} from "#/components/agent/panels.tsx";
import {
	CommandPalette,
	useCommandPalette,
} from "#/components/app/command-palette.tsx";
import {
	HeaderActions,
	NeedsYouAction,
} from "#/components/app/header-actions.tsx";
import { HeaderSlot } from "#/components/app/header-slot.tsx";
import { useLiveRefresh } from "#/components/app/live-refresh.ts";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import { OrbitMark, Wordmark } from "#/components/brand/logo.tsx";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import { AppLogo } from "#/components/settings/apps-section.tsx";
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
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "#/components/ui/tooltip.tsx";
import { agentLabel, ownAgent } from "#/lib/agent-name.ts";
import { signedOut } from "#/lib/analytics.ts";
import {
	type Agent,
	type Approval,
	api,
	type Me,
	type Person,
	type ToolApp,
} from "#/lib/api/index.ts";
import {
	browserIds,
	frontTab,
	openBrowser,
	type Panel,
	type PanelSearch,
	readPanelSearch,
	togglePanel,
} from "#/lib/panels.ts";
import { manages } from "#/lib/people.ts";
import {
	agentSidebarExpanded,
	sidebarExpanded,
	sidebarGroupOpen,
	toolsExpanded,
	usePref,
	writePref,
} from "#/lib/preferences.ts";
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
	}
}

const appRoute = getRouteApi("/_app");

type RailItem = {
	label: string;
	icon: IconName;
	to?:
		| "/"
		| "/needs-you"
		| "/agent/chats"
		| "/activity"
		| "/agent"
		| "/teams"
		| "/teams/$teamId";
	/** The team a team page opens. */
	params?: { teamId: string };
	/** Lit only while the address carries it, so a bot isn't marked as its team's page. */
	hash?: string;
	/** Lit only on this address itself, not on the pages under it. */
	exact?: boolean;
	/** A letter tile in place of the icon, so teams tell apart while the rail is narrow. */
	initial?: string;
	count?: number;
	onClick?: () => void;
	/** Shown in the tooltip, so the shortcut can be found. */
	shortcut?: string;
	disabled?: boolean;
	/** An app's own logo in place of the icon (a connected app in the right rail). */
	logo?: { slug: string; name: string };
	/** Mirrors the icon, for the right rail's toggle. */
	flip?: boolean;
	/** A button that's on, marked as the current place is. */
	active?: boolean;
	/** What the tooltip says instead of the label, e.g. why it's off. */
	hint?: string;
};

/** A page in the menu; every one is a link. */
type Place = RailItem & { to: NonNullable<RailItem["to"]> };

/**
 * The places at the top of the sidebar. Needs you is the only count: the asks the person can
 * decide, the questions waiting on them and the browsers handed to them, as its You tab lists them.
 */
export const places = (
	waiting: number,
	asked: number,
	handed: number,
): Place[] => [
	{ label: "Home", icon: "home", to: "/", exact: true },
	{
		label: "Needs you",
		icon: "shield-check",
		to: "/needs-you",
		count: waiting + asked + handed,
	},
	{ label: "Chats", icon: "chat", to: "/agent/chats" },
	{ label: "Activity", icon: "activity", to: "/activity" },
];

/** Your teams: the ones the viewer is in, by name; owners and admins also get All teams. */
export function teamPlaces(me: Pick<Me, "teams" | "role">): Place[] {
	const mine = [...me.teams]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map(
			(t): Place => ({
				label: t.name,
				icon: "users",
				to: "/teams/$teamId",
				params: { teamId: t.id },
				initial: t.name[0]?.toUpperCase(),
			}),
		);
	return manages(me.role)
		? [
				...mine,
				{ label: "All teams", icon: "users", to: "/teams", exact: true },
			]
		: mine;
}

/**
 * Agents: the viewer's own by name (or "Your agent" until the list loads), then the team bots the
 * core lets them use, each opening its team's page.
 */
export function agentPlaces(agents: Agent[], viewer: string): Place[] {
	const own = ownAgent(agents, viewer);
	const bots = agents.flatMap((a): Place[] =>
		a.kind === "team" && a.enabled && a.owner
			? [
					{
						label: a.name,
						icon: "bot",
						to: "/teams/$teamId",
						params: { teamId: a.owner.id },
						hash: a.id,
						hint: agentLabel(a, viewer),
					},
				]
			: [],
	);
	return [
		{ label: own?.name ?? "Your agent", icon: "agent", to: "/agent" },
		...bots,
	];
}

/** A place's link, as the rail and the phone menu both render it. */
const placeLink = (item: Place) => (
	<Link
		to={item.to}
		params={item.params}
		hash={item.hash}
		activeOptions={{ exact: item.exact, includeHash: item.hash !== undefined }}
	/>
);

/** Requests the person can decide now. Their own requests are listed too but aren't theirs to decide. */
const decidable = (pending: Approval[]) => pending.filter((a) => a.can_decide);

/** Fades a label in as the rail widens; collapsed, it sits clipped and invisible past the icon. */
const railLabel = (expanded: boolean) =>
	`min-w-0 truncate transition-opacity duration-120 ease-finish ${expanded ? "opacity-100" : "opacity-0"}`;

function RailButton({
	item,
	expanded,
	side = "right",
}: {
	item: RailItem;
	expanded: boolean;
	/** Where the tooltip opens: away from the window's edge the rail sits on. */
	side?: "left" | "right";
}) {
	const label = item.count
		? `${item.label}, ${item.count} waiting`
		: item.label;
	const content = (
		<>
			<span className="relative grid size-[18px] flex-none place-items-center">
				{item.logo ? (
					<AppLogo slug={item.logo.slug} name={item.logo.name} size={18} />
				) : item.initial ? (
					<span
						aria-hidden="true"
						className="grid size-[18px] place-items-center rounded-[5px] bg-selected font-label text-[11px] text-foreground leading-none shadow-ring"
					>
						{item.initial}
					</span>
				) : (
					<Icon
						name={item.icon}
						size={18}
						strokeWidth={1.8}
						// 18px exactly: the icon button would shrink it to 16 and pull it off centre
						className={`size-[18px] flex-none ${item.flip ? "-scale-x-100" : ""}`}
					/>
				)}
				{item.count && !expanded ? (
					// gold is the colour of "needs you": a solid count on the icon while narrow
					<span
						aria-hidden="true"
						className="absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-gold-solid px-1 text-gold-ink text-micro tabular-nums leading-none shadow-[0_0_0_2px_var(--base)]"
					>
						{item.count}
					</span>
				) : null}
			</span>
			<span
				aria-hidden="true"
				className={`flex-1 text-left ${railLabel(expanded)}`}
			>
				{item.label}
			</span>
			{item.count ? (
				expanded ? (
					// open, a soft gold chip at the row's end
					<span
						aria-hidden="true"
						className="ml-auto inline-grid h-[18px] min-w-[18px] flex-none place-items-center rounded-full bg-gold-soft px-[5px] font-label text-foreground text-meta tabular-nums leading-none shadow-ring-gold"
					>
						{item.count}
					</span>
				) : null
			) : item.shortcut && expanded ? (
				<span
					aria-hidden="true"
					className="flex-none text-meta text-muted-foreground tabular-nums"
				>
					{item.shortcut}
				</span>
			) : null}
		</>
	);
	// The icon keeps the same spot in both widths, so nothing jumps as the rail opens.
	// The current place takes a fill and the full ink, never a heavier weight, so its label doesn't reflow.
	// px-[11px] centres the 18px icon in the 40px row while narrow.
	const look =
		"relative h-8 w-full justify-start gap-2 overflow-hidden rounded-item px-[11px] font-normal text-soft-foreground text-ui transition-[background-color,color] duration-120 ease-finish [&_svg]:text-muted-foreground hover:bg-hover active:bg-active aria-pressed:bg-selected aria-pressed:text-foreground aria-pressed:[&_svg]:text-foreground data-[status=active]:bg-selected data-[status=active]:text-foreground data-[status=active]:[&_svg]:text-foreground";

	return (
		// open, the label says it all
		<Tooltip disabled={expanded}>
			<TooltipTrigger
				render={
					item.to ? (
						<Button
							variant="ghost"
							size="icon"
							nativeButton={false}
							aria-label={label}
							className={look}
							// Home is only itself; your agent stays lit inside a conversation.
							render={placeLink({ ...item, to: item.to })}
						/>
					) : (
						<Button
							variant="ghost"
							size="icon"
							aria-label={label}
							className={look}
							disabled={item.disabled}
							aria-pressed={item.active}
							data-status={item.active ? "active" : undefined}
							onClick={item.onClick}
						/>
					)
				}
			>
				{content}
			</TooltipTrigger>
			<TooltipContent side={side}>
				{item.hint ?? item.label}
				{item.shortcut ? (
					<span className="ml-2 text-muted-foreground">{item.shortcut}</span>
				) : null}
			</TooltipContent>
		</Tooltip>
	);
}

/** A titled group of places (Your teams, Agents) that opens and closes, kept per person on this device. */
function RailGroup({
	label,
	items,
	expanded,
	open,
	onToggle,
}: {
	label: string;
	items: Place[];
	expanded: boolean;
	open: boolean;
	onToggle: () => void;
}) {
	const id = useId();
	if (items.length === 0) return null;
	// narrow, there's no title to open it by, so its icons always show
	const shown = open || !expanded;
	return (
		<>
			{expanded ? (
				<button
					type="button"
					aria-expanded={open}
					aria-controls={shown ? id : undefined}
					onClick={onToggle}
					className="mt-2 flex h-7 w-full flex-none cursor-pointer items-center gap-1 overflow-hidden rounded-item border-0 bg-transparent px-[11px] text-left text-meta text-muted-foreground transition-[background-color,color] duration-120 ease-finish hover:bg-hover hover:text-foreground"
				>
					<span className="min-w-0 truncate">{label}</span>
					<Icon
						name="chevron-right"
						size={12}
						className={`flex-none transition-transform duration-120 ease-finish ${open ? "rotate-90" : ""}`}
					/>
				</button>
			) : (
				// groups are apart by space, as the places are
				<div aria-hidden="true" className="h-3 flex-none" />
			)}
			{shown ? (
				<ul
					id={id}
					aria-label={label}
					className="m-0 flex list-none flex-col gap-0.5 p-0"
				>
					{items.map((item) => (
						<li key={`${item.to}:${item.params?.teamId ?? ""}:${item.label}`}>
							<RailButton item={item} expanded={expanded} />
						</li>
					))}
				</ul>
			) : null}
		</>
	);
}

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
	if (!chat)
		return (
			<h1 className="m-0 font-label text-body text-foreground">{title}</h1>
		);
	return (
		<>
			<h1 className="sr-only">{title}</h1>
			<div ref={slot} className="flex min-w-0 max-w-full items-center" />
		</>
	);
}

/**
 * What a right-sidebar tool does when clicked. Browser brings the agent's browser to the front,
 * adding it as a tab, and closes the tabs only when a browser is already in front; any other tool
 * opens its panel, or closes it when it's the one showing.
 */
export function railClick(
	search: PanelSearch,
	panel: Panel,
	known: string[],
): PanelSearch {
	if (panel !== "browser") return togglePanel(search, panel);
	if (search.panel === "browser" && frontTab(search)?.kind !== "document")
		return togglePanel(search, panel);
	const browser = known[0] ?? browserIds(search)[0];
	return openBrowser(search, known, browser);
}

/**
 * The right sidebar on every page, the left one's mirror: the same widths, rows and look, with the
 * agent's tools for this chat instead of places. Only one of the two is open at a time.
 */
function ToolsRail({
	open,
	onToggle,
	approvals,
	search,
	onSearch,
	activity,
	needsYou,
}: {
	open: boolean;
	onToggle: () => void;
	/** What's waiting, which names the browser an ask in this chat would act in. */
	approvals: Approval[];
	search: PanelSearch;
	/** Opens or closes a panel beside the chat. */
	onSearch: (next: PanelSearch) => void;
	/** The open chat's activity, listed while the sidebar is expanded. */
	activity: ChatActivity | null;
	/** What needs the person, at the top: it moves here from the header on these pages. */
	needsYou: ReactNode;
}) {
	const conversation = useParams({
		strict: false,
		select: (p) => p.conversationId,
	});
	// ponytail: the core has no list of a chat's browsers, so the rail knows one while an ask in
	// this chat names it (web.session.act), or a handoff link opened it as a tab.
	const known = approvals
		.filter(
			(a) =>
				a.conversation === conversation &&
				a.tool.startsWith("web.session.") &&
				typeof a.args.session === "string",
		)
		.map((a) => a.args.session as string);
	// the apps your agent can use for you, up to three, then a way to add more
	const [enabled, setEnabled] = useState<ToolApp[]>([]);
	const connected = enabled.filter((a) => a.state?.connected);
	useEffect(() => {
		// read again as the Apps panel closes, in case something was connected there
		if (search.panel === "apps") return;
		api.tools.apps().then(
			(p) => setEnabled(p.enabled),
			// Composio not set up, or a blip: the rail just shows no apps
			() => setEnabled([]),
		);
	}, [search.panel]);
	const openApps = () =>
		onSearch(search.panel === "apps" ? search : togglePanel(search, "apps"));
	const tools: (RailItem & { panel: Panel })[] = [
		{
			panel: "browser",
			label: "Browser",
			icon: "browser",
			hint: "Your agent's browser, beside the chat",
		},
		{
			panel: "apps",
			label: "Apps",
			icon: "link",
			hint: "Connected apps, and connecting more",
		},
	];
	return (
		<nav
			aria-label="Agent tools"
			className={`hidden flex-none flex-col px-1 pt-1 pb-3 transition-[width] duration-160 ease-finish split:flex ${open ? "w-56" : "w-12"}`}
		>
			{/* the header's row: what needs you, centred while narrow, at the end beside "Tools" when
			    open. Outside the clipped list below, so its tray can open over the page. */}
			<div
				className={`relative z-20 flex h-10 flex-none items-center ${open ? "justify-end pr-1" : "justify-center"}`}
			>
				<span
					aria-hidden="true"
					className={`absolute left-[11px] text-meta text-muted-foreground ${railLabel(open)}`}
				>
					Tools
				</span>
				{needsYou}
			</div>
			<div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-hidden">
				{/* groups are apart by space; only the footer has a line */}
				<div aria-hidden="true" className="h-2 flex-none" />
				{tools.map((t) => (
					<RailButton
						key={t.panel}
						expanded={open}
						side="left"
						item={{
							...t,
							active: search.panel === t.panel,
							onClick: () => onSearch(railClick(search, t.panel, known)),
						}}
					/>
				))}
				{connected.slice(0, 3).map((app) => (
					<RailButton
						key={app.slug}
						expanded={open}
						side="left"
						item={{
							label: app.name,
							icon: "link",
							logo: { slug: app.slug, name: app.name },
							hint: `${app.name} · connected`,
							onClick: openApps,
						}}
					/>
				))}
				<RailButton
					expanded={open}
					side="left"
					item={{
						label: "Connect apps",
						icon: "plus",
						hint: "Connect more apps",
						onClick: openApps,
					}}
				/>
				{open && activity ? (
					<>
						<div aria-hidden="true" className="h-2 flex-none" />
						<ActivityView
							activity={activity}
							appNames={Object.fromEntries(
								enabled.map((a) => [a.slug, a.name]),
							)}
						/>
					</>
				) : null}
				<span className="flex-1" />
				<div
					aria-hidden="true"
					className="mx-3 my-2 h-px flex-none bg-border"
				/>
				<RailButton
					expanded={open}
					side="left"
					item={{
						label: open ? "Collapse tools" : "Expand tools",
						icon: "sidebar",
						flip: true,
						onClick: onToggle,
					}}
				/>
			</div>
		</nav>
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

function AccountItems({
	person,
	onSettings,
}: {
	person: Person;
	onSettings: () => void;
}) {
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
				aria-label={`Sign out ${person.name}`}
			>
				<Icon name="sign-out" strokeWidth={1.8} />
				Sign out
			</DropdownMenuItem>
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

/**
 * Below the split width the rail is gone and the same places open from the header instead, so the
 * canvas keeps the whole width of a phone.
 */
function HeaderMenu({
	me,
	items,
	groups,
	onSearch,
	onApps,
	onSettings,
}: {
	me: Me;
	items: Place[];
	/** Your teams and Agents, each under its title. */
	groups: { label: string; items: Place[] }[];
	onSearch: () => void;
	onApps: () => void;
	onSettings: () => void;
}) {
	const row = (item: Place) => (
		<DropdownMenuItem
			key={`${item.to}:${item.params?.teamId ?? ""}:${item.label}`}
			render={placeLink(item)}
			// a menu sits on the overlay, so the current place takes the translucent fill
			className="data-[status=active]:bg-state-selected data-[status=active]:text-foreground"
		>
			<Icon name={item.icon} strokeWidth={1.8} />
			<span className="min-w-0 flex-1 truncate">{item.label}</span>
			{item.count ? (
				<span className="ml-auto inline-grid h-[18px] min-w-[18px] place-items-center rounded-full bg-gold-soft px-[5px] font-label text-foreground text-meta tabular-nums leading-none shadow-ring-gold">
					{item.count}
				</span>
			) : null}
		</DropdownMenuItem>
	);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						aria-label="Menu"
						className="h-8 gap-2 rounded-full pr-2.5 pl-1 text-foreground hover:bg-hover"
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
					{items.map(row)}
					<DropdownMenuItem onClick={onSearch}>
						<Icon name="search" strokeWidth={1.8} />
						Search
					</DropdownMenuItem>
				</DropdownMenuGroup>
				{groups.map((g) =>
					g.items.length ? (
						<DropdownMenuGroup key={g.label}>
							<DropdownMenuLabel>{g.label}</DropdownMenuLabel>
							{g.items.map(row)}
						</DropdownMenuGroup>
					) : null,
				)}
				<DropdownMenuSeparator />
				<DropdownMenuGroup>
					<DropdownMenuItem onClick={onApps}>
						<Icon name="link" strokeWidth={1.8} />
						Apps
					</DropdownMenuItem>
				</DropdownMenuGroup>
				<AccountItems person={me.person} onSettings={onSettings} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** The person's picture at the foot of the rail, opening their account menu. */
function RailAccount({
	me,
	expanded,
	onSettings,
}: {
	me: Me;
	expanded: boolean;
	onSettings: () => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<button
						type="button"
						aria-label={`${me.person.name}, account`}
						className="flex h-8 w-full flex-none cursor-pointer items-center gap-2 overflow-hidden rounded-item border-0 bg-transparent py-0 pr-3 pl-2 text-foreground text-ui transition-[background-color] duration-120 ease-finish hover:bg-hover active:bg-active"
					/>
				}
			>
				<PersonAvatar person={me.person} className="size-6 flex-none" />
				<span aria-hidden="true" className={`text-left ${railLabel(expanded)}`}>
					{me.person.name}
				</span>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				side="right"
				align="end"
				sideOffset={8}
				className="w-60"
			>
				<DropdownMenuGroup>
					<DropdownMenuLabel>{me.person.email}</DropdownMenuLabel>
				</DropdownMenuGroup>
				<AccountItems person={me.person} onSettings={onSettings} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

// The app frame: a rail (narrow, or widened with labels) and a header on the surround colour, the canvas below them.
// The header is as tall as the rail is wide, so the frame reads evenly on both sides.
export function AppShell({ children }: { children: ReactNode }) {
	const { me, pending, asking, handoffs, agents } = appRoute.useLoaderData();
	useLiveRefresh();
	const waiting = decidable(pending);
	const items = places(waiting.length, asking.length, handoffs.length);
	const teamsPref = sidebarGroupOpen("teams", me.person.id);
	const agentsPref = sidebarGroupOpen("agents", me.person.id);
	const teamsOpen = usePref(teamsPref);
	const agentsOpen = usePref(agentsPref);
	const groups = [
		{ label: "Your teams", items: teamPlaces(me) },
		{ label: "Agents", items: agentPlaces(agents, me.person.id) },
	];
	const title = useMatches({
		select: (matches) =>
			[...matches].reverse().find((m) => m.staticData.title)?.staticData.title,
	});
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
	const toolsOpen = usePref(toolsExpanded);
	// the agent page has a sidebar on each side; only one is ever open, so the chat keeps its room
	const route = useMatches({
		select: (matches) =>
			matches.some((m) => m.routeId.startsWith("/_app/agent"))
				? "agent"
				: matches.some((m) => m.routeId.startsWith("/_app/browser"))
					? "browser"
					: null,
	});
	const onAgent = route !== null;
	// a chat puts its own title and switcher where the page title would be
	const inChat = useMatches({
		select: (matches) =>
			matches.some((m) => m.routeId === "/_app/agent/$conversationId"),
	});
	const [slot, setSlot] = useState<HTMLElement | null>(null);
	// the open chat's activity, which it sends up for the right sidebar
	const [activity, setActivity] = useState<ChatActivity | null>(null);
	// the agent page keeps its own left sidebar setting, collapsed until opened there
	const leftPref = onAgent ? agentSidebarExpanded : sidebarExpanded;
	const expanded = usePref(leftPref);
	// never both open: settings kept from another page can't open the right over an open left
	const rightOpen = toolsOpen && !expanded;
	const search = useSearch({
		strict: false,
		select: (s) => readPanelSearch(s as Record<string, unknown>),
	});
	// a panel beside the chat: the chat moves left, both sidebars stay
	const panel = route === "agent" ? search.panel : undefined;
	const setPanel = (next: PanelSearch) =>
		route === "agent"
			? navigate({ to: ".", search: (prev) => ({ ...prev, ...next }) })
			: // any other page: the panels sit beside a chat, so they open on the agent page
				navigate({ to: "/agent", search: next });
	const browserId = useParams({ strict: false, select: (p) => p.sessionId });
	// what the right sidebar marks as open: the agent page's panel, the browser page's own browser,
	// and nothing elsewhere
	const railSearch: PanelSearch =
		route === "agent"
			? search
			: route === "browser" && browserId
				? openBrowser({}, [browserId], browserId)
				: {};
	const tabs = useBrowserSessions(
		panel === "browser" ? browserIds(search) : [],
	);
	const toggleSidebar = () => {
		writePref(leftPref, !expanded);
		if (!expanded) writePref(toolsExpanded, false);
	};
	const toggleTools = () => {
		writePref(toolsExpanded, !rightOpen);
		if (!rightOpen) writePref(leftPref, false);
	};
	useShortcut("b", toggleSidebar);
	const palette = useCommandPalette();

	return (
		<TooltipProvider>
			{/* exactly the window's height: the page inside scrolls, never the shell around it. Clear
			    of a notch and the home bar, which the surround colour fills. */}
			<div className="flex h-dvh overflow-hidden bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-foreground">
				<nav
					aria-label="Main"
					className={`hidden flex-none flex-col gap-0.5 overflow-hidden px-1 pt-1 pb-3 transition-[width] duration-160 ease-finish split:flex ${expanded ? "w-56" : "w-12"}`}
				>
					{/* the logo on the header's line: the wordmark open, the mark alone when narrow */}
					<Link
						to="/"
						aria-label="oryxa, Home"
						className="flex h-10 flex-none items-center rounded-row px-[11px] text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
					>
						{expanded ? (
							<Wordmark className="text-[19px]" />
						) : (
							<OrbitMark size={18} className="flex-none" />
						)}
					</Link>
					{/* whose workspace this is, set apart from the places by space */}
					<div className="mt-1 flex h-8 flex-none items-center gap-2 rounded-item px-2">
						<span
							aria-hidden="true"
							title={me.org.name}
							className="grid size-6 flex-none place-items-center rounded-[6px] bg-selected font-label text-foreground text-meta shadow-ring"
						>
							{me.org.name[0]}
						</span>
						<span
							aria-hidden="true"
							className={`font-label text-soft-foreground text-ui ${railLabel(expanded)}`}
						>
							{me.org.name}
						</span>
					</div>
					<div aria-hidden="true" className="h-2 flex-none" />
					{/* the places and groups scroll when there are many teams; the footer stays */}
					<div className="-mx-1 flex min-h-0 flex-1 flex-col gap-0.5 overflow-x-hidden overflow-y-auto px-1">
						{items.map((item) => (
							<RailButton key={item.label} item={item} expanded={expanded} />
						))}
						<RailButton
							expanded={expanded}
							item={{
								label: "Search",
								icon: "search",
								onClick: () => palette.onOpenChange(true),
								shortcut: shortcutLabel("k"),
							}}
						/>
						<RailGroup
							label={groups[0].label}
							items={groups[0].items}
							expanded={expanded}
							open={teamsOpen}
							onToggle={() => writePref(teamsPref, !teamsOpen)}
						/>
						<RailGroup
							label={groups[1].label}
							items={groups[1].items}
							expanded={expanded}
							open={agentsOpen}
							onToggle={() => writePref(agentsPref, !agentsOpen)}
						/>
					</div>
					{/* the tools for the app itself, apart from the places */}
					<div
						aria-hidden="true"
						className="mx-3 my-2 h-px flex-none bg-border"
					/>
					<RailButton
						expanded={expanded}
						item={{
							label: expanded ? "Collapse sidebar" : "Expand sidebar",
							icon: "sidebar",
							onClick: toggleSidebar,
							shortcut: shortcutLabel("b"),
						}}
					/>
					<RailButton
						expanded={expanded}
						item={{
							label: "Apps",
							icon: "link",
							hint: "Apps your agent can use",
							onClick: () => showSettings("tools"),
						}}
					/>
					<RailButton
						expanded={expanded}
						item={{
							label: "Settings",
							icon: "settings",
							onClick: () => setSettings(true),
							shortcut: shortcutLabel(","),
						}}
					/>
					<RailAccount
						me={me}
						expanded={expanded}
						onSettings={() => setSettings(true)}
					/>
				</nav>

				<div className="flex min-h-0 min-w-0 flex-1 flex-col">
					<header className="relative flex h-12 flex-none items-center justify-center bg-background">
						<div className="absolute top-2 left-2 split:hidden">
							<HeaderMenu
								me={me}
								items={items}
								groups={groups}
								onSearch={() => palette.onOpenChange(true)}
								onApps={() => showSettings("tools")}
								onSettings={() => setSettings(true)}
							/>
						</div>
						{panel ? (
							// the chat's title over the chat, the panel's tabs over the panel
							<div className="flex h-full w-full min-w-0 items-end pr-28 split:pl-2">
								<div className="flex h-full w-[440px] flex-none items-center justify-center">
									<PageTitle title={title} chat={inChat} slot={setSlot} />
								</div>
								{panel === "browser" ? (
									<PanelTabs
										search={search}
										sessions={tabs.sessions}
										onChange={setPanel}
									/>
								) : (
									<span className="flex h-full items-center px-3 font-label text-body text-foreground">
										Apps
									</span>
								)}
							</div>
						) : (
							<PageTitle title={title} chat={inChat} slot={setSlot} />
						)}
						<div className="absolute top-2 right-3 flex items-center gap-2">
							{/* what needs you sits at the top of the right sidebar; phones, without one, keep it here */}
							<div className="split:hidden">
								<HeaderActions>
									<NeedsYouAction
										waiting={waiting}
										requests={asking}
										handoffs={handoffs}
									/>
								</HeaderActions>
							</div>
							<PersonAvatar
								person={me.person}
								className="size-7 split:hidden"
							/>
						</div>
					</header>
					<main
						className={`relative mx-2 flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto rounded-t-[17px] bg-canvas pb-[env(safe-area-inset-bottom)] shadow-[inset_0_0_0_1px_var(--canvas-edge)] split:mx-0`}
					>
						<ChatActivityContext.Provider value={setActivity}>
							<HeaderSlot.Provider value={slot}>
								{panel ? (
									<div className="flex min-h-0 flex-1">
										<div className="flex min-h-0 w-[440px] flex-none flex-col">
											{children}
										</div>
										<AgentPanel
											search={search}
											sessions={tabs.sessions}
											reload={tabs.reload}
											onClose={() => setPanel({ panel: undefined })}
										/>
									</div>
								) : (
									children
								)}
							</HeaderSlot.Provider>
						</ChatActivityContext.Provider>
					</main>
				</div>
				{/* on every page, as the left one is: collapsed unless opened, never both open */}
				<ToolsRail
					open={rightOpen}
					onToggle={toggleTools}
					approvals={pending}
					search={railSearch}
					onSearch={setPanel}
					activity={inChat ? activity : null}
					needsYou={
						<NeedsYouAction
							waiting={waiting}
							requests={asking}
							handoffs={handoffs}
						/>
					}
				/>
			</div>
			<SettingsDialog section={settings} onSection={showSettings} />
			<CommandPalette {...palette} viewer={me} />
		</TooltipProvider>
	);
}
