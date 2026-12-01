import { Link, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	DirectoryBadge,
	NameDialog,
} from "#/components/settings/teams-section.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	ApiError,
	api,
	type Me,
	type Team,
	type TeamDetail,
} from "#/lib/api/index.ts";
import {
	approvalsAbout,
	approvalsLabel,
	canCreate,
	memberCount,
	teamRoleLabel,
	viewError,
} from "#/lib/teams.ts";

/**
 * The Teams pages, read-only in Step A (ORY-178): changes to a team stay in Settings › Teams. The
 * core decides what each viewer sees; these only show it.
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

/** One team: who is in it, and who approves for its bots. */
export function TeamView({ team, me }: { team: TeamDetail; me: Me }) {
	const approvers = team.members.filter((m) => m.approver).length;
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

				<section
					aria-labelledby="team-members-h"
					className="flex flex-col gap-2.5"
				>
					<h3 id="team-members-h" className="m-0 font-label text-ui">
						Members
					</h3>
					{team.members.length === 0 ? (
						<p className={empty}>No one is in this team yet.</p>
					) : (
						<ul className={card}>
							{team.members.map((m) => (
								<li
									key={m.id}
									className="flex flex-wrap items-center gap-x-3 gap-y-1 border-border border-t px-4 py-3 first:border-t-0"
								>
									<span
										aria-hidden="true"
										className="grid size-8 flex-none place-items-center rounded-full bg-selected font-label text-foreground text-meta shadow-ring"
									>
										{m.name[0]?.toUpperCase()}
									</span>
									<span className="flex min-w-0 flex-1 basis-[160px] flex-col gap-0.5">
										<span className="flex flex-wrap items-center gap-x-2">
											<b className="font-label text-foreground text-ui">
												{m.name}
											</b>
											{m.id === me.person.id ? (
												<span className="text-meta text-muted-foreground">
													You
												</span>
											) : null}
										</span>
										<span className="text-meta text-muted-foreground [overflow-wrap:anywhere]">
											{m.email ?? "No email"}
										</span>
									</span>
									<span className="ml-auto text-soft-foreground text-ui">
										{teamRoleLabel[m.role]}
										{m.approver ? " · Approver" : ""}
									</span>
								</li>
							))}
						</ul>
					)}
				</section>

				<section
					aria-labelledby="team-approvals-h"
					className="flex flex-col gap-2.5"
				>
					<h3 id="team-approvals-h" className="m-0 font-label text-ui">
						Approvals
					</h3>
					<div className="rim flex flex-col gap-0.5 rounded-window bg-raised px-4 py-3">
						<span className="font-label text-foreground text-ui">
							{approvalsLabel[team.approvals]}
						</span>
						<span className="text-meta text-muted-foreground">
							{approvalsAbout[team.approvals]}
						</span>
					</div>
					{team.approvals === "approvers" && approvers === 0 ? (
						<p className="m-0 rounded-row bg-state-hover px-3 py-2.5 text-meta text-soft-foreground shadow-hair">
							No one is an approver yet, so no one can approve this team's bots'
							requests.
						</p>
					) : null}
				</section>

				{team.can_manage ? (
					<Link
						to="."
						search={(prev) => ({ ...prev, settings: "teams" as const })}
						className="self-start text-soft-foreground text-ui underline underline-offset-3 hover:text-foreground"
					>
						Manage in Settings
					</Link>
				) : null}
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
