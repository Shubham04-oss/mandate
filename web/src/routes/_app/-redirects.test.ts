import { isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { Route as activity } from "./activity.tsx";
import { Route as agent } from "./agents/$agentId.tsx";
import { Route as agents } from "./agents/index.tsx";
import { Route as approvals } from "./approvals.tsx";
import { Route as approval } from "./approvals_.$approvalId.tsx";
import { Route as home } from "./index.tsx";
import { Route as needsYou } from "./needs-you.tsx";
import { readRequestSearch, Route as request } from "./requests/$requestId.tsx";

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
	it("send Approvals to Needs you in the panel, on approvals (the core's emails)", () => {
		expect(goesTo(approvals)).toEqual({
			to: "/",
			search: { side: "needs", type: "approvals" },
			replace: true,
		});
	});

	it("open an approval from its own link (Slack and Twilio cards) on Needs you", () => {
		expect(goesTo(approval, { params: { approvalId: "apv_1" } })).toEqual({
			to: "/",
			search: { side: "needs", type: "approvals", open: "apv_1" },
			replace: true,
		});
	});

	it("open a question from its own link (the core's emails) on Needs you", () => {
		expect(goesTo(request, { params: { requestId: "req_1" } })).toEqual({
			to: "/",
			search: { side: "needs", type: "questions", open: "req_1" },
			replace: true,
		});
	});

	it("keep a question's own page for its full request (ORY-279)", () => {
		expect(
			goesTo(request, {
				params: { requestId: "req_1" },
				search: readRequestSearch({ full: "true" }),
			}),
		).toBeNull();
		// anything else in the address still opens it on Needs you
		expect(
			goesTo(request, {
				params: { requestId: "req_1" },
				search: readRequestSearch({ full: "yes" }),
			}),
		).toEqual({
			to: "/",
			search: { side: "needs", type: "questions", open: "req_1" },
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

describe("Needs you and Activity", () => {
	it("have no pages: each opens its side of the right panel, over Home", () => {
		expect(goesTo(activity)).toEqual({
			to: "/",
			search: { side: "activity" },
			replace: true,
		});
		expect(
			goesTo(needsYou, { search: { type: "approvals", open: "apv_1" } }),
		).toEqual({
			to: "/",
			search: { side: "needs", type: "approvals", open: "apv_1" },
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
