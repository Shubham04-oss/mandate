import { describe, expect, it } from "vitest";
import { type FeedEntry, foldActivity } from "#/lib/activity.ts";
import type { Activity } from "#/lib/api/index.ts";
import {
	feedMatches,
	foldRuns,
	readSideSearch,
	rowMatches,
	toActivity,
	toNeedsYou,
} from "./side-panel.ts";

const step = (id: string, more: Partial<Activity> = {}): Activity => ({
	id,
	at: "2026-12-08T09:00:00Z",
	agent: {
		id: "agt_atlas",
		name: "Atlas",
		kind: "personal",
		owner: { id: "mem_ada", name: "Ada" },
		enabled: true,
	} as Activity["agent"],
	member: { id: "mem_ada", name: "Ada", email: null },
	tool: "composio.notion_query",
	decision: "run",
	...more,
});
const ids = (rows: FeedEntry[][]) => rows.map((r) => r.map((e) => e.id));

describe("Activity's rows", () => {
	it("folds one agent's plain runs of one tool, and never a warning, an ask or another agent", () => {
		const other = { ...step("x").agent, id: "agt_ops" };
		const feed = foldActivity([
			step("a1"),
			step("a2"),
			step("f1", { failed: true }),
			step("a3"),
			step("r1", { decision: "refuse" }),
			step("r2", { decision: "refuse" }),
			step("a4", { approved_by: { id: "mem_ada", name: "Ada", email: null } }),
			step("a5"),
			step("a6", { agent: other }),
			step("a7", { tool: "slack.reply" }),
			step("a8", { tool: "slack.reply" }),
		]);
		expect(ids(foldRuns(feed))).toEqual([
			["a1", "a2"],
			["f1"],
			["a3"],
			["r1"],
			["r2"],
			["a4"],
			["a5"],
			["a6"],
			["a7", "a8"],
		]);
	});

	it("sorts rows into the filters", () => {
		const [run, refused, withheld, failed, pending, approved, bot] =
			foldActivity([
				step("run"),
				step("refused", { decision: "refuse" }),
				step("withheld", { tool: "guard.output", decision: "refuse" }),
				step("failed", { failed: true }),
				step("pending", { decision: "ask", outcome: "pending" }),
				step("approved", {
					approved_by: { id: "mem_ada", name: "Ada", email: null },
				}),
				step("bot", { decision: "agent_created" }),
			]);
		const pick = (f: Parameters<typeof feedMatches>[1]) =>
			[run, refused, withheld, failed, pending, approved, bot]
				.filter((e) => feedMatches(e, f))
				.map((e) => e.id);
		expect(pick("all")).toHaveLength(7);
		expect(pick("attention")).toEqual([
			"refused",
			"withheld",
			"failed",
			"pending",
		]);
		expect(pick("tools")).toEqual(["run", "refused", "failed"]);
		expect(pick("approvals")).toEqual(["pending", "approved"]);
	});

	it("searches a row's words, ignoring case and spaces around", () => {
		const row = { title: "Atlas used Notion", detail: "For you" };
		expect(rowMatches(row, "  notion ")).toBe(true);
		expect(rowMatches(row, "for you")).toBe(true);
		expect(rowMatches(row, "slack")).toBe(false);
		expect(rowMatches(row, "")).toBe(true);
	});
});

describe("the side panel's address", () => {
	it("keeps a known side, and a link's type and item only with Needs you", () => {
		expect(
			readSideSearch({ side: "needs", type: "approvals", open: "apv_1" }),
		).toEqual({ side: "needs", type: "approvals", open: "apv_1" });
		expect(
			readSideSearch({ side: "activity", type: "approvals", open: "apv_1" }),
		).toEqual({ side: "activity" });
		expect(readSideSearch({ side: "elsewhere", open: "apv_1" })).toEqual({});
		expect(readSideSearch({ side: "needs", open: "../etc" })).toEqual({
			side: "needs",
		});
	});

	it("opens a side over the page's own search, dropping a link's item for Activity", () => {
		expect(
			toNeedsYou({ type: "questions", open: "req_1" })({ tab: "bots" }),
		).toEqual({ tab: "bots", side: "needs", type: "questions", open: "req_1" });
		expect(toActivity({ side: "needs", open: "apv_1" })).toEqual({
			side: "activity",
			type: undefined,
			open: undefined,
		});
	});
});
