import {
	getRouteApi,
	Link,
	useMatches,
	useNavigate,
	useRouter,
	useSearch,
} from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import {
	HeaderActions,
	NeedsYouAction,
} from "#/components/app/header-actions.tsx";
import { useLiveRefresh } from "#/components/app/live-refresh.ts";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import { OrbitMark, Wordmark } from "#/components/brand/logo.tsx";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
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
import { signedOut } from "#/lib/analytics.ts";
import { type Approval, api, type Me, type Person } from "#/lib/api/index.ts";
import { sidebarExpanded, usePref, writePref } from "#/lib/preferences.ts";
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
	to?: "/" | "/approvals" | "/requests" | "/pending" | "/agent" | "/activity";
	count?: number;
	onClick?: () => void;
	/** Shown in the tooltip, so the shortcut can be found. */
	shortcut?: string;
};

/** A page in the menu; every one is a link. */
type Place = RailItem & { to: NonNullable<RailItem["to"]> };

// ponytail: no Teams page yet; it joins the list when there is one.
// Each count is what needs the person there and nowhere else, so together they make the header's.
const places = (waiting: number, asked: number, handed: number): Place[] => [
	{ label: "Home", icon: "home", to: "/" },
	{
		label: "Approvals",
		icon: "shield-check",
		to: "/approvals",
		count: waiting,
	},
	{ label: "Requests", icon: "mail", to: "/requests", count: asked },
	{ label: "Pending", icon: "clock", to: "/pending", count: handed },
	{ label: "Your agent", icon: "agent", to: "/agent" },
	{ label: "Activity", icon: "activity", to: "/activity" },
];

/** Requests the person can decide now. Their own requests are listed too but aren't theirs to decide. */
const decidable = (pending: Approval[]) => pending.filter((a) => a.can_decide);

/** Fades a label in as the rail widens; collapsed, it sits clipped and invisible past the icon. */
const railLabel = (expanded: boolean) =>
	`min-w-0 truncate transition-opacity duration-200 ${expanded ? "opacity-100" : "opacity-0"}`;

