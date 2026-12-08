import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { plain, quietLink, rowLine } from "#/components/team/look.ts";
import { Block } from "#/components/team/team-people.tsx";
import { ApiError, type ToolApp } from "#/lib/api/index.ts";
import { appLine, appsError } from "#/lib/team-space.ts";

/** The org's apps that are on, or why they can't be shown. */
export type AppsData = { items: ToolApp[] } | { error: unknown };

/**
 * The Connected tab: the apps the team's agents and bots can use. The core turns apps on for the
 * whole org, not per team, so these are the org's, all changed in Settings › Tools.
 */
export function AppsBlock({ apps, org }: { apps: AppsData; org: string }) {
	const items = "items" in apps ? apps.items : [];
	return (
		<Block
			id="team-apps-h"
			title={`Apps in ${org}`}
			action={
				"items" in apps ? (
					<Link
						to="."
						search={(prev) => ({ ...prev, settings: "tools" as const })}
						className={quietLink}
					>
						Manage apps
					</Link>
				) : null
			}
		>
			{"error" in apps ? (
				<p
					role={
						apps.error instanceof ApiError &&
						[403, 503].includes(apps.error.status)
							? undefined
							: "alert"
					}
					className={plain}
				>
					{appsError(apps.error)}
				</p>
			) : items.length === 0 ? (
				<p className={plain}>
					No apps are on yet. Admins turn them on in Settings › Tools.
				</p>
			) : (
				<ul className="m-0 flex list-none flex-col p-0">
					{items.map((a) => (
						<li
							key={a.slug}
							className={cn(
								"flex min-h-13 flex-col justify-center py-2",
								rowLine,
							)}
						>
							<b className="block truncate font-label text-foreground text-ui">
								{a.name}
							</b>
							<small className="block text-meta text-muted-foreground">
								{appLine(a)}
							</small>
						</li>
					))}
				</ul>
			)}
		</Block>
	);
}
