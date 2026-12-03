import { Link, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	DirectoryBadge,
	NameDialog,
} from "#/components/settings/teams-section.tsx";
import { gutter, quietLink, teamLook } from "#/components/team/look.ts";
import { AppsBlock } from "#/components/team/team-apps.tsx";
import { TeamBots } from "#/components/team/team-bots.tsx";
import { TeamMembers } from "#/components/team/team-members.tsx";
import { AgentsBlock, TeamHeader } from "#/components/team/team-people.tsx";
import {
	TeamActivity,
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
import { type TeamTab, teamAgents, teammates } from "#/lib/team-space.ts";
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
const card =
	"m-0 flex list-none flex-col rounded-card bg-raised p-0 shadow-hair";
const empty =
	"m-0 rounded-card bg-raised px-4 py-3.5 text-muted-foreground text-ui shadow-hair";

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

/**
 * One team's space, as the "Team workspace" artboard: its header, its tabs, and the tab's view of
 * what the core already answers. The painted band above it is the main area's own.
 */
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
	const bots = "items" in data.bots ? data.bots.items.length : null;
	const agents = teamAgents(
		teammates(team, me.person.id, data.usable, data.found),
		me.person.id,
		data.usable,
	);
	return (
		<article
			aria-labelledby="team-h"
			className={cn(
				"@container relative flex w-full min-w-0 flex-1 flex-col",
				teamLook,
			)}
		>
			<TeamHeader
				team={team}
				me={me}
				agents={agents.length}
				bots={bots}
				badge={team.source === "directory" ? <DirectoryBadge /> : null}
				className={cn("pt-6 pb-2 @min-[800px]:pt-9", gutter)}
			/>
			<TeamTabs tab={tab} />
			<div
				className={cn(
					"flex flex-col gap-10 pt-6 pb-11 @min-[800px]:pt-8",
					gutter,
				)}
			>
				{tab === "overview" ? (
					<TeamOverview team={team} me={me} data={data} agents={agents} />
				) : tab === "members" ? (
					<TeamMembers
						team={team}
						me={me}
						usable={data.usable}
						found={data.found}
					/>
				) : tab === "agents" ? (
					<AgentsBlock cards={agents} />
				) : tab === "bots" ? (
					<TeamBots team={team} data={data} />
				) : tab === "apps" ? (
					<AppsBlock apps={data.apps} team={team.name} />
				) : tab === "activity" ? (
					<TeamActivity me={me} activity={data.activity} />
				) : (
					<>
						<Link
							to="."
							search={(prev) => ({ ...prev, tab: "bots" as const })}
							className={cn(quietLink, "self-start")}
						>
							<Icon name="arrow-left" size={14} strokeWidth={1.8} />
							Team bots
						</Link>
						<TeamMandates team={team} me={me} data={data} />
					</>
				)}
			</div>
		</article>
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
