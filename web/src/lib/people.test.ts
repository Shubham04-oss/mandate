import { describe, expect, it } from "vitest";
import { ApiError } from "#/lib/api/index.ts";
import {
	focusAfter,
	grantableRoles,
	invitable,
	inviteActionError,
	inviteError,
	lowers,
	removable,
	removeError,
	roleChoices,
	roleError,
	selfLoss,
	waitFor,
} from "#/lib/people.ts";

const ann = { name: "Ann Lee", role: "owner" as const };
const bob = { name: "Bob Ray", role: "member" as const };

describe("controls per role", () => {
	it("only an owner may hand out owner", () => {
		expect(grantableRoles("owner")).toEqual(["owner", "admin", "member"]);
		expect(grantableRoles("admin")).toEqual(["admin", "member"]);
		expect(grantableRoles("member")).toEqual([]);
	});

	it("gives owners a menu on every row", () => {
		expect(roleChoices("owner", ann)).toEqual(["owner", "admin", "member"]);
		expect(roleChoices("owner", bob)).toEqual(["owner", "admin", "member"]);
	});

	it("gives admins no menu on an owner's row, and no owner choice", () => {
		expect(roleChoices("admin", ann)).toBeNull();
		expect(roleChoices("admin", bob)).toEqual(["admin", "member"]);
		expect(roleChoices("admin", { role: "admin" })).toEqual([
			"admin",
			"member",
		]);
	});

	it("gives members a read-only list", () => {
		expect(roleChoices("member", bob)).toBeNull();
		expect(roleChoices("member", ann)).toBeNull();
		expect(removable("member", { can_remove: true })).toBe(false);
		expect(invitable("member", { role: "member" })).toBe(false);
	});

	it("shows Remove only on the core's hint", () => {
		expect(removable("owner", {})).toBe(false);
		expect(removable("owner", { can_remove: false })).toBe(false);
		expect(removable("owner", { can_remove: true })).toBe(true);
		expect(removable("admin", { can_remove: true })).toBe(true);
	});

	it("lets only an owner act on an owner's invite", () => {
		expect(invitable("owner", { role: "owner" })).toBe(true);
		expect(invitable("admin", { role: "owner" })).toBe(false);
		expect(invitable("admin", { role: "admin" })).toBe(true);
	});
});

const err = (status: number, code: string, message = "", retry?: number) =>
	// biome-ignore lint/suspicious/noExplicitAny: the codes come from the core in these tests
	new ApiError(code as any, message, status, retry);

describe("role change refusals", () => {
	it("says the last owner plainly", () => {
		expect(
			roleError(
				err(409, "conflict", "An organization needs at least one owner."),
				ann,
				"admin",
			),
		).toBe("Ann Lee is the last owner. Make someone else an owner first.");
	});

	it("says only an owner grants owner", () => {
		const no = err(403, "forbidden", "You don't have access.");
		expect(roleError(no, bob, "owner")).toBe(
			"Only an owner can make someone an owner or change an owner's role.",
		);
		expect(roleError(no, ann, "member")).toBe(
			"Only an owner can make someone an owner or change an owner's role.",
		);
		expect(roleError(no, bob, "admin")).toBe(
			"You can't change roles any more. Ask an owner.",
		);
	});

	it("keeps the core's other conflicts, which are already plain", () => {
		expect(
			roleError(
				err(409, "conflict", "Another role change is in progress; try again."),
				bob,
				"admin",
			),
		).toBe("Another role change is in progress; try again.");
	});

	it("maps gone, rate limits and the unknown", () => {
		expect(roleError(err(404, "not_found"), bob, "admin")).toBe(
			"Bob Ray is no longer in the organization.",
		);
		expect(roleError(err(429, "rate_limited", "x", 30), bob, "admin")).toBe(
			"Too many changes. Try again in 1 minute.",
		);
		expect(roleError(new Error("boom"), bob, "admin")).toBe(
			"Something went wrong. Try again.",
		);
	});
});

