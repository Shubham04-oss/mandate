import {
	ApiError,
	type Role,
	type Team,
	type TeamApprovals,
	type TeamMember,
	type TeamRole,
} from "#/lib/api/index.ts";
import { errorText, fallback, waitFor } from "#/lib/errors.ts";
import { manages } from "#/lib/people.ts";

/**
 * What the Teams page shows each viewer. None of it is access control: the core decides every
 * change (and sends `can_manage`), and these only spare a viewer controls the core would refuse.
 */

type TeamFacts = Pick<Team, "source" | "can_manage">;

export const teamRoleLabel: Record<TeamRole, string> = {
	admin: "Team admin",
	member: "Member",
};

export const approvalsLabel: Record<TeamApprovals, string> = {
	any_member: "Anyone in the team approves",
	approvers: "Only approvers approve",
};

/** Only org owners and admins create teams. */
export const canCreate = (viewer: Role) => manages(viewer);

/** Only org owners and admins delete, and only a team made in Mandate. */
export const canDelete = (viewer: Role, team: Pick<Team, "source">) =>
	manages(viewer) && team.source === "manual";

/** A directory team's name and members are the directory's. */
export const canEditNameAndMembers = (team: TeamFacts) =>
	team.can_manage && team.source === "manual";

/** Team roles, approvers and the approvals rule, on any team the viewer manages. */
export const canSetRoles = (team: TeamFacts) => team.can_manage;

/**
 * Whether lowering yourself (team admin to member, or leaving) costs you this team: only when the
 * org doesn't already let you manage every team.
 */
export const losesTeam = (viewer: Role) => !manages(viewer);

/** "1 member", "12 members". */
export const memberCount = (n: number) =>
	n === 0 ? "No members" : n === 1 ? "1 member" : `${n} members`;

/** The approvals rule in a sentence, for someone who can only read it. */
export const approvalsAbout: Record<TeamApprovals, string> = {
	any_member:
		"Anyone in the team can approve its bots' requests, except the person asking.",
	approvers: "Only the people marked Approver can approve its bots' requests.",
};

/** Why a team (or the list of teams) can't be shown. */
export function viewError(e: unknown, what: "team" | "list" = "team"): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 403)
		return what === "team"
			? "You don't have access to this team."
			: "You don't have access to the teams here.";
	if (e.status === 404 && what === "team")
		return "This team doesn't exist, or it was deleted.";
	return errorText(e);
}

const tooMany = (e: ApiError) =>
	`Too many changes. Try again ${waitFor(e.retryAfter)}.`;

/** Why a team wasn't created or renamed. */
export function nameError(e: unknown, name: string): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.code === "invalid_input")
		return "Give the team a name of 1 to 64 characters.";
	if (e.status === 409) {
		// The core's two 409s here: the name is taken, or the team is the directory's.
		return /name/i.test(e.message)
			? `Another team is already called “${name.trim()}”.`
			: errorText(e);
	}
	if (e.status === 403)
		return "Only org owners and admins create teams, and team admins rename their own.";
	if (e.status === 404) return "This team no longer exists.";
	if (e.status === 429) return tooMany(e);
	return errorText(e);
}

/** Why a team wasn't deleted. */
export function deleteError(e: unknown): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 403) return "Only org owners and admins delete teams.";
	if (e.status === 404) return "This team no longer exists.";
	if (e.status === 429) return tooMany(e);
	// 409: a directory team, whose sentence is already plain.
	return errorText(e);
}

/** Why a change to the team or one of its members didn't happen. */
export function changeError(e: unknown, who?: string): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 403)
		return "Only this team's admins and org admins can change it.";
	if (e.status === 404)
		return who
			? `${who} is no longer in this team.`
			: "This team no longer exists.";
	if (e.status === 429) return tooMany(e);
	// 409: a directory team, or already in the team; both sentences are already plain.
	return errorText(e);
}

/** Why someone wasn't added. */
export function addError(e: unknown, who: string): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 404)
		return `${who} isn't in the organization any more, or this team is gone.`;
	if (e.status === 409 && /already/i.test(e.message))
		return `${who} is already in this team.`;
	return changeError(e);
}

/**
 * Who stops approving when an approver is chosen on an any-member team (the core then makes the
 * team approvers-only): everyone else who isn't already an approver, named for the confirm.
 */
export function othersLose(
	members: Pick<TeamMember, "id" | "name" | "approver">[],
	chosen: string,
): string {
	const names = members
		.filter((m) => m.id !== chosen && !m.approver)
		.map((m) => m.name);
	// Approvers-only also holds for anyone who joins later, so never say no one loses anything.
	if (names.length === 0)
		return "Other members will no longer be able to approve.";
	const shown =
		names.length <= 3
			? names
			: [...names.slice(0, 2), `${names.length - 2} others`];
	const list =
		shown.length === 1
			? shown[0]
			: `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
	return `${list} will no longer be able to approve.`;
}
