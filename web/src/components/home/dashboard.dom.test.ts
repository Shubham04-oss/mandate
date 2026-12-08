// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	Activity,
	Agent,
	Approval,
	Conversation,
	InboxItem,
	Me,
	MemberRequest,
} from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	start: vi.fn(),
	search: {} as { side?: string },
}));

vi.mock("#/components/agent/use-start-conversation.ts", () => ({
	useStartConversation: () => mocks.start,
}));
// the reply component has its own tests: here only that it's the one shown, for which question
vi.mock("#/components/app/request-reply.tsx", () => ({
	ChatAskReply: ({ request }: { request: MemberRequest }) =>
		createElement("div", { "data-reply": request.id }),
}));
// A link as the router would write its address, so the test reads where each one goes.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useNavigate: () => vi.fn(),
	useSearch: ({ select }: { select: (s: typeof mocks.search) => unknown }) =>
		select(mocks.search),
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
				href: Object.entries(params).reduce(
					(path, [k, v]) => path.replace(`$${k}`, v),
					to,
				),
				"data-search": search ? JSON.stringify(search) : undefined,
			},
			children,
		),
}));

const { Dashboard } = await import("./dashboard.tsx");
type Data = Parameters<typeof Dashboard>[0];

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ada = { id: "mem_ada", name: "Ada Lovelace", email: null };
const me: Me = {
	person: ada,
	org: { id: "org_1", name: "Acme", summary: null },
	orgs: [],
	mfa_enabled: false,
	is_admin: false,
	role: "member",
	teams: [],
};
const atlas: Agent = {
	id: "agt_atlas",
	name: "Atlas",
	kind: "personal",
	owner: ada,
	enabled: true,
};
const scout: Agent = {
	id: "agt_scout",
	name: "Scout",
	kind: "team",
	owner: { id: "team_ops", name: "Ops" },
	enabled: true,
};
const chat: Conversation = {
	id: "cnv_1",
	title: "Acme invoice",
	state: "working",
	channel: "web",
	continued_from: null,
	agent: { id: atlas.id, name: "Atlas" },
	pinned: false,
	archived: false,
	created_at: "2026-12-03T09:00:00",
	updated_at: "2026-12-03T09:30:00",
};
const approval: Approval = {
	id: "apv_1",
	agent: atlas,
	tool: "web.submit_form",
	args: { url: "https://help.acme.com/x" },
	effect: "write",
	requested_by: ada,
	requested_at: "2026-12-03T09:00:00Z",
	expires_at: "2026-12-03T10:00:00Z",
	state: "pending",
	decided_by: null,
	decided_at: null,
	can_decide: true,
	conversation: null,
};
const question: MemberRequest = {
	id: "req_1",
	state: "waiting",
	from: { id: "mem_kabir", name: "Kabir" },
	to: { id: ada.id, name: "Ada" },
	agent: { id: "agt_tally", name: "Tally" },
	question: "Should the follow-up mention the late fee?",
	created_at: "2026-12-03T09:00:00Z",
	expires_at: "2026-12-04T09:00:00Z",
};
const inbox = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
	id,
	type: "approval",
	tab: "needs_you",
	created_at: "2026-12-03T09:00:00Z",
	expires_at: null,
	agent: { id: atlas.id, name: "Atlas" },
	owner: null,
	team: null,
	summary: "Submit a form",
	tool: "web.submit_form",
	grant: null,
	link: null,
	resolution: null,
	...over,
});
const asked = inbox("question:req_1", {
	type: "question",
	agent: { id: "agt_tally", name: "Tally" },
	owner: { id: "mem_kabir", name: "Kabir" },
	summary: "A question",
});
const ran: Activity = {
	id: "act_1",
	at: "2026-12-03T17:00:00",
	agent: atlas,
	member: ada,
	tool: "web.read_page",
	decision: "run",
};

const data = (over: Partial<Data> = {}): Data => ({
	me,
	agents: [scout, atlas],
	pending: [approval],
	chats: [chat],
	needs: [inbox("approval:apv_1"), asked],
	needsCount: 2,
	asking: [question],
	activity: [ran],
	today: null,
	homeInbox: { items: [], open: { slack: 0, gmail: 0, linear: 0, github: 0 } },
	since: "2026-12-03T12:00:00",
	picked: "",
	now: new Date("2026-12-03T19:00:00"),
	...over,
});

let host: HTMLElement;
let root: Root;
beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	mocks.start.mockReset().mockResolvedValue(true);
	mocks.search = {};
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

