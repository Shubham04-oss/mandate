import {
	ApiError,
	type Invite,
	type Member,
	type Role,
} from "#/lib/api/index.ts";

/**
 * What the People page shows each viewer. None of it is access control: the core decides every
 * change, and these only spare a viewer controls the core would refuse.
 */

export const roleLabel: Record<Role, string> = {
	owner: "Owner",
	admin: "Admin",
	member: "Member",
};

export const roleAbout: Record<Role, string> = {
	owner: "Everything an admin can do, and makes or changes owners.",
	admin: "Invites people, changes roles and chooses tools.",
	member: "Uses their agent and asks for what it can't do alone.",
};

export const manages = (viewer: Role) =>
	viewer === "owner" || viewer === "admin";

/** The roles a viewer may hand out, in an invite or a role menu: only an owner grants owner. */
export function grantableRoles(viewer: Role): Role[] {
	if (viewer === "owner") return ["owner", "admin", "member"];
	if (viewer === "admin") return ["admin", "member"];
	return [];
}

/** The role menu's choices for one member, or null for no menu (an admin can't touch an owner). */
export function roleChoices(
	viewer: Role,
	target: Pick<Member, "role">,
): Role[] | null {
	if (!manages(viewer)) return null;
	if (target.role === "owner" && viewer !== "owner") return null;
	return grantableRoles(viewer);
}

/** Remove shows only on the core's hint, so a core without the route shows none. */
export const removable = (viewer: Role, target: Pick<Member, "can_remove">) =>
	manages(viewer) && target.can_remove === true;

/** Resend and Revoke: only an owner acts on an owner's invite. */
export const invitable = (viewer: Role, invite: Pick<Invite, "role">) =>
	manages(viewer) && (invite.role !== "owner" || viewer === "owner");

const rank: Record<Role, number> = { member: 0, admin: 1, owner: 2 };

/** True when `to` gives less than `from`: the change that needs a confirm on your own row. */
export const lowers = (from: Role, to: Role) => rank[to] < rank[from];

/** What you give up by moving yourself from `from` down to `to`, and who can give it back. */
export function selfLoss(from: Role, to: Role): string {
	if (to === "admin")
		return "You'll no longer be able to make owners or change an owner's role. Only an owner can make you an owner again.";
	return from === "owner"
		? "You'll no longer be able to invite people, change roles or choose which tools agents may use. Only an owner can give these back."
		: "You'll no longer be able to invite people, change roles or choose which tools agents may use. Only an owner or admin can make you an admin again.";
}

/** "in 1 minute", "in 25 minutes"; rounds up so the wait is never shorter than said. */
export function waitFor(seconds: number | undefined): string {
	if (!seconds) return "in a few minutes";
	const m = Math.max(1, Math.ceil(seconds / 60));
	return m === 1 ? "in 1 minute" : `in ${m} minutes`;
}

const fallback = "Something went wrong. Try again.";

/** The core's sentence for the last owner (core/src/api/org.rs `set_role`). */
const lastOwner = "An organization needs at least one owner.";

/** Why a role change was refused, in words about this person. */
export function roleError(
	e: unknown,
	target: Pick<Member, "name" | "role">,
	to: Role,
): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 409 && e.message === lastOwner)
		return `${target.name} is the last owner. Make someone else an owner first.`;
	if (e.status === 403)
		return to === "owner" || target.role === "owner"
			? "Only an owner can make someone an owner or change an owner's role."
			: "You can't change roles any more. Ask an owner.";
	if (e.status === 404)
		return `${target.name} is no longer in the organization.`;
	if (e.status === 429)
		return `Too many changes. Try again ${waitFor(e.retryAfter)}.`;
	// The other conflicts (never signed in, another change under way) are already plain.
	return e.message || fallback;
}

/** Why an invite wasn't sent. */
export function inviteError(e: unknown, email: string, role: Role): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 409)
		return `${email} is already a member or already invited.`;
	if (e.status === 429)
		return `Too many invites. Try again ${waitFor(e.retryAfter)}.`;
	if (e.status === 403)
		return role === "owner"
			? "Only an owner can invite an owner."
			: "Only owners and admins can invite people.";
	if (e.code === "invalid_input")
		return "Enter a full email address, like name@company.com.";
	return e.message || fallback;
}

/** Why a resend or revoke didn't happen. */
export function inviteActionError(
	e: unknown,
	action: "resend" | "revoke",
	invite: Pick<Invite, "role">,
): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 409) return "This invitation is no longer pending.";
	if (e.status === 404) return "This invitation no longer exists.";
	// Only an owner's invite is an owner rule; otherwise the viewer lost the right to manage invites.
	if (e.status === 403)
		return invite.role === "owner"
			? "Only an owner can resend or revoke an owner's invitation."
			: "You can't manage invitations any more. Ask an owner.";
	if (e.status === 429)
		return action === "resend"
			? `Too many resends. Try again ${waitFor(e.retryAfter)}.`
			: `Too many changes. Try again ${waitFor(e.retryAfter)}.`;
	return e.message || fallback;
}

/** Why a member wasn't removed. */
export function removeError(e: unknown, target: Pick<Member, "name">): string {
	if (!(e instanceof ApiError)) return fallback;
	if (e.status === 403) return `You can't remove ${target.name}. Ask an owner.`;
	if (e.status === 404)
		return `${target.name} is no longer in the organization.`;
	if (e.status === 429)
		return `Too many changes. Try again ${waitFor(e.retryAfter)}.`;
	if (e.status === 409 && e.message === lastOwner)
		return `${target.name} is the last owner. Make someone else an owner first.`;
	return e.message || fallback;
}

/** Where focus goes once a row leaves a list: the next row, else the one before, else nowhere. */
export function focusAfter(ids: string[], gone: string): string | null {
	const i = ids.indexOf(gone);
	if (i < 0) return null;
	return ids[i + 1] ?? ids[i - 1] ?? null;
}

/** A day as "3 Nov", with the year only when it isn't this year. */
export function day(iso: string, now = new Date()): string {
	const d = new Date(iso);
	return d.toLocaleDateString([], {
		day: "numeric",
		month: "short",
		...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
	});
}
