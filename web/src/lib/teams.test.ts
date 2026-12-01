import { describe, expect, it } from "vitest";
import { ApiError, type ErrorCode } from "#/lib/api/index.ts";
import { fallback } from "#/lib/errors.ts";
import {
	addError,
	canCreate,
	canDelete,
	canEditNameAndMembers,
	canSetRoles,
	changeError,
	deleteError,
	losesTeam,
	memberCount,
	nameError,
	othersLose,
	viewError,
} from "#/lib/teams.ts";

const err = (status: number, code: ErrorCode, message = "", retry?: number) =>
	new ApiError(code, message, status, retry);

const directory409 = err(
	409,
	"conflict",
	"This team is managed by your directory; change it there.",
);

describe("controls per role and team", () => {
	it("lets only org owners and admins create teams", () => {
		expect(canCreate("owner")).toBe(true);
		expect(canCreate("admin")).toBe(true);
		expect(canCreate("member")).toBe(false);
	});

	it("lets only org owners and admins delete, and only a team made here", () => {
		expect(canDelete("admin", { source: "manual" })).toBe(true);
		expect(canDelete("owner", { source: "directory" })).toBe(false);
		// a team admin who is an org member still can't delete
		expect(canDelete("member", { source: "manual" })).toBe(false);
	});

	it("keeps a directory team's name and members read-only", () => {
		expect(canEditNameAndMembers({ source: "manual", can_manage: true })).toBe(
			true,
		);
		expect(
			canEditNameAndMembers({ source: "directory", can_manage: true }),
		).toBe(false);
		expect(canEditNameAndMembers({ source: "manual", can_manage: false })).toBe(
			false,
		);
	});

	it("lets anyone who manages a team set roles and approvers, directory or not", () => {
		expect(canSetRoles({ source: "directory", can_manage: true })).toBe(true);
		expect(canSetRoles({ source: "manual", can_manage: false })).toBe(false);
	});

	it("warns about losing the team only when the org doesn't grant it anyway", () => {
		expect(losesTeam("member")).toBe(true);
		expect(losesTeam("admin")).toBe(false);
		expect(losesTeam("owner")).toBe(false);
	});
});

describe("name refusals", () => {
	it("says the name is taken, by name", () => {
		expect(
			nameError(
				err(409, "conflict", "Another team already has this name."),
				" Design ",
			),
		).toBe("Another team is already called “Design”.");
	});

	it("keeps the directory sentence, and asks for a valid name", () => {
		expect(nameError(directory409, "X")).toBe(
			"This team is managed by your directory; change it there.",
		);
		expect(nameError(err(400, "invalid_input"), "")).toBe(
			"Give the team a name of 1 to 64 characters.",
		);
	});

	it("maps 403 and 429", () => {
		expect(nameError(err(403, "forbidden"), "X")).toBe(
			"Only org owners and admins create teams, and team admins rename their own.",
		);
		expect(nameError(err(429, "rate_limited", "", 90), "X")).toBe(
			"Too many changes. Try again in 2 minutes.",
		);
	});
});

describe("delete refusals", () => {
	it("maps each one", () => {
		expect(deleteError(err(403, "forbidden"))).toBe(
			"Only org owners and admins delete teams.",
		);
		expect(deleteError(err(404, "not_found"))).toBe(
			"This team no longer exists.",
		);
		expect(deleteError(directory409)).toBe(
			"This team is managed by your directory; change it there.",
		);
	});
});

describe("change refusals", () => {
	it("names who is gone from the team", () => {
		expect(changeError(err(404, "not_found"), "Cy")).toBe(
			"Cy is no longer in this team.",
		);
		expect(changeError(err(404, "not_found"))).toBe(
			"This team no longer exists.",
		);
	});

	it("says who may change a team", () => {
		expect(changeError(err(403, "forbidden"), "Cy")).toBe(
			"Only this team's admins and org admins can change it.",
		);
	});

	it("keeps the core's plain 409s", () => {
		expect(changeError(directory409, "Cy")).toBe(
			"This team is managed by your directory; change it there.",
		);
	});

	it("maps adding someone already there, or gone", () => {
		expect(
			addError(
				err(409, "conflict", "This person is already in the team."),
				"Cy",
			),
		).toBe("Cy is already in this team.");
		expect(addError(err(404, "not_found"), "Cy")).toBe(
			"Cy isn't in the organization any more, or this team is gone.",
		);
		expect(addError(directory409, "Cy")).toBe(
			"This team is managed by your directory; change it there.",
		);
	});

	it("falls back for anything that isn't the core's answer", () => {
		expect(changeError(new Error("boom"))).toBe(
			"Something went wrong. Try again.",
		);
	});
});

describe("othersLose", () => {
	const m = (id: string, approver = false) => ({
		id,
		name: id.toUpperCase(),
		approver,
	});

	it("names everyone else who isn't already an approver", () => {
		expect(othersLose([m("a"), m("b"), m("c")], "c")).toBe(
			"A and B will no longer be able to approve.",
		);
		expect(othersLose([m("a"), m("b", true), m("c")], "c")).toBe(
			"A will no longer be able to approve.",
		);
	});

	it("shortens a long list", () => {
		const team = ["a", "b", "c", "d", "e", "f"].map((id) => m(id));
		expect(othersLose(team, "f")).toBe(
			"A, B and 3 others will no longer be able to approve.",
		);
	});

	it("never says no one else loses the right to approve", () => {
		expect(othersLose([m("a")], "a")).toBe(
			"Other members will no longer be able to approve.",
		);
		expect(othersLose([m("a", true), m("b")], "b")).toBe(
			"Other members will no longer be able to approve.",
		);
	});
});

describe("reading teams", () => {
	it("counts members in words", () => {
		expect(memberCount(0)).toBe("No members");
		expect(memberCount(1)).toBe("1 member");
		expect(memberCount(12)).toBe("12 members");
	});

	it("says why a team, or the list, can't be shown", () => {
		expect(viewError(err(403, "forbidden"))).toBe(
			"You don't have access to this team.",
		);
		expect(viewError(err(403, "forbidden"), "list")).toBe(
			"You don't have access to the teams here.",
		);
		expect(viewError(err(404, "not_found"))).toBe(
			"This team doesn't exist, or it was deleted.",
		);
		expect(viewError(new Error("offline"))).toBe(fallback);
		expect(viewError(err(429, "rate_limited", "", 90))).toMatch(/try again/i);
	});
});