const render = (d: Data) => act(() => root.render(createElement(Dashboard, d)));
const text = () => host.textContent ?? "";
const section = (label: string) =>
	host.querySelector(`section[aria-label="${label}"]`) as HTMLElement;
const click = (el: Element | null | undefined) =>
	act(() => {
		(el as HTMLElement).click();
	});
const button = (label: string, within: ParentNode = host) =>
	[...within.querySelectorAll("button")].find(
		(b) => b.textContent?.trim() === label,
	);

describe("Home's header", () => {
	it("greets the viewer and says what was handled and what needs them", () => {
		render(data());
		expect(text()).toContain("Thursday, 3 December");
		expect(host.querySelector("h1")?.textContent).toBe("Good evening, Ada");
		expect(text()).toContain("Your agents handled 1 thing today. 2 need you.");
	});

	it("leaves out a count that didn't load", () => {
		render(data({ activity: null, needsCount: null }));
		expect(text()).not.toContain("Your agents handled");
		expect(text()).not.toContain("need you.");
	});
});

describe("today's meetings", () => {
	it("sit under the greeting when the calendar is connected", () => {
		render(
			data({
				today: {
					calendar: "connected",
					date: "2026-12-03",
					tz: "UTC",
					now: "2026-12-03T19:00:00Z",
					events: [
						{
							id: "evt_1",
							title: "Acme renewal call",
							withheld: false,
							start: "2026-12-03T15:00:00",
							end: "2026-12-03T15:45:00",
							all_day: false,
							preps: [],
						},
					],
				},
			}),
		);
		expect(
			host.querySelector("header section")?.getAttribute("aria-label"),
		).toBe("Today's meetings");
		expect(host.querySelector("header section")?.textContent).toContain(
			"Acme renewal call",
		);
	});
});

describe("Your agents", () => {
	it("shows only the viewer's own agents, with no count, each opening its chat", () => {
		render(data({ pending: [] }));
		const tiles = [
			...section("Your agents").querySelectorAll("a[aria-label^='Chat']"),
		];
		// the team bot Scout isn't the viewer's: it's asked from the ask box instead
		expect(tiles.map((t) => t.getAttribute("aria-label"))).toEqual([
			"Chat with Atlas, Working",
		]);
		expect(tiles[0].getAttribute("href")).toBe("/agent/cnv_1");
		expect(text()).not.toContain("1 · 1 working");
		expect(text()).not.toContain("New agent");
	});

	it("says an agent waits for approval rather than Idle", () => {
		render(data({ chats: [] }));
		expect(
			section("Your agents")
				.querySelector("a[aria-label^='Chat']")
				?.getAttribute("aria-label"),
		).toBe("Chat with Atlas, Waiting for your approval");
	});

	it("manages them in Settings → Your agent", () => {
		render(data());
		const manage = [...section("Your agents").querySelectorAll("a")].find(
			(a) => a.textContent === "Manage",
		);
		expect(manage?.getAttribute("data-search")).toBe(
			JSON.stringify({ settings: "agent" }),
		);
	});
});

