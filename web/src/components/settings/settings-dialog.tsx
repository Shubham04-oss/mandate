import { getRouteApi } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useRef } from "react";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import { AgentSection } from "#/components/settings/agent-section.tsx";
import { AppearanceSection } from "#/components/settings/appearance-section.tsx";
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
	agent: AgentSection,
	appearance: AppearanceSection,
	notifications: NotificationsSection,
	organization: OrganizationSection,
	people: PeopleSection,
	phone: PhoneSection,
	slack: SlackSection,
	teams: TeamsSection,
	tools: ToolsSection,
} satisfies Record<string, () => ReactNode>;

export type SettingsSection = keyof typeof pages;

export const isSettingsSection = (v: unknown): v is SettingsSection =>
	typeof v === "string" && Object.hasOwn(pages, v);

type Section = {
	id: SettingsSection | "account";
	label: string;
	icon: IconName;
};

// ponytail: Account needs the core; it shows the shape settings will take until it's built.
export const settingsGroups = (
	orgName: string,
): { id: string; title: string; sections: Section[] }[] => [
	{
		id: "you",
		title: "You",
		sections: [
			{ id: "account", label: "Account", icon: "user" },
			{ id: "agent", label: "Your agent", icon: "agent" },
			{ id: "appearance", label: "Appearance", icon: "moon" },
			{ id: "notifications", label: "Notifications", icon: "mail" },
		],
	},
	{
		id: "org",
		title: orgName,
		sections: [
			{ id: "organization", label: "Organization", icon: "building" },
			{ id: "people", label: "People", icon: "user" },
			{ id: "teams", label: "Teams", icon: "user" },
		],
	},
	{
		id: "connections",
		title: "Connections",
		sections: [
			{ id: "tools", label: "Tools", icon: "link" },
			{ id: "slack", label: "Slack", icon: "send" },
			{ id: "phone", label: "WhatsApp and SMS", icon: "send" },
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
	return (
		<Dialog
			open={section !== undefined}
			onOpenChange={(open) => {
				if (!open) onSection(undefined);
			}}
		>
			{/* On a phone the sections scroll sideways under the close button, which keeps the strip's
			    colour and fades it out on its left so the two never overlap. */}
			<DialogContent className="h-[min(760px,calc(100dvh-2rem))] w-[min(1080px,calc(100%-2rem))] max-w-none rounded-[28px] max-[720px]:h-dvh max-[720px]:w-full max-[720px]:max-w-full max-[720px]:rounded-none max-[720px]:border-0 max-[720px]:pb-[env(safe-area-inset-bottom)] min-[721px]:flex-row max-[720px]:[&>[data-slot=dialog-close]]:bg-background max-[720px]:[&>[data-slot=dialog-close]]:shadow-[-14px_0_10px_2px_var(--base)]">
				<nav
					aria-label="Settings"
					className="flex flex-none flex-col gap-4 bg-background px-3 pt-5 pb-3 max-[720px]:flex-row max-[720px]:items-center max-[720px]:gap-1 max-[720px]:overflow-x-auto max-[720px]:pt-3 max-[720px]:pr-14 min-[721px]:m-2 min-[721px]:mr-0 min-[721px]:w-56 min-[721px]:rim min-[721px]:rounded-card min-[721px]:px-2"
				>
					<div className="px-2.5 max-[720px]:hidden">
						<DialogTitle className="text-title">Settings</DialogTitle>
						<DialogDescription className="text-meta text-muted-foreground">
							{me.org.name}
						</DialogDescription>
					</div>
					{settingsGroups(me.org.name).map((group) => (
						<div
							key={group.id}
							className="flex flex-col gap-0.5 max-[720px]:flex-row"
						>
							<span className="px-2.5 pb-1 text-meta text-muted-foreground max-[720px]:hidden">
								{group.title}
							</span>
							{group.sections.map((item) => {
								const built = isSettingsSection(item.id);
								const current = item.id === section;
								return (
									<button
										key={item.id}
										type="button"
										disabled={!built}
										aria-current={current ? "page" : undefined}
										title={built ? undefined : "Not built yet"}
										onClick={() => {
											if (isSettingsSection(item.id)) onSection(item.id);
										}}
										className={cn(
											"tap-target relative flex h-8 shrink-0 items-center gap-2 rounded-item border-0 bg-transparent px-2.5 text-left text-soft-foreground text-ui transition-[background-color,color] duration-120 ease-finish [&_svg]:text-muted-foreground",
											built
												? "cursor-pointer hover:bg-hover hover:text-foreground"
												: "cursor-not-allowed opacity-55 max-[720px]:hidden",
											current &&
												"bg-selected text-foreground hover:bg-selected [&_svg]:text-foreground",
										)}
									>
										<Icon name={item.icon} size={18} strokeWidth={1.8} />
										{item.label}
									</button>
								);
							})}
						</div>
					))}
				</nav>
				<div className="min-h-0 flex-1 overflow-y-auto px-8 pt-8 pb-10 max-[720px]:px-4 max-[720px]:pt-4">
					<div className="mx-auto max-w-[760px]">{Page ? <Page /> : null}</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
