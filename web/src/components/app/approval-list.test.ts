import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type Approval } from "#/lib/api/index.ts";
import { ApprovalList } from "./approval-list.tsx";
import { PageError, PageLoading } from "./page-states.tsx";

// Link needs a router; a plain anchor is enough to see where it points.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		children,
		params,
	}: {
		children: string;
		params: { conversationId: string };
	}) =>
		createElement("a", { href: `/agent/${params.conversationId}` }, children),
}));

const approval = (over: Partial<Approval> = {}): Approval => ({
	id: "apv_1",
	agent: {
		id: "agt_1",
		name: "Support bot",
		kind: "team",
		owner: { id: "team_1", name: "Support" },
		enabled: true,
	},
	tool: "web.submit_form",
	args: { url: "https://help.acme.com/tickets/1" },
	effect: "write",
	requested_by: { id: "mem_1", name: "Priya Shah", email: null },
	requested_at: new Date().toISOString(),
	expires_at: new Date(Date.now() + 3_600_000).toISOString(),
	state: "pending",
	decided_by: null,
	decided_at: null,
	can_decide: true,
	conversation: null,
	...over,
});

const html = (approvals: Approval[]) =>
	renderToStaticMarkup(
		createElement(ApprovalList, { approvals, me: "mem_me" }),
	);

describe("the approvals page", () => {
	it("ties its tabs to their panel, with only the chosen tab in the tab order", () => {
		const out = html([approval()]);
		const panel = out.match(/role="tabpanel" id="([^"]+)"/)?.[1];
		expect(panel).toBeTruthy();
		expect(out.match(/role="tab"/g)).toHaveLength(3);
		expect(out.match(new RegExp(`aria-controls="${panel}"`, "g"))).toHaveLength(
			3,
		);
		expect(out).toMatch(/aria-selected="true"[^>]*tabindex="0"/);
		expect(out.match(/tabindex="-1"/g)?.length).toBeGreaterThanOrEqual(2);
	});

	it("can focus the shown ask's heading, for after a decision", () => {
		expect(html([approval()])).toMatch(/<h3 tabindex="-1"/);
	});

	it("says so when nothing is waiting", () => {
		expect(html([])).toContain("Nothing is waiting for an OK.");
	});

	it("shows what the agent wants, who asked, and Approve / Deny", () => {
		const out = html([approval()]);
		expect(out).toContain("Submit a form on help.acme.com");
		expect(out).toContain("Support bot");
		expect(out).toContain("Priya Shah");
		expect(out).toContain("Asked through");
		expect(out).toContain("Approve");
		expect(out).toContain("Deny");
	});

	it("offers no buttons on a request someone else decides", () => {
		const out = html([approval({ can_decide: false })]);
		expect(out).not.toContain("Approve");
		expect(out).toContain("Someone who can decide has been asked.");
	});

	it("links the asker, and only the asker, to the conversation", () => {
		const own = approval({
			requested_by: { id: "mem_me", name: "Me", email: null },
			conversation: "cnv_1",
		});
		expect(html([own])).toContain('href="/agent/cnv_1"');
		expect(html([approval({ conversation: "cnv_1" })])).not.toContain(
			"Open the conversation",
		);
		expect(html([{ ...own, conversation: null }])).not.toContain(
			"Open the conversation",
		);
	});

	it("shows a loading mark, and the core's message when loading fails", () => {
		expect(renderToStaticMarkup(createElement(PageLoading))).toContain(
			'aria-label="Loading"',
		);
		const failed = renderToStaticMarkup(
			createElement(PageError, {
				error: new ApiError("internal", "The core is down.", 500),
			}),
		);
		expect(failed).toContain("The core is down.");
		expect(failed).toContain("Try again");
	});
});

describe("approvals as list and detail", () => {
	it("lists every ask and shows the first in full, with what each choice does", () => {
		const out = html([
			approval(),
			approval({ id: "apv_2", tool: "web.read_page", effect: "read" }),
		]);
		expect(out).toContain('role="tablist"');
		expect(out.match(/<li/g)?.length).toBe(2);
		expect(out).toContain("What it would do");
		expect(out).toContain("What each choice does");
		expect(out).toContain("Support bot goes ahead once");
	});

	it("leaves out the choices on an ask you can't decide", () => {
		expect(html([approval({ can_decide: false })])).not.toContain(
			"What each choice does",
		);
	});
});
