import { describe, expect, it, vi } from "vitest";
import type { DirectoryNode, DirectoryResolution } from "./api/index.ts";
import { grantNames, nodeHint, nodeName } from "./directory.ts";

const member: DirectoryNode = {
	kind: "member",
	id: "mem_ana",
	name: "Ana Shah",
	role: "member",
	teams: [
		{ id: "team_platform", name: "Platform" },
		{ id: "team_finance", name: "Finance" },
	],
};

describe("a directory result's name and hint", () => {
	it("names a member, with their teams as the hint", () => {
		expect(nodeName(member)).toBe("Ana Shah");
		expect(nodeHint(member)).toBe("Platform, Finance");
		expect(nodeHint({ ...member, teams: [] })).toBe("");
	});

	it("says whose an agent is", () => {
		const bot: DirectoryNode = {
			kind: "agent",
			id: "agt_ops",
			name: "Ops bot",
			agent_kind: "team",
			owner: { kind: "team", id: "team_platform", name: "Platform" },
		};
		expect(nodeHint(bot)).toBe("Platform team");
		expect(
			nodeHint({
				...bot,
				agent_kind: "personal",
				owner: { kind: "member", id: "mem_ana", name: "Ana Shah" },
			}),
		).toBe("Ana Shah's agent");
	});

	it("never shows an unnamed agent's id", () => {
		const unnamed: DirectoryNode = {
			kind: "agent",
			id: "op-a616",
			name: "op-a616",
			agent_kind: "personal",
		};
		expect(nodeName(unnamed)).toBe("Personal agent");
		expect(nodeName({ ...unnamed, agent_kind: "team" })).toBe("An agent");
	});
});

describe("naming who grants are for", () => {
	const grant = (kind: DirectoryNode["kind"], id: string) => ({
		principal: { kind, id },
	});

	it("looks up only the ones not already named, once each", async () => {
		const byId = vi.fn(
			async (kind: DirectoryNode["kind"], id: string) =>
				({
					status: "resolved",
					pick: { kind, id, name: `Name of ${id}` },
				}) as DirectoryResolution,
		);
		const names = await grantNames(
			[
				grant("team", "team_platform"),
				grant("member", "mem_far"),
				grant("member", "mem_far"),
				grant("agent", "agt_other"),
			],
			new Map([["team:team_platform", "Platform"]]),
			byId,
			new Map(),
		);
		expect(byId.mock.calls).toEqual([
			["member", "mem_far"],
			["agent", "agt_other"],
		]);
		expect(names.get("team:team_platform")).toBe("Platform");
		expect(names.get("member:mem_far")).toBe("Name of mem_far");
		expect(names.get("agent:agt_other")).toBe("Name of agt_other");
	});

	it("leaves someone gone, or a failed lookup, unnamed", async () => {
		const names = await grantNames(
			[grant("member", "mem_gone"), grant("agent", "agt_down")],
			new Map(),
			async (_, id) => {
				if (id === "agt_down") throw new Error("down");
				return { status: "none" };
			},
			new Map(),
		);
		expect(names.size).toBe(0);
	});

	it("keeps a name it looked up, so a refresh doesn't ask again", async () => {
		const byId = vi.fn(
			async (kind: DirectoryNode["kind"], id: string) =>
				({
					status: "resolved",
					pick: { kind, id, name: "Zed Far" },
				}) as DirectoryResolution,
		);
		const cache = new Map<string, string>();
		const grants = [grant("member", "mem_zed")];
		await grantNames(grants, new Map(), byId, cache);
		const again = await grantNames(grants, new Map(), byId, cache);
		expect(again.get("member:mem_zed")).toBe("Zed Far");
		expect(byId).toHaveBeenCalledTimes(1);
	});
});
