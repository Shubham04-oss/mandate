import { describe, expect, it } from "vitest";
import { readSideSearch, toActivity, toNeedsYou } from "./side-panel.ts";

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
