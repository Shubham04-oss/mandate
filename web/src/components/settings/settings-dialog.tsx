import { getRouteApi } from "@tanstack/react-router";
import { cn } from "cn";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import { AgentSection } from "#/components/settings/agent-section.tsx";
import { AiAppsSection } from "#/components/settings/ai-apps-section.tsx";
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
import { localSources } from "#/lib/local-sources.ts";

const appRoute = getRouteApi("/_app");

/** The sections that are built, each kept in the address as ?settings=<section>. */
const pages = {
	agent: AgentSection,
	"ai-apps": AiAppsSection,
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
	/** Inside the Mac app, which adds the person's own AI apps on it. */
	mac = false,
): { id: string; title: string; sections: Section[] }[] => [
	{
		id: "you",
		title: "You",
		sections: [
			{ id: "account", label: "Account", icon: "user" },
			{ id: "agent", label: "Your agent", icon: "agent" },
			{ id: "appearance", label: "Appearance", icon: "moon" },
			{ id: "notifications", label: "Notifications", icon: "mail" },
			...(mac
				? [{ id: "ai-apps", label: "AI apps", icon: "code" } as const]
				: []),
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
	// read once mounted: the Mac app's bridge never exists on the server
	const [mac, setMac] = useState(false);
	useEffect(() => setMac(localSources() !== undefined), []);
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
						{settingsGroups(me.org.name, mac).map((group) => (
							<div
								key={group.id}
								className="flex flex-col gap-0.5 max-[720px]:shrink-0 max-[720px]:flex-row"
							>
								<span className="px-2.5 pb-1.5 font-medium text-meta text-muted-foreground max-[720px]:hidden">
									{group.title}
								</span>
								{group.sections.map((item) => {
									const built = isSettingsSection(item.id);
									const current = item.id === section;
									return (
										<button
											key={item.id}
											ref={current ? openButton : undefined}
											type="button"
											disabled={!built}
											aria-current={current ? "page" : undefined}
											title={built ? undefined : "Not built yet"}
											onClick={() => {
												if (isSettingsSection(item.id)) onSection(item.id);
											}}
											className={cn(
												"tap-target relative flex h-9 shrink-0 items-center gap-3 rounded-[10px] border-0 bg-transparent px-2.5 text-left font-medium text-body text-dim-foreground outline-none transition-[background-color,color,box-shadow] duration-120 ease-finish focus-visible:ring-3 focus-visible:ring-ring/50 max-[720px]:h-8 max-[720px]:gap-2 max-[720px]:text-ui [&_svg]:text-faint-foreground",
												built
													? "cursor-pointer hover:bg-state-hover hover:text-foreground"
													: "cursor-not-allowed opacity-55 max-[720px]:hidden",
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
				<div className="min-h-0 flex-1 overflow-y-auto px-8 pt-10 pb-14 max-[720px]:px-4 max-[720px]:pt-4">
					<div className="mx-auto max-w-[640px]">{Page ? <Page /> : null}</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
