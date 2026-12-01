// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Approval,
	Conversation,
	ConversationEvent,
	InboxItem,
} from "#/lib/api/index.ts";

// Each chat's stream, by id, so a test speaks for the core.
const streams = vi.hoisted(
	() => new Map<string, (e: ConversationEvent) => void>(),
);
vi.mock("#/lib/conversation-stream.ts", () => ({
	listen: (id: string, fn: (e: ConversationEvent) => void) => {
		streams.set(id, fn);
		return {
			stop: () => streams.delete(id),
			pause: () => {},
			resume: () => {},
		};
	},
}));
// A link as the router would write its address, so the test reads where each one goes.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		to,
		params = {},
		search,
		children,
		...rest
	}: {
		to: string;
		params?: Record<string, string>;
		search?: unknown;
		children: ReactNode;
	}) =>
		createElement(
			"a",
			{
				...rest,
				href:
					Object.entries(params).reduce(
						(path, [k, v]) => path.replace(`$${k}`, v),
						to,
					) +
					(search && typeof search === "object"
						? `?${new URLSearchParams(search as Record<string, string>)}`
						: ""),
			},
			children,
		),
}));

const { HomeHeader } = await import("./home-header.tsx");
const { NeedsYouCard } = await import("./needs-you-card.tsx");
const { WorkingNow } = await import("./working-now.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	streams.clear();
});
const show = (node: ReactNode) => act(() => root.render(node));
const text = () => host.textContent ?? "";

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

describe("Home's header", () => {
	it("gives owners and admins the Me and Whole org switch", () => {
		const onScope = vi.fn();
		show(
			createElement(HomeHeader, {
				name: "Ada Brennan",
				canSeeOrg: true,
				scope: "me",
				onScope,
			}),
		);
		const buttons = [...host.querySelectorAll("fieldset button")];
		expect(buttons.map((b) => b.textContent)).toEqual(["Me", "Whole org"]);
		expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
		act(() => (buttons[1] as HTMLButtonElement).click());
		expect(onScope).toHaveBeenCalledWith("org");
		expect(text()).toContain("Manage access");
	});

	it("shows a member no switch", () => {
		show(
			createElement(HomeHeader, {
				name: "Ada Brennan",
				canSeeOrg: false,
				scope: "me",
				onScope: () => {},
			}),
		);
		expect(host.querySelector("fieldset")).toBeNull();
		expect(text()).not.toContain("Whole org");
		expect(text()).toMatch(/^Good (morning|afternoon|evening), Ada$/);
	});
});

const approval = (id: string, min: number): Approval => ({
	id,
	agent: {
		id: "agt_support",
		name: "Support bot",
		kind: "team",
		owner: { id: "team_support", name: "Support" },
		enabled: true,
	},
	tool: "web.submit_form",
	args: { url: "https://help.acme.com/tickets/4821" },
	effect: "write",
	requested_by: { id: "priya", name: "Priya", email: null },
	requested_at: at(min),
	expires_at: at(55),
	state: "pending",
	decided_by: null,
	decided_at: null,
	can_decide: true,
	conversation: null,
});

const inboxItem = (id: string, min: number): InboxItem => ({
	id,
	type: id.split(":")[0] as InboxItem["type"],
	tab: "needs_you",
	created_at: at(min),
	expires_at: at(55),
	agent: { id: "agt_support", name: "Support bot" },
	owner: null,
	team: null,
	summary: "Approve web.submit_form",
	tool: "web.submit_form",
	grant: null,
	link: null,
	resolution: null,
});

