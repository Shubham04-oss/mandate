import { Link } from "@tanstack/react-router";
import type { Me, TeamDetail } from "#/lib/api/index.ts";
import { approvalsAbout, approvalsLabel, teamRoleLabel } from "#/lib/teams.ts";

const card = "rim m-0 flex list-none flex-col rounded-window bg-raised p-0";
const empty =
	"rim m-0 rounded-window bg-raised px-4 py-3.5 text-muted-foreground text-ui";

/** The Members tab: who is in the team, its admins, and who approves for its bots. */
export function TeamMembers({ team, me }: { team: TeamDetail; me: Me }) {
	const approvers = team.members.filter((m) => m.approver).length;
	return (
		<>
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
		</>
	);
}
