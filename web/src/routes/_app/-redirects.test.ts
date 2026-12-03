import { isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { Route as activity } from "./activity.tsx";
import { Route as agent } from "./agents/$agentId.tsx";
import { Route as agents } from "./agents/index.tsx";
import { Route as approvals } from "./approvals.tsx";
import { Route as approval } from "./approvals_.$approvalId.tsx";
import { Route as home } from "./index.tsx";
import { Route as request } from "./requests/$requestId.tsx";

/** Where a route's beforeLoad sends the browser, or null when it lets the page load. */
function goesTo(route: { options: { beforeLoad?: unknown } }, ctx = {}) {
	const before = route.options.beforeLoad;
	if (typeof before !== "function") return null;
	try {
		before(ctx);
	} catch (e) {
		if (isRedirect(e)) {
			const { to, search, replace } = e.options;
			return { to, search, replace };
		}
		throw e;
	}
	return null;
}

describe("the old pages", () => {
	it("send Approvals to Needs you, on approvals (the core's emails)", () => {
		expect(goesTo(approvals)).toEqual({
			to: "/needs-you",
			search: { type: "approvals" },
			replace: true,
		});
	});

	it("open an approval from its own link (Slack and Twilio cards) on Needs you", () => {
		expect(goesTo(approval, { params: { approvalId: "apv_1" } })).toEqual({
			to: "/needs-you",
			search: { type: "approvals", open: "apv_1" },
			replace: true,
		});
	});

	it("open a question from its own link (the core's emails) on Needs you", () => {
		expect(goesTo(request, { params: { requestId: "req_1" } })).toEqual({
			to: "/needs-you",
			search: { type: "questions", open: "req_1" },
			replace: true,
		});
	});
});

describe("the old agent pages", () => {
	it("open a chat instead: with the linked agent, or your own", () => {
		expect(goesTo(agent, { params: { agentId: "agt_ops" } })).toEqual({
			to: "/agent",
			search: { with: "agt_ops" },
			replace: true,
		});
		expect(goesTo(agents)).toEqual({
			to: "/agent",
			search: undefined,
			replace: true,
		});
	});
});

describe("Activity", () => {
	it("has no page: it opens in the right panel, over Home", () => {
		expect(goesTo(activity)).toEqual({
			to: "/",
			search: { activity: true },
			replace: true,
		});
	});
});

describe("Home", () => {
	it("is the personal dashboard itself, not a redirect", () => {
		expect(goesTo(home)).toBeNull();
		expect(home.options.component).toBeDefined();
	});
});
