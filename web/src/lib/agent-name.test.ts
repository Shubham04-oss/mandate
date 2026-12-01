import { describe, expect, it } from "vitest";
import {
	agentLabel,
	agentOwner,
	ownAgent,
	renameError,
} from "#/lib/agent-name.ts";
import { type Agent, ApiError, type ErrorCode } from "#/lib/api/index.ts";

const shubham = { id: "mem_s", name: "Shubham", email: "s@example.com" };
const ada = { id: "mem_ada", name: "Ada Brennan", email: "ada@example.com" };
const mine: Agent = {
	id: "op-ada",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
};
const theirs: Agent = { ...mine, id: "op-s", owner: shubham };
const bot: Agent = {
	id: "agt_eng",
	name: "Atlas",
	kind: "team",
	owner: { id: "team_eng", name: "Engineering" },
	enabled: true,
};
const gone: Agent = {
	id: "op-gone",
	name: "op-gone",
	kind: null,
	owner: null,
	enabled: false,
};

const err = (status: number, code: ErrorCode, retry?: number) =>
	new ApiError(code, "", status, retry);

describe("an agent's name", () => {
	it("is just its name when it's the viewer's own", () => {
		expect(agentLabel(mine, "mem_ada")).toBe("Atlas");
		expect(agentOwner(mine, "mem_ada")).toBeNull();
	});

	it("says whose it is when it's someone else's", () => {
		expect(agentLabel(theirs, "mem_ada")).toBe("Atlas · Shubham's agent");
		expect(agentLabel(bot, "mem_ada")).toBe("Atlas · Engineering bot");
	});

	it("says a bot's team once when its name already does", () => {
		const named = { ...bot, name: "Engineering bot" };
		expect(agentLabel(named, "mem_ada")).toBe("Engineering bot");
	});

	it("never shows a gone agent's id", () => {
		expect(agentLabel(gone, "mem_ada")).toBe("An agent");
	});

	it("finds the viewer's own operator, not a teammate's or a bot", () => {
		expect(ownAgent([bot, theirs, mine], "mem_ada")).toBe(mine);
		expect(ownAgent([bot, theirs], "mem_ada")).toBeUndefined();
	});
});

describe("why a rename failed", () => {
	it("says what the name must be", () => {
		expect(renameError(err(400, "invalid_input"))).toBe(
			"Give your agent a name of 1 to 40 characters, without symbols that hide text.",
		);
	});

	it("says who may rename, and when to try again", () => {
		expect(renameError(err(403, "forbidden"))).toBe(
			"Only its owner, or an org owner or admin, can rename this agent.",
		);
		expect(renameError(err(404, "not_found"))).toBe(
			"This agent no longer exists.",
		);
		expect(renameError(err(429, "rate_limited", 30))).toBe(
			"Too many renames. Try again in 1 minute.",
		);
	});

	it("falls back to the plain words for anything else", () => {
		expect(renameError(new Error("boom"))).toBe(
			"Something went wrong. Try again.",
		);
	});
});
