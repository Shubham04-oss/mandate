import { getRouteApi } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useRef } from "react";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import { AccountSection } from "#/components/settings/account-section.tsx";
import { AgentSection } from "#/components/settings/agent-section.tsx";
import { AppearanceSection } from "#/components/settings/appearance-section.tsx";
import { AuditSection } from "#/components/settings/audit-section.tsx";
import { NotificationsSection } from "#/components/settings/notifications-section.tsx";
import { OrganizationSection } from "#/components/settings/organization-section.tsx";
import { PeopleSection } from "#/components/settings/people-section.tsx";
import { PhoneSection } from "#/components/settings/phone-section.tsx";
import { SlackSection } from "#/components/settings/slack-section.tsx";
import { TeamsSection } from "#/components/settings/teams-section.tsx";
import { ToolsSection } from "#/components/settings/tools-section.tsx";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "#/components/ui/dialog.tsx";

const appRoute = getRouteApi("/_app");

/** The sections that are built, each kept in the address as ?settings=<section>. */
const pages = {
	account: AccountSection,
	agent: AgentSection,
	appearance: AppearanceSection,
	audit: AuditSection,
	notifications: NotificationsSection,
	organization: OrganizationSection,
	people: PeopleSection,
	phone: PhoneSection,
	slack: SlackSection,
	teams: TeamsSection,
	tools: ToolsSection,
} satisfies Record<string, () => ReactNode>;

export type SettingsSection = keyof typeof pages;

/** Pages with a scene banner fill the whole pane; the banner runs edge to edge above the centred column. */
const fullBleed: ReadonlySet<SettingsSection> = new Set([
	"account",
	"notifications",
]);

export const isSettingsSection = (v: unknown): v is SettingsSection =>
	typeof v === "string" && Object.hasOwn(pages, v);

type Section = {
	id: SettingsSection;
	label: string;
	icon: IconName;
};

export const settingsGroups = (
	orgName: string,
): { id: string; title: string; sections: Section[] }[] => [
	{
		id: "you",
		title: "You",
		sections: [
			{ id: "account", label: "Account", icon: "user" },
			{ id: "agent", label: "Your agent", icon: "agent" },
			{ id: "appearance", label: "Display", icon: "laptop" },
			{ id: "notifications", label: "Notifications", icon: "mail" },
		],
	},
	{
		id: "org",
		title: orgName,
		sections: [
			{ id: "organization", label: "Organization", icon: "building" },
			{ id: "people", label: "People", icon: "user" },
			{ id: "teams", label: "Teams", icon: "users" },
			{ id: "audit", label: "Audit log", icon: "list" },
		],
	},
	{
		id: "connections",
		title: "Connections",
		sections: [
			{ id: "tools", label: "Tools", icon: "link" },
			{ id: "slack", label: "Slack", icon: "hash" },
			{ id: "phone", label: "WhatsApp and SMS", icon: "chat" },
		],
	},
];

/** Settings open over the app rather than as a page, so the person keeps their place. */
export function SettingsDialog({
	section,
	onSection,
}: {
	/** The open section; none means closed. */
	section: SettingsSection | undefined;
	onSection: (section: SettingsSection | undefined) => void;
}) {
	const { me } = appRoute.useLoaderData();
	// the last page stays while the dialog fades out, so it doesn't empty mid-animation
	const shown = useRef(section);
	if (section) shown.current = section;
	const Page = shown.current ? pages[shown.current] : null;
	const openButton = useRef<HTMLButtonElement>(null);
	return (
		<Dialog
			open={section !== undefined}
			onOpenChange={(open) => {
				if (!open) onSection(undefined);
			}}
		>
			<DialogContent
				// Focus starts on the open section, first centred in a phone's strip: one opened from
				// elsewhere (Apps opens Tools) may sit past its edge, and the popup is still zooming in.
				initialFocus={() => {
					openButton.current?.scrollIntoView({
						block: "nearest",
						inline: "center",
					});
					return openButton.current ?? true;
				}}
				className="h-[min(720px,calc(100dvh-2rem))] w-[min(1060px,calc(100%-2rem))] max-w-none rounded-window bg-canvas max-[720px]:h-dvh max-[720px]:w-full max-[720px]:max-w-full max-[720px]:rounded-none max-[720px]:border-0 max-[720px]:pb-[env(safe-area-inset-bottom)] min-[721px]:flex-row"
			>
				{/* On a phone the sections scroll sideways in a strip that ends short of the close button,
				    so the button sits on the band's own colour and never covers a section. The nav is
				    flat, set off by one hairline (the owner asked for no glow here). */}
				<nav
					aria-label="Settings"
					className="flex flex-none flex-col gap-[22px] bg-[color-mix(in_srgb,var(--foreground)_2.5%,transparent)] px-3 pt-[22px] pb-3 max-[720px]:pt-3 max-[720px]:pr-14 max-[720px]:shadow-[inset_0_-0.5px_0_var(--hair)] min-[721px]:w-60 min-[721px]:shadow-[inset_-0.5px_0_0_var(--hair)]"
				>
					<div className="px-2.5 max-[720px]:hidden">
						<DialogTitle className="m-0 text-title">Settings</DialogTitle>
						<DialogDescription className="text-meta text-muted-foreground">
							{me.org.name}
						</DialogDescription>
					</div>
					<div className="flex flex-col gap-[22px] max-[720px]:flex-row max-[720px]:items-center max-[720px]:gap-1 max-[720px]:overflow-x-auto">
						{settingsGroups(me.org.name).map((group) => (
							<div
								key={group.id}
								className="flex flex-col gap-0.5 max-[720px]:shrink-0 max-[720px]:flex-row"
							>
								<span className="px-2.5 pb-1.5 font-medium text-meta text-muted-foreground max-[720px]:hidden">
									{group.title}
								</span>
								{group.sections.map((item) => {
									const current = item.id === section;
									return (
										<button
											key={item.id}
											ref={current ? openButton : undefined}
											type="button"
											aria-current={current ? "page" : undefined}
											onClick={() => onSection(item.id)}
											className={cn(
												"tap-target relative flex h-9 shrink-0 items-center gap-3 rounded-[10px] border-0 bg-transparent px-2.5 text-left font-medium text-body text-dim-foreground outline-none transition-[background-color,color,box-shadow] duration-120 ease-finish focus-visible:ring-3 focus-visible:ring-ring/50 max-[720px]:h-8 max-[720px]:gap-2 max-[720px]:text-ui [&_svg]:text-faint-foreground",
												"cursor-pointer hover:bg-state-hover hover:text-foreground",
												current &&
													"bg-state-selected text-foreground shadow-hair hover:bg-state-selected [&_svg]:text-foreground",
											)}
										>
											<Icon name={item.icon} size={18} strokeWidth={1.8} />
											{item.label}
										</button>
									);
								})}
							</div>
						))}
					</div>
				</nav>
				{shown.current && fullBleed.has(shown.current) ? (
					<div className="min-h-0 flex-1 overflow-y-auto">
						{Page ? <Page /> : null}
					</div>
				) : (
					<div className="min-h-0 flex-1 overflow-y-auto px-8 pt-10 pb-14 max-[720px]:px-4 max-[720px]:pt-4">
						<div className="mx-auto max-w-[640px]">
							{Page ? <Page /> : null}
						</div>
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