function RailButton({ item, expanded }: { item: RailItem; expanded: boolean }) {
	const label = item.count
		? `${item.label}, ${item.count} waiting`
		: item.label;
	const content = (
		<>
			<Icon
				name={item.icon}
				size={18}
				strokeWidth={1.8}
				className="flex-none"
			/>
			<span
				aria-hidden="true"
				className={`flex-1 text-left ${railLabel(expanded)}`}
			>
				{item.label}
			</span>
			{item.count ? (
				<span
					aria-hidden="true"
					// gold is the colour of "needs you": a soft gold chip open, a solid dot when narrow
					className={
						expanded
							? "grid h-[18px] min-w-[18px] flex-none place-items-center rounded-full bg-gold-soft px-[5px] font-semibold text-[10.5px] text-foreground tabular-nums shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--gold-deep)_45%,transparent)]"
							: "absolute top-[3px] right-[3px] grid h-[15px] min-w-[15px] place-items-center rounded-full bg-gold-deep px-[3px] font-bold text-[#111111] text-[9px]"
					}
				>
					{item.count}
				</span>
			) : item.shortcut && expanded ? (
				<span
					aria-hidden="true"
					className="flex-none text-[11.5px] text-muted-foreground"
				>
					{item.shortcut}
				</span>
			) : null}
		</>
	);
	// The icon keeps the same spot in both widths, so nothing jumps as the rail opens.
	// The current place is marked as Settings marks its section: a raised row, its words in bold.
	const look =
		"relative h-9 w-full justify-start gap-2.5 overflow-hidden rounded-row px-[11px] font-normal text-[13px] text-soft-foreground transition-[background-color,box-shadow,color] duration-150 [&>svg]:text-muted-foreground [&>svg]:transition-colors hover:bg-hover hover:text-foreground hover:[&>svg]:text-foreground data-[status=active]:bg-raised data-[status=active]:font-semibold data-[status=active]:text-foreground data-[status=active]:shadow-raised data-[status=active]:hover:bg-raised data-[status=active]:[&>svg]:text-foreground";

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
							render={
								<Link
									to={item.to}
									// Home is only itself; Your agent stays lit inside a conversation.
									activeOptions={{ exact: item.to === "/" }}
								/>
							}
						/>
					) : (
						<Button
							variant="ghost"
							size="icon"
							aria-label={label}
							className={look}
							onClick={item.onClick}
						/>
					)
				}
			>
				{content}
			</TooltipTrigger>
			<TooltipContent side="right">
				{item.label}
				{item.shortcut ? (
					<span className="ml-2 text-muted-foreground">{item.shortcut}</span>
				) : null}
			</TooltipContent>
		</Tooltip>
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
				<span className="text-[12px] text-muted-foreground">{current}</span>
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
	onSettings,
}: {
	me: Me;
	items: Place[];
	onSettings: () => void;
}) {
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
					className="grid size-6 place-items-center rounded-[7px] bg-selected font-bold text-[11px]"
				>
					{me.org.name[0]}
				</span>
				<Icon
					name="menu"
					size={16}
					strokeWidth={1.8}
					className="text-muted-foreground"
				/>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" sideOffset={6} className="w-60">
				<DropdownMenuGroup>
					<DropdownMenuLabel>{me.org.name}</DropdownMenuLabel>
					{items.map((item) => (
						<DropdownMenuItem
							key={item.label}
							render={
								<Link
									to={item.to}
									// Home is only itself; Your agent stays lit inside a conversation.
									activeOptions={{ exact: item.to === "/" }}
								/>
							}
							className="data-[status=active]:bg-active data-[status=active]:font-semibold"
						>
							<Icon name={item.icon} strokeWidth={1.8} />
							{item.label}
							{item.count ? (
								<span className="ml-auto grid h-[18px] min-w-[18px] place-items-center rounded-full bg-foreground px-1.5 font-semibold text-[11px] text-canvas">
									{item.count}
								</span>
							) : null}
						</DropdownMenuItem>
					))}
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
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
						className="mt-1 flex h-10 w-full cursor-pointer items-center gap-2.5 overflow-hidden rounded-item border-0 bg-transparent py-0 pr-[11px] pl-[5px] text-[13px] text-foreground hover:bg-hover"
					/>
				}
			>
				<PersonAvatar person={me.person} className="size-[30px] flex-none" />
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
	const { me, pending, asking, handoffs } = appRoute.useLoaderData();
	useLiveRefresh();
	const waiting = decidable(pending);
	const items = places(waiting.length, asking.length, handoffs.length);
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
	const expanded = usePref(sidebarExpanded);
	const toggleSidebar = () => writePref(sidebarExpanded, !expanded);
	useShortcut("b", toggleSidebar);

	return (
		<TooltipProvider>
			{/* exactly the window's height: the page inside scrolls, never the shell around it. Clear
			    of a notch and the home bar, which the surround colour fills. */}
			<div className="flex h-dvh overflow-hidden bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-foreground">
				<nav
					aria-label="Main"
					className={`hidden flex-none flex-col gap-1 overflow-hidden px-1 pt-1 pb-3 transition-[width] duration-200 ease-out split:flex ${expanded ? "w-56" : "w-12"}`}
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
					{/* whose workspace this is, set apart from the places by a hairline */}
					<div className="mt-1.5 flex h-10 flex-none items-center gap-2.5 px-[7px]">
						<span
							aria-hidden="true"
							title={me.org.name}
							className="grid size-[26px] flex-none place-items-center rounded-[8px] bg-selected font-semibold text-[11.5px] shadow-[inset_0_0_0_1px_var(--border-quiet)]"
						>
							{me.org.name[0]}
						</span>
						<span
							aria-hidden="true"
							className={`font-medium text-[13px] text-soft-foreground ${railLabel(expanded)}`}
						>
							{me.org.name}
						</span>
					</div>
					<div
						aria-hidden="true"
						className="mx-[11px] my-2 h-px flex-none bg-[var(--border-quiet)]"
					/>
					{items.map((item) => (
						<RailButton key={item.label} item={item} expanded={expanded} />
					))}
					<span className="flex-1" />
					{/* the tools for the app itself, apart from the places */}
					<div
						aria-hidden="true"
						className="mx-[11px] my-2 h-px flex-none bg-[var(--border-quiet)]"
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
								onSettings={() => setSettings(true)}
							/>
						</div>
						<h1 className="m-0 font-semibold text-[15px]">{title}</h1>
						<div className="absolute top-2 right-3 flex items-center gap-2">
							<HeaderActions>
								<NeedsYouAction
									waiting={waiting}
									requests={asking}
									handoffs={handoffs}
								/>
							</HeaderActions>
							<PersonAvatar
								person={me.person}
								className="size-7 split:hidden"
							/>
						</div>
					</header>
					<main className="relative mx-2 flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto rounded-t-[17px] bg-canvas pb-[env(safe-area-inset-bottom)] shadow-[inset_0_0_0_1px_var(--canvas-edge)] split:ml-0">
						{children}
					</main>
				</div>
			</div>
			<SettingsDialog section={settings} onSection={showSettings} />
		</TooltipProvider>
	);
}