describe("the ask box", () => {
	const type = (value: string) => {
		const input = host.querySelector("form input") as HTMLInputElement;
		act(() => {
			const set = Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set;
			set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};
	const send = () =>
		act(async () => {
			(host.querySelector("form") as HTMLFormElement).requestSubmit();
		});

	it("asks your own agent as itself", async () => {
		render(data());
		expect(host.querySelector("form input")?.getAttribute("placeholder")).toBe(
			"Ask Atlas, or @ a teammate",
		);
		type("Chase Acme");
		await send();
		expect(mocks.start).toHaveBeenCalledWith("Chase Acme", undefined);
	});

	it("asks the agent picked from the pill's menu", async () => {
		render(data());
		click(host.querySelector("button[aria-label^='Asking Atlas']"));
		const items = [...document.querySelectorAll("[role=menuitemradio]")];
		expect(items.map((i) => i.textContent)).toEqual(["Atlas", "Scout"]);
		click(items.find((i) => i.textContent === "Scout"));
		expect(host.querySelector("form input")?.getAttribute("placeholder")).toBe(
			"Ask Scout, or @ a teammate",
		);
		type("Check the queue");
		await send();
		expect(mocks.start).toHaveBeenCalledWith("Check the queue", scout.id);
	});
});

describe("Needs you", () => {
	const card = () =>
		section("Needs you").querySelector("[data-item]") as HTMLElement;

	it("opens an approval on Needs you, with no decision here", () => {
		render(data());
		expect(card().dataset.item).toBe("approval:apv_1");
		expect(card().textContent).toContain("Submit a form on help.acme.com");
		const open = [...card().querySelectorAll("a")].find(
			(a) => a.textContent === "Open",
		);
		expect(open?.getAttribute("href")).toBe("/");
		expect(open?.getAttribute("data-search")).toBe(
			JSON.stringify({ side: "needs", type: "approvals", open: "apv_1" }),
		);
		expect(button("Approve", card())).toBeUndefined();
		expect(button("Deny", card())).toBeUndefined();
		expect(card().querySelector("[data-reply]")).toBeNull();
	});

	it("moves on with Skip for now, and answers a question inline", () => {
		render(data());
		click(button("Skip for now", card()));
		expect(card().dataset.item).toBe("question:req_1");
		expect(card().textContent).toContain(question.question);
		expect(
			card().querySelector("[data-reply]")?.getAttribute("data-reply"),
		).toBe("req_1");
		// back round to the first
		click(button("Skip for now", card()));
		expect(card().dataset.item).toBe("approval:apv_1");
	});

	it("moves focus to the new card's title, not the page's top", async () => {
		render(data());
		click(button("Skip for now", card()));
		await act(() => new Promise((done) => requestAnimationFrame(done)));
		expect(document.activeElement).toBe(card().querySelector("h3"));
	});

	it("queues the others, and a queued one becomes the card", () => {
		render(data());
		const queued = section("Needs you").querySelectorAll("ul button");
		expect(queued).toHaveLength(1);
		expect(queued[0].textContent).toContain(question.question);
		click(queued[0]);
		expect(card().dataset.item).toBe("question:req_1");
	});

	it("isn't there while the right pane shows Needs you", () => {
		mocks.search = { side: "needs" };
		render(data());
		expect(section("Needs you")).toBeNull();
	});

	it("isn't there when nothing waits; the header line says so", () => {
		render(data({ needs: [], needsCount: 0 }));
		expect(section("Needs you")).toBeNull();
		expect(text()).toContain("Nothing needs you.");
	});
});

describe("the feed", () => {
	it("shows what happened while you were away, then your chats", () => {
		render(data());
		const feed = section("Feed");
		expect(
			feed.querySelector("[role=tab][aria-selected=true]")?.textContent,
		).toBe("While you were away");
		expect(feed.querySelector("[role=tabpanel]")?.textContent).toContain(
			"Atlas read a page",
		);
		click(button("Chats", feed));
		const link = feed.querySelector("[role=tabpanel] a");
		expect(link?.getAttribute("href")).toBe("/agent/cnv_1");
		expect(link?.textContent).toContain("Acme invoice");
		expect(link?.textContent).toContain("Atlas · Working");
	});

	it("shows only the tabs with something in them", () => {
		render(data({ activity: [] }));
		const tabs = [...section("Feed").querySelectorAll("[role=tab]")];
		expect(tabs.map((t) => t.textContent)).toEqual(["Chats"]);
		expect(section("Feed").querySelector("[role=tabpanel] a")).not.toBeNull();
	});

	it("leaves activity that didn't load out, like an empty tab", () => {
		render(data({ activity: null }));
		const tabs = [...section("Feed").querySelectorAll("[role=tab]")];
		expect(tabs.map((t) => t.textContent)).toEqual(["Chats"]);
	});

	it("opens on the inbox when your apps brought something in", () => {
		render(
			data({
				homeInbox: {
					items: [
						{
							id: "hin_1",
							app: "slack",
							ref: "x",
							agent: { id: atlas.id, name: "Atlas" },
							from: "Priya",
							subject: null,
							text: "Look over the launch post?",
							note: null,
							url: null,
							state: "open",
							received_at: "2026-12-03T18:00:00",
							conversation: null,
						},
					],
					open: { slack: 1, gmail: 0, linear: 0, github: 0 },
				},
			}),
		);
		const feed = section("Feed");
		expect(
			[...feed.querySelectorAll("[role=tab]")].map((t) => t.textContent),
		).toEqual(["Inbox", "While you were away", "Chats"]);
		expect(feed.querySelector("[role=tabpanel]")?.textContent).toContain(
			"Look over the launch post?",
		);
	});

	it("keeps the inbox tab when it didn't load, for its retry", () => {
		render(data({ homeInbox: null }));
		expect(
			section("Feed").querySelector("[role=tabpanel]")?.textContent,
		).toContain("Your inbox didn't load.");
	});

	it("isn't there when there's nothing to show", () => {
		render(data({ chats: [], activity: [] }));
		expect(section("Feed")).toBeNull();
	});
});