describe("Needs you on Home", () => {
	it("shows the newest three with the inbox's count, never a line saying nothing waits", () => {
		const approvals = [1, 2, 3, 4].map((n) => approval(`apv_${n}`, -n));
		const items = [1, 2, 3, 4].map((n) => inboxItem(`approval:apv_${n}`, -n));
		show(createElement(NeedsYouCard, { items, count: 9, approvals }));
		expect(host.querySelectorAll("li")).toHaveLength(3);
		// the inbox's count, as the rail's badge, though only a page of items loaded
		expect(host.querySelector("h2 + span")?.textContent).toBe("9");
		expect(host.querySelector("li")?.textContent).toContain(
			"Submit a form on help.acme.com",
		);
		expect(text()).not.toMatch(/Nothing/);
		expect(host.querySelector("li a")?.getAttribute("href")).toBe(
			"/needs-you?type=approvals",
		);
		expect(
			[...host.querySelectorAll("a")].some(
				(a) =>
					a.textContent === "Open all" &&
					a.getAttribute("href") === "/needs-you",
			),
		).toBe(true);
	});

	it("opens a failed run or an ending grant on its own chip", () => {
		show(
			createElement(NeedsYouCard, {
				items: [
					{
						...inboxItem("run_failed:run_1", -1),
						summary: "A scheduled run of your agent failed",
					},
				],
				approvals: [],
			}),
		);
		expect(text()).toContain("A scheduled run of your agent failed");
		expect(host.querySelector("li a")?.getAttribute("href")).toBe(
			"/needs-you?type=runs",
		);
		// the list's length when the count didn't load
		expect(host.querySelector("h2 + span")?.textContent).toBe("1");
	});

	it("says nothing needs you only when nothing does, and an outage isn't nothing", () => {
		show(createElement(NeedsYouCard, { items: [], approvals: [] }));
		expect(text()).toContain("Nothing needs you.");
		show(createElement(NeedsYouCard, { items: null, approvals: [] }));
		expect(text()).not.toContain("Nothing needs you");
		expect(host.querySelector("[role=alert]")).not.toBeNull();
	});

	it("adds the org's waiting asks under Whole org", () => {
		show(
			createElement(NeedsYouCard, { items: [], approvals: [], orgWaiting: 2 }),
		);
		expect(text()).toContain("2 asks wait for an OK across the org");
	});
});

const chat = (id: string, more: Partial<Conversation>): Conversation => ({
	id,
	title: `Chat ${id}`,
	state: "idle",
	channel: "web",
	continued_from: null,
	pinned: false,
	archived: false,
	created_at: at(-2),
	updated_at: at(-1),
	...more,
});
const say = (id: string, e: ConversationEvent) =>
	act(() => streams.get(id)?.(e));
// the row trusts the stream once its replay has gone quiet
const settle = () => act(() => new Promise((r) => setTimeout(r, 450)));

describe("Working now", () => {
	it("shows a running chat with your agent's name, its current step and its time", async () => {
		show(
			createElement(WorkingNow, {
				conversations: [chat("a", { state: "working" })],
				agent: "Atlas",
			}),
		);
		say("a", { id: 1, kind: "message", role: "user", text: "Read it" });
		say("a", { id: 2, kind: "tool", name: "web.read_page", status: "running" });
		await settle();
		expect(text()).toContain("Chat a");
		expect(text()).toContain("Atlas · Running: Reading a web page");
		// the first turn started with the chat, two minutes ago
		expect(text()).toContain("2 min");
		expect(text()).not.toContain("agt_");
	});

	it("follows the chat's stream when the list still calls it idle", async () => {
		show(
			createElement(WorkingNow, {
				conversations: [chat("b", { state: "idle" })],
				agent: "Atlas",
			}),
		);
		expect(text()).toContain("Nothing is running");
		say("b", { id: 1, kind: "message", role: "user", text: "Read it" });
		await settle();
		expect(text()).toContain("Atlas · Running: Thinking");
		expect(text()).not.toContain("Nothing is running");
	});

	it("drops a chat once its stream says the turn is done", async () => {
		show(
			createElement(WorkingNow, {
				conversations: [chat("c", { state: "working" })],
				agent: "Atlas",
			}),
		);
		expect(text()).toContain("Chat c");
		say("c", { id: 1, kind: "message", role: "user", text: "Read it" });
		say("c", { id: 2, kind: "done" });
		await settle();
		expect(text()).not.toContain("Chat c");
		expect(text()).toContain("Nothing is running");
	});

	it("lists every running chat, past the three whose streams it holds", async () => {
		show(
			createElement(WorkingNow, {
				conversations: ["e", "f", "g", "h"].map((id, i) =>
					chat(id, { state: "working", updated_at: at(-1 - i) }),
				),
				agent: "Atlas",
			}),
		);
		await settle();
		// the core allows five streams a person, so Home holds three
		expect(streams.size).toBe(3);
		for (const id of ["e", "f", "g", "h"])
			expect(text()).toContain(`Chat ${id}`);
		expect(host.querySelector("h2 + span")?.textContent).toBe("4");
		expect(text()).not.toContain("Nothing is running");
		// the fourth goes by the list, which can't say its step or when its turn began
		expect(host.querySelectorAll("li")[3]?.textContent).toContain(
			"Atlas · Running: Thinking",
		);
	});

	it("says waiting for your OK while it holds on an ask", async () => {
		show(
			createElement(WorkingNow, {
				conversations: [chat("d", { state: "waiting" })],
				agent: "Atlas",
			}),
		);
		await settle();
		expect(text()).toContain("Atlas · Waiting for you");
	});
});
