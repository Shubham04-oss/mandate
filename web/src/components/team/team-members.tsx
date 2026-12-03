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
					<span className="font-medium text-[13.5px] text-[var(--tp-ink)]">
						{approvalsLabel[team.approvals]}
					</span>
					<span className="text-[12.5px] text-[var(--tp-cnt)]">
						{approvalsAbout[team.approvals]}
					</span>
				</div>
				{team.approvals === "approvers" && approvers === 0 ? (
					<p className="m-0 mt-3 text-[13px] text-[var(--tp-gold)]">
						No one is an approver yet, so no one can approve this team's bots'
						requests.
					</p>
				) : null}
			</Block>

			{team.can_manage ? (
				<Link
					to="."
					search={(prev) => ({ ...prev, settings: "teams" as const })}
					className="self-start text-[13px] text-[var(--tp-acc)] underline underline-offset-3 hover:text-[var(--tp-ink)]"
				>
					Manage in Settings
				</Link>
			) : null}
		</>
	);
}
