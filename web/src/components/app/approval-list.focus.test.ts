// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Approval } from "#/lib/api/index.ts";
import { ApprovalList } from "./approval-list.tsx";

// A decision without the network: the button reports its outcome, as the real one does once it holds.
vi.mock("#/components/agent/decide.tsx", () => ({
	Decide: ({ onDecided }: { onDecided?: (o: string) => void }) =>
		createElement(
			"button",
			{ type: "button", onClick: () => onDecided?.("Approved") },
			"Approve",
		),
	ApprovalDetails: () => null,
}));
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({ children }: { children: string }) =>
		createElement("a", null, children),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ask = (id: string, over: Partial<Approval> = {}): Approval => ({
	id,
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

let host: HTMLElement;
afterEach(() => host?.remove());

it("switching tab right after a decision keeps focus on the tab, not the next ask's heading", async () => {
	host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const decided = [ask("apv_9", { state: "approved", can_decide: false })];
	await act(async () => {
		root.render(
			createElement(ApprovalList, {
				approvals: [ask("apv_1"), ask("apv_2")],
				decided,
				me: "mem_2",
			}),
		);
	});
	// Decide, then switch tab before the reload takes the decided ask out of the list.
	const approve = [...host.querySelectorAll("button")].find(
		(b) => b.textContent === "Approve",
	);
	await act(async () => approve?.click());
	const decidedTab = host.querySelector<HTMLButtonElement>(
		'[data-tab="decided"]',
	);
	await act(async () => {
		decidedTab?.focus();
		decidedTab?.click();
	});
	expect(document.activeElement).toBe(decidedTab);
	await act(async () => root.unmount());
});