describe("invite refusals", () => {
	it("409 is already a member or invited", () => {
		expect(inviteError(err(409, "conflict"), "sam@x.io", "member")).toBe(
			"sam@x.io is already a member or already invited.",
		);
	});

	it("429 says how long to wait, rounded up to minutes", () => {
		expect(
			inviteError(err(429, "rate_limited", "", 1500), "sam@x.io", "member"),
		).toBe("Too many invites. Try again in 25 minutes.");
		expect(
			inviteError(err(429, "rate_limited", "", 61), "sam@x.io", "member"),
		).toBe("Too many invites. Try again in 2 minutes.");
		expect(inviteError(err(429, "rate_limited"), "sam@x.io", "member")).toBe(
			"Too many invites. Try again in a few minutes.",
		);
	});

	it("403 names the owner rule when the role was owner", () => {
		expect(inviteError(err(403, "forbidden"), "sam@x.io", "owner")).toBe(
			"Only an owner can invite an owner.",
		);
		expect(inviteError(err(403, "forbidden"), "sam@x.io", "admin")).toBe(
			"Only owners and admins can invite people.",
		);
	});

	it("400 asks for a full address; anything else keeps the core's words", () => {
		expect(inviteError(err(400, "invalid_input"), "sam", "member")).toBe(
			"Enter a full email address, like name@company.com.",
		);
		expect(
			inviteError(
				err(503, "unavailable", "Sign-in is unavailable."),
				"sam@x.io",
				"member",
			),
		).toBe("Sign-in is unavailable.");
	});

	it("maps resend and revoke refusals", () => {
		const member = { role: "member" as const };
		expect(inviteActionError(err(409, "conflict"), "resend", member)).toBe(
			"This invitation is no longer pending.",
		);
		expect(inviteActionError(err(404, "not_found"), "revoke", member)).toBe(
			"This invitation no longer exists.",
		);
		expect(
			inviteActionError(err(429, "rate_limited", "", 2400), "resend", member),
		).toBe("Too many resends. Try again in 40 minutes.");
	});

	it("names the owner rule on a 403 only for an owner's invite", () => {
		expect(
			inviteActionError(err(403, "forbidden"), "revoke", { role: "owner" }),
		).toBe("Only an owner can resend or revoke an owner's invitation.");
		// a demoted admin isn't told it's an owner's invite
		expect(
			inviteActionError(err(403, "forbidden"), "resend", { role: "member" }),
		).toBe("You can't manage invitations any more. Ask an owner.");
	});
});

describe("lowering your own role", () => {
	it("counts only a step down", () => {
		expect(lowers("owner", "admin")).toBe(true);
		expect(lowers("owner", "member")).toBe(true);
		expect(lowers("admin", "member")).toBe(true);
		expect(lowers("admin", "owner")).toBe(false);
		expect(lowers("member", "admin")).toBe(false);
		expect(lowers("admin", "admin")).toBe(false);
	});

	it("says what goes and who can give it back", () => {
		expect(selfLoss("owner", "admin")).toBe(
			"You'll no longer be able to make owners or change an owner's role. Only an owner can make you an owner again.",
		);
		expect(selfLoss("owner", "member")).toContain("Only an owner can give");
		expect(selfLoss("admin", "member")).toContain(
			"Only an owner or admin can make you an admin again.",
		);
	});
});

describe("remove refusals", () => {
	it("maps each refusal", () => {
		expect(removeError(err(403, "forbidden"), bob)).toBe(
			"You can't remove Bob Ray. Ask an owner.",
		);
		expect(removeError(err(404, "not_found"), bob)).toBe(
			"Bob Ray is no longer in the organization.",
		);
		expect(
			removeError(
				err(409, "conflict", "An organization needs at least one owner."),
				ann,
			),
		).toBe("Ann Lee is the last owner. Make someone else an owner first.");
	});
});

describe("waitFor", () => {
	it("never says less than a minute", () => {
		expect(waitFor(1)).toBe("in 1 minute");
		expect(waitFor(60)).toBe("in 1 minute");
		expect(waitFor(undefined)).toBe("in a few minutes");
	});
});

describe("focusAfter", () => {
	it("moves to the next row, else the previous, else nowhere", () => {
		expect(focusAfter(["a", "b", "c"], "b")).toBe("c");
		expect(focusAfter(["a", "b", "c"], "c")).toBe("b");
		expect(focusAfter(["a"], "a")).toBeNull();
		expect(focusAfter(["a"], "z")).toBeNull();
	});
});
