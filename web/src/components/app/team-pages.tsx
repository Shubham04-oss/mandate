import { Link, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";
import { Page } from "#/components/app/page.tsx";
import { sceneUrl } from "#/components/auth/auth-layout.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	DirectoryBadge,
	NameDialog,
} from "#/components/settings/teams-section.tsx";
import { gutter, quietLink } from "#/components/team/look.ts";
import { AppsBlock } from "#/components/team/team-apps.tsx";
import { TeamBots } from "#/components/team/team-bots.tsx";
import { TeamConversations } from "#/components/team/team-conversations.tsx";
import { TeamMembers } from "#/components/team/team-members.tsx";
import { TeamMemory } from "#/components/team/team-memory.tsx";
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
import {
	type TeamTab,
	teamAgents,
	teammates,
	teamScene,
} from "#/lib/team-space.ts";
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

/** Every team in the org as its painted tile, your own first, each opening its own page. */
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
	const mine = new Set(me.teams.map((t) => t.id));
	// your own teams first, then the rest of the org's
	const sorted = [...teams].sort(
		(x, y) => Number(mine.has(y.id)) - Number(mine.has(x.id)),
	);
	return (
		<Page
			title="Teams"
			line={
				teams.length
					? `${teams.length} ${teams.length === 1 ? "team" : "teams"} in ${me.org.name}.`
					: undefined
			}
			actions={
				mayCreate && teams.length ? (
					<Button onClick={() => setCreating(true)}>New team</Button>
				) : null
			}
		>
			{teams.length ? (
				<ul className="m-0 grid list-none grid-cols-1 gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
					{sorted.map((t) => (
						<li key={t.id}>
							<Link
								to="/teams/$teamId"
								params={{ teamId: t.id }}
								className="group relative flex h-[148px] flex-col overflow-hidden rounded-section bg-raised no-underline shadow-ring outline-none transition-[box-shadow] duration-140 ease-finish hover:shadow-ring-strong focus-visible:ring-2 focus-visible:ring-ring/60"
							>
								<img
									src={sceneUrl(teamScene(t.id), "narrow")}
									alt=""
									loading="lazy"
									className="absolute inset-0 size-full object-cover opacity-75"
								/>
								<span
									aria-hidden="true"
									// the card's ring, drawn again above the picture so hover shows
									className="absolute inset-0 rounded-section bg-black/40 shadow-ring transition-[box-shadow] duration-140 ease-finish group-hover:shadow-ring-strong"
								/>
								<span className="relative flex flex-1 flex-col items-center justify-center gap-1 px-4 text-center">
									<b className="text-on-scene text-title [overflow-wrap:anywhere] [text-shadow:0_1px_12px_#000000a6]">
										{t.name}
									</b>
									<small className="text-meta text-on-scene-soft tabular-nums [text-shadow:0_1px_8px_#000000a6]">
										{memberCount(t.members)} · {approvalsLabel[t.approvals]}
										{t.is_admin ? " · You're a team admin" : ""}
									</small>
									{t.source === "directory" ? <DirectoryBadge /> : null}
								</span>
								{mine.has(t.id) ? null : (
									<span className="relative mb-3 self-center text-meta text-on-scene-soft">
										Not one of yours
									</span>
								)}
							</Link>
						</li>
					))}
				</ul>
			) : (
				<div className="grid flex-1 place-items-center py-12 text-center">
					<div className="flex max-w-sm flex-col items-center gap-4">
						<p className="m-0 text-pretty text-muted-foreground text-read">
							{mayCreate
								? "No teams yet. A team shares its agents, bots, rooms and approvals."
								: "No teams yet. An org owner or admin creates them."}
						</p>
						{mayCreate ? (
							<Button onClick={() => setCreating(true)}>Create team</Button>
						) : null}
					</div>
				</div>
			)}
			{creating ? (
				<NameDialog
					title="Create a team"
					// keeps "Settings › Teams" on one line
					description={
						"You can add people and choose its admins in Settings\u00a0›\u00a0Teams."
					}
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
		</Page>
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
			className="@container relative flex w-full min-w-0 flex-1 flex-col"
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
				) : tab === "conversations" ? (
					<TeamConversations team={team} viewer={me.person.id} />
				) : tab === "memory" ? (
					<TeamMemory team={team} />
				) : tab === "apps" ? (
					<AppsBlock apps={data.apps} org={me.org.name} />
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
