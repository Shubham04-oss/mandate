import { isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { Route as approvals } from "./approvals.tsx";
import { Route as approval } from "./approvals_.$approvalId.tsx";
import { Route as pending } from "./pending.tsx";
import { Route as request } from "./requests/$requestId.tsx";
import { Route as requests } from "./requests/index.tsx";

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
	it("send Approvals, Pending and Requests to Needs you, on the type they held", () => {
		expect(goesTo(approvals)).toEqual({
			to: "/needs-you",
			search: { type: "approvals" },
			replace: true,
		});
		expect(goesTo(pending)).toEqual({
			to: "/needs-you",
			search: undefined,
			replace: true,
		});
		expect(goesTo(requests)).toEqual({
			to: "/needs-you",
			search: { type: "questions" },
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

	it("still open a request from its own link (the core's emails)", () => {
		expect(goesTo(request)).toBeNull();
		expect(request.options.component).toBeDefined();
	});
});
