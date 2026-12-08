import { Link } from "@tanstack/react-router";
import { Block, TeammatesBlock } from "#/components/team/team-people.tsx";
import type { Agent, Me, TeamDetail } from "#/lib/api/index.ts";
import { type FoundAgents, teammates } from "#/lib/team-space.ts";
import { approvalsAbout, approvalsLabel } from "#/lib/teams.ts";

/** The Teammates tab: who is in the team with their agents, its admins, and who approves for its bots. */
export function TeamMembers({
	team,
	me,
	usable,
	found,
}: {
	team: TeamDetail;
	me: Me;
	usable: Agent[];
	found: FoundAgents;
}) {
	const approvers = team.members.filter((m) => m.approver).length;
	return (
		<>
			<TeammatesBlock list={teammates(team, me.person.id, usable, found)} />

			<Block id="team-approvals-h" title="Approvals">
				<div className="flex flex-col gap-0.5">
					<span className="font-label text-foreground text-ui">
						{approvalsLabel[team.approvals]}
					</span>
					<span className="text-meta text-muted-foreground">
						{approvalsAbout[team.approvals]}
					</span>
				</div>
				{team.approvals === "approvers" && approvers === 0 ? (
					<p className="m-0 mt-3 text-gold-text text-ui">
						No one is an approver yet, so no one can approve this team's bots'
						requests.
					</p>
				) : null}
			</Block>

			{team.can_manage ? (
				<Link
					to="."
					search={(prev) => ({ ...prev, settings: "teams" as const })}
					className="self-start rounded-xs text-dim-foreground text-ui underline underline-offset-3 outline-none transition-[color] duration-140 ease-finish hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
				>
					Manage in Settings
				</Link>
			) : null}
		</>
	);
}
