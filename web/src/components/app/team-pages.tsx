import { Link, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	DirectoryBadge,
	NameDialog,
} from "#/components/settings/teams-section.tsx";
import { TeamBots } from "#/components/team/team-bots.tsx";
import { TeamMembers } from "#/components/team/team-members.tsx";
import {
	TeamMandates,
	TeamOverview,
	type TeamSpaceData,
	TeamTabs,
} from "#/components/team/team-space.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	ApiError,
	api,
	type Me,
	type Team,
	type TeamDetail,
} from "#/lib/api/index.ts";
import type { TeamTab } from "#/lib/team-space.ts";
import {
	approvalsLabel,
	canCreate,
	memberCount,
	viewError,
} from "#/lib/teams.ts";

/**
 * The Teams pages (ORY-178, ORY-195, ORY-204): changes to a team stay in Settings › Teams; its bots
 * change from its Bots tab and grants from its Mandates tab. The core decides what each viewer sees; these only show it.
 */

const page = "flex flex-1 flex-col items-center px-4 pt-8 pb-12";
const column = "flex w-full max-w-[640px] flex-col gap-6";
const card = "rim m-0 flex list-none flex-col rounded-window bg-raised p-0";
const empty =
	"rim m-0 rounded-window bg-raised px-4 py-3.5 text-muted-foreground text-ui";
const backLink =
	"tap-target -ml-1 flex items-center gap-1.5 self-start text-muted-foreground text-ui no-underline transition-[color] duration-120 ease-finish hover:text-foreground";

/** Every team in the org, each opening its own page. */
export function TeamsList({
	teams,
	me,
	onCreated,
}: {
	teams: Team[];
	me: Me;
	onCreated: (t: TeamDetail) => void;
}) {
	const [creating, setCreating] = useState(false);
	// The role is only a hint; once the core refuses a create, the button goes.
	const [refused, setRefused] = useState(false);
	const mayCreate = canCreate(me.role) && !refused;
	return (
		<div className={page}>
			<section aria-labelledby="teams-h" className={column}>
				<div className="flex flex-wrap items-center gap-2">
					<h2 id="teams-h" className="m-0 text-title">
						Teams
					</h2>
					<span className="text-meta text-muted-foreground tabular-nums">
						{teams.length || null}
					</span>
					{mayCreate ? (
						<Button className="ml-auto" onClick={() => setCreating(true)}>
							New team
						</Button>
					) : null}
				</div>
				{teams.length === 0 ? (
					<p className={empty}>No teams yet.</p>
				) : (
					<ul className={`${card} overflow-hidden`}>
						{teams.map((t) => (
							<li
								key={t.id}
								className="border-border border-t first:border-t-0"
							>
								<Link
									to="/teams/$teamId"
									params={{ teamId: t.id }}
									className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 text-left no-underline outline-none transition-[background-color] duration-140 ease-finish hover:bg-state-hover focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
								>
									<span className="flex min-w-0 flex-1 basis-[200px] flex-col gap-0.5">
										<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
											<b className="font-label text-foreground text-ui [overflow-wrap:anywhere]">
												{t.name}
											</b>
											{t.source === "directory" ? <DirectoryBadge /> : null}
										</span>
										<span className="text-meta text-muted-foreground tabular-nums">
											{memberCount(t.members)} · {approvalsLabel[t.approvals]}
											{t.is_admin ? " · You're a team admin" : ""}
										</span>
									</span>
									<Icon
										name="chevron-right"
										size={14}
										className="ml-auto text-muted-foreground"
									/>
								</Link>
							</li>
						))}
					</ul>
				)}
			</section>
			{creating ? (
				<NameDialog
					title="Create a team"
					description="You can add people and choose its admins in Settings › Teams."
					submit="Create team"
					saving="Creating…"
					initial=""
					onClose={() => setCreating(false)}
					save={(name) =>
						api.org.team.create(name).catch((e: unknown) => {
							if (e instanceof ApiError && e.status === 403) setRefused(true);
							throw e;
						})
					}
					onSaved={(t) => {
						setCreating(false);
						onCreated(t);
					}}
				/>
			) : null}
		</div>
	);
}

/** One team's space: its tabs, each a view of what the core already answers. */
export function TeamView({
	team,
	me,
	tab,
	data,
}: {
	team: TeamDetail;
	me: Me;
	tab: TeamTab;
	data: TeamSpaceData;
}) {
	return (
		<div className={page}>
			<article aria-labelledby="team-h" className={column}>
				<Link to="/teams" className={backLink}>
					<Icon name="arrow-left" size={14} strokeWidth={1.8} />
					Teams
				</Link>
				{/* the name on the left, its size on the right */}
				<header className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<h2
						id="team-h"
						className="m-0 min-w-0 text-title [overflow-wrap:anywhere]"
					>
						{team.name}
					</h2>
					{team.source === "directory" ? <DirectoryBadge /> : null}
					<span className="ml-auto text-meta text-muted-foreground tabular-nums">
						{memberCount(team.members.length)}
					</span>
				</header>
				<TeamTabs tab={tab} />
				{tab === "overview" ? (
					<TeamOverview team={team} me={me} data={data} />
				) : tab === "bots" ? (
					<TeamBots team={team} data={data} />
				) : tab === "mandates" ? (
					<TeamMandates team={team} me={me} data={data} />
				) : (
					<TeamMembers team={team} me={me} />
				)}
			</article>
		</div>
	);
}

/** Why a team, or the list, can't be shown: refused and gone are final, anything else can be tried again. */
export function TeamUnavailable({
	error,
	what,
}: {
	error: unknown;
	what: "team" | "list";
}) {
	const router = useRouter();
	// Already on its way to /sign-in: nothing to say meanwhile.
	if (error instanceof ApiError && error.signedOut) return null;
	const final =
		error instanceof ApiError && (error.status === 403 || error.status === 404);
	return (
		<div className="grid flex-1 place-items-center p-6 text-center">
			<div className="flex max-w-sm flex-col items-center gap-3">
				<StatusMark mark="error" size={18} />
				<p role="alert" className="m-0 text-soft-foreground text-ui">
					{viewError(error, what)}
				</p>
				{!final ? (
					<Button onClick={() => router.invalidate()}>Try again</Button>
				) : what === "team" ? (
					<Link
						to="/teams"
						className="text-foreground text-ui underline underline-offset-3"
					>
						All teams
					</Link>
				) : null}
			</div>
		</div>
	);
}
