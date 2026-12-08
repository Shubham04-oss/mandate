// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval, MemberRequest, PendingItem } from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({ answer: vi.fn() }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { requests: { answer: api.answer } } };
});
// A decision without the network: the button reports its outcome, as the real one does once it holds.
vi.mock("#/components/agent/decide.tsx", () => ({
	Decide: ({ onDecided }: { onDecided?: (o: string) => void }) =>
		createElement(
			"button",
			{ type: "button", onClick: () => onDecided?.("Approved") },
			"Approve",
		),
}));
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({ children }: { children: ReactNode }) =>
		createElement("a", null, children),
	useRouter: () => ({ invalidate: vi.fn() }),
	useNavigate: () => vi.fn(),
	getRouteApi: () => ({
		useLoaderData: () => ({ me: { person: { id: "mem_ana" } } }),
	}),
}));

const { NeedsYouAction, PANEL_ASKS } = await import("./header-actions.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const later = () => new Date(Date.now() + 3_600_000).toISOString();

const ask = (id: string, asker: string): Approval => ({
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
	requested_by: { id: `mem_${asker}`, name: asker, email: null },
	requested_at: new Date().toISOString(),
	expires_at: later(),
	state: "pending",
	decided_by: null,
	decided_at: null,
	can_decide: true,
	conversation: null,
});

const question = (id: string, from: string, text: string): MemberRequest => ({
	id,
	state: "waiting",
	from: { id: from.toLowerCase(), name: from },
	to: { id: "ana", name: "Ana" },
	agent: { id: "op", name: "Operator" },
	question: text,
	created_at: new Date().toISOString(),
	expires_at: later(),
});

const priya = ask("apv_1", "Priya");
const dev = ask("apv_2", "Dev");
const bo = question("req_1", "Bo", "Is the deck ready?");
const cy = question("req_2", "Cy", "Lunch on Friday?");

let host: HTMLElement;
let root: Root;

beforeEach(() => api.answer.mockReset());

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

function show(
	waiting: Approval[],
	requests: MemberRequest[],
	handoffs: PendingItem[] = [],
) {
	return act(async () => {
		root.render(createElement(NeedsYouAction, { waiting, requests, handoffs }));
	});
}

/** Renders the tray and opens its panel, as a click on the header icon does. */
async function open(
	waiting: Approval[],
	requests: MemberRequest[],
	handoffs: PendingItem[] = [],
) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await show(waiting, requests, handoffs);
	await act(async () =>
		host.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click(),
	);
}

const rows = () => [...host.querySelectorAll("ul > li")];
const said = () => host.querySelector("output")?.textContent;

async function reply(to: string, text: string) {
	const label = [...host.querySelectorAll("label")].find(
		(l) => l.textContent === `Answer ${to}`,
	);
	const input = host.querySelector<HTMLInputElement>(
		`[id="${label?.htmlFor}"]`,
	);
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, text);
		input?.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const send = [...(input?.form?.querySelectorAll("button") ?? [])].find(
		(b) => b.textContent === "Send",
	);
	await act(async () => send?.click());
}

describe("the needs-you tray", () => {
	it("counts asks and questions together, asks first, and links the rest", async () => {
		const ed = question("req_3", "Ed", "Budget?");
		await open([priya, dev], [bo, cy, ed]);
		const trigger = host.querySelector("button[aria-expanded]");
		expect(trigger?.getAttribute("aria-label")).toBe("5 need you");
		// no count on the icon (ORY-319): it turns gold instead
		expect(trigger?.textContent).toBe("");
		expect(trigger?.querySelector("svg")?.getAttribute("class")).toContain(
			"text-gold-text",
		);
		expect(rows()).toHaveLength(PANEL_ASKS);
		const [first, second, third, fourth] = rows();
		expect(first.textContent).toContain("Support bot · asked by Priya");
		expect(first.querySelector("button")?.textContent).toBe("Approve");
		expect(second.textContent).toContain("asked by Dev");
		expect(third.textContent).toContain("Bo asks");
		expect(third.textContent).toContain("Is the deck ready?");
		expect(third.querySelector("input")).not.toBeNull();
		expect(fourth.textContent).toContain("Cy asks");
		expect(host.textContent).not.toContain("Budget?");
		expect(host.textContent).toContain("1 more");
	});

	it("counts a browser handed to you with asks and questions, and links to take it over", async () => {
		const handoff: PendingItem = {
			id: "tsk_1",
			kind: "tool_task",
			state: "waiting",
			created_at: new Date().toISOString(),
			expires_at: later(),
			session: "brs_1",
			host: "portal.acme.com",
		};
		await open([priya], [bo], [handoff]);
		const trigger = host.querySelector("button[aria-expanded]");
		expect(trigger?.getAttribute("aria-label")).toBe("3 need you");
		const [, second, third] = rows();
		expect(second.textContent).toContain("Your agent handed you the browser");
		expect(second.textContent).toContain("portal.acme.com");
		expect(second.querySelector("a")?.textContent).toBe("Take over");
		expect(third.textContent).toContain("Bo asks");
		// everything waiting, one link away
		expect([...host.querySelectorAll("a")].map((a) => a.textContent)).toContain(
			"All in Needs you",
		);
	});

	it("is there for a handoff alone", async () => {
		await open(
			[],
			[],
			[
				{
					id: "tsk_1",
					kind: "tool_task",
					state: "waiting",
					created_at: new Date().toISOString(),
					expires_at: later(),
					session: "brs_1",
					host: null,
				},
			],
		);
		expect(
			host.querySelector("button[aria-expanded]")?.getAttribute("aria-label"),
		).toBe("1 need you");
		expect(rows()[0].textContent).toContain("A site");
	});

	it("is there for questions alone", async () => {
		await open([], [bo]);
		expect(
			host.querySelector("button[aria-expanded]")?.getAttribute("aria-label"),
		).toBe("1 need you");
		expect(rows()).toHaveLength(1);
	});
});

describe("focus after an action", () => {
	it("lands on the row that took the handled one's place, never on a button", async () => {
		await open([priya, dev], [bo, cy]);
		await act(async () => rows()[0].querySelector("button")?.click());
		// the reload takes the decided ask out
		await show([dev], [bo, cy]);
		expect(said()).toBe("Approved");
		expect(document.activeElement).toBe(rows()[0]);
		expect(rows()[0].textContent).toContain("asked by Dev");
	});

	it("lands on the new last row when the last one is answered", async () => {
		api.answer.mockResolvedValue(undefined);
		await open([dev], [bo, cy]);
		await reply("Cy", "Yes");
		expect(api.answer).toHaveBeenCalledWith("req_2", {
			action: "self",
			text: "Yes",
			audience: "asker",
		});
		await show([dev], [bo]);
		expect(said()).toBe("You answered Cy.");
		expect(document.activeElement).toBe(rows()[1]);
		expect(rows()[1].textContent).toContain("Is the deck ready?");
	});
});
