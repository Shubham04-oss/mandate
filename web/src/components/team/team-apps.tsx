import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { plain, rowLine, smButton } from "#/components/team/look.ts";
import { Block } from "#/components/team/team-people.tsx";
import { ApiError, type ToolApp } from "#/lib/api/index.ts";
import { appLine, appsError } from "#/lib/team-space.ts";

/** The org's apps that are on, or why they can't be shown. */
export type AppsData = { items: ToolApp[] } | { error: unknown };

/**
 * The Connected tab: the apps the team's agents and bots can use. The core turns apps on for the
 * whole org, not per team, so these are the org's; each opens Settings › Tools to change.
 */
export function AppsBlock({ apps, team }: { apps: AppsData; team: string }) {
	const items = "items" in apps ? apps.items : [];
	return (
		<Block
			id="team-apps-h"
			title={`Connected to ${team}`}
			count={items.length || null}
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
								"flex min-h-[72px] items-center gap-3.5 py-2",
								rowLine,
							)}
						>
							<span className="flex min-w-0 flex-1 flex-col">
								<b className="block truncate font-medium text-[13.5px] text-[var(--tp-ink)]">
									{a.name}
								</b>
								<small className="block text-[12.5px] text-[var(--tp-task)]">
									{appLine(a)}
								</small>
							</span>
							<Link
								to="."
								search={(prev) => ({ ...prev, settings: "tools" as const })}
								aria-label={`Manage ${a.name}`}
								className={cn("g2", smButton)}
							>
								Manage
							</Link>
						</li>
					))}
				</ul>
			)}
		</Block>
	);
}
