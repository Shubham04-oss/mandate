// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Approval, MemberRequest, PendingItem } from "#/lib/api/index.ts";
import type { NeedsYouTab, NeedsYouType } from "#/lib/needs-you.ts";

const mocks = vi.hoisted(() => ({
	approve: vi.fn(),
	deny: vi.fn(),
	answer: vi.fn(),
	decline: vi.fn(),
	delegate: vi.fn(),
	cancel: vi.fn(),
	invalidate: vi.fn(),
	navigate: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			approvals: { approve: mocks.approve, deny: mocks.deny },
			requests: {
				answer: mocks.answer,
				decline: mocks.decline,
				delegate: mocks.delegate,
			},
			pending: { cancel: mocks.cancel },
		},
	};
});
// A link as the router would write its address, so the test reads where each one goes.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		to,
		params = {},
		children,
		...rest
	}: {
		to: string;
		params?: Record<string, string>;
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
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
	useNavigate: () => mocks.navigate,
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const { NeedsYouList } = await import("./needs-you-list.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

const approval = (id: string, more: Partial<Approval> = {}): Approval => ({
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
	requested_at: at(-1),
	expires_at: at(55),
	state: "pending",
	decided_by: null,
	decided_at: null,
	can_decide: true,
	conversation: null,
	...more,
});
const request = (
	id: string,
	more: Partial<MemberRequest> = {},
): MemberRequest => ({
	id,
	state: "waiting",
	from: { id: "priya", name: "Priya" },
	to: { id: "ada", name: "Ada" },
	agent: { id: "agt_priya", name: "Priya's agent" },
	question: "Is the Q4 deck final?",
	created_at: at(-10),
	expires_at: at(60 * 20),
	...more,
});
const handoff: PendingItem = {
	id: "tsk_1",
	kind: "tool_task",
	state: "waiting",
	created_at: at(-5),
	expires_at: at(25),
	session: "brs_1",
	host: "portal.acme.com",
};
const asked: PendingItem = {
	id: "req_sent",
	kind: "member_request",
	state: "waiting",
	created_at: at(-30),
	expires_at: at(60 * 23),
};
const sent = request("req_sent", {
	from: { id: "ada", name: "Ada" },
	to: { id: "kenji", name: "Kenji" },
	question: "Has legal signed off?",
	created_at: at(-30),
});

/** One of each: three that need you, three only for your information. */
const everything = {
	approvals: [
		approval("apv_1"),
		approval("apv_theirs", {
			can_decide: false,
			requested_by: { id: "ada", name: "Ada", email: null },
			requested_at: at(-40),
		}),
	],
	pending: [handoff, asked],
	inbox: [
		request("req_in"),
		request("req_drafting", {
			state: "working",
			question: "Can you send the renewal terms?",
			created_at: at(-20),
			conversation: "cnv_draft",
		}),
	],
	sent: [sent],
};

let host: HTMLElement;
let root: Root;
const onView = vi.fn();

beforeEach(() => {
	for (const f of [...Object.values(mocks), onView]) f.mockReset();
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function show(
	props: Partial<Omit<typeof everything, "inbox">> & {
		inbox?: MemberRequest[] | null;
		tab?: NeedsYouTab;
		type?: NeedsYouType;
		open?: string;
	} = {},
) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			createElement(NeedsYouList, {
				...everything,
				tab: "you",
				me: "ada",
				onView,
				...props,
			}),
		),
	);
}

const rows = () => [...host.querySelectorAll<HTMLButtonElement>("li > button")];
const titles = () =>
	rows().map((r) => r.querySelector("span > span")?.textContent);
const button = (text: string, within: ParentNode = host) =>
	[...within.querySelectorAll<HTMLButtonElement>("button")].find(
		(b) => b.textContent === text,
	);
const detail = () => host.querySelector("article");

describe("the Needs you page", () => {
	it("lists approvals, handoffs and questions that need you in one list, newest first", async () => {
		await show();
		expect(titles()).toEqual([
			"Submit a form on help.acme.com",
			"Your agent handed you the browser",
			"Is the Q4 deck final?",
		]);
		const [ask, browser, question] = rows();
		expect(ask.textContent).toContain("Priya · Support bot");
		expect(ask.textContent).toContain("55 min left");
		expect(browser.textContent).toContain("Your agent · portal.acme.com");
		expect(question.textContent).toContain("Priya · Priya's agent");
		const tab = host.querySelector('[role=tab][aria-selected="true"]');
		expect(tab?.textContent).toBe("Needs you3");
	});

	it("keeps what waits on your agent or on others under For your information only", async () => {
		await show({ tab: "fyi" });
		expect(titles()).toEqual([
			"Can you send the renewal terms?",
			"Has legal signed off?",
			"Submit a form on help.acme.com",
		]);
		expect(rows()[0].textContent).toContain("Your agent is drafting");
		expect(rows()[1].textContent).toContain(
			"Your agent asked Kenji · Waiting for an answer",
		);
		expect(rows()[2].textContent).toContain("Waiting for an approver");
		expect(host.textContent).not.toContain("Is the Q4 deck final?");
	});

	it("narrows the list to a type chip, and keeps tab and chip in the address", async () => {
		await show({ type: "questions" });
		expect(titles()).toEqual(["Is the Q4 deck final?"]);
		expect(button("Questions")?.getAttribute("aria-pressed")).toBe("true");
		await act(async () => button("Approvals")?.click());
		expect(onView).toHaveBeenLastCalledWith({ type: "approvals" });
		await act(async () => button("All")?.click());
		expect(onView).toHaveBeenLastCalledWith({});
		const fyi = host.querySelector<HTMLButtonElement>('[data-tab="fyi"]');
		await act(async () => fyi?.click());
		expect(onView).toHaveBeenLastCalledWith({ type: "questions", view: "fyi" });
	});

	it("approves from the page and says so", async () => {
		mocks.approve.mockResolvedValue(approval("apv_1", { state: "approved" }));
		await show();
		// the newest is shown first, with its own detail and choice
		expect(detail()?.getAttribute("aria-label")).toBe(
			"Submit a form on help.acme.com",
		);
		await act(async () => button("Approve", detail() ?? host)?.click());
		expect(mocks.approve).toHaveBeenCalledWith("apv_1");
		// asked outside a conversation: nothing to open
		expect(mocks.toast.mock.calls.at(-1)).toEqual([
			"Approved. Support bot will carry on.",
		]);
		expect(host.querySelector("output.sr-only")?.textContent).toBe(
			"Approved. Support bot will carry on.",
		);
	});

	it("denies from the page and says so", async () => {
		mocks.deny.mockResolvedValue(approval("apv_1", { state: "denied" }));
		await show({ type: "approvals" });
		await act(async () => button("Deny", detail() ?? host)?.click());
		expect(mocks.deny).toHaveBeenCalledWith("apv_1");
		expect(mocks.toast.mock.calls.at(-1)).toEqual(["Denied."]);
	});

	it("leads back to the conversation that asked, once approved", async () => {
		const own = approval("apv_own", {
			agent: {
				id: "agt_ada",
				name: "Atlas",
				kind: "personal",
				owner: { id: "ada", name: "Ada" },
				enabled: true,
			},
			requested_by: { id: "ada", name: "Ada", email: null },
			conversation: "cnv_ada",
		});
		mocks.approve.mockResolvedValue({ ...own, state: "approved" });
		await show({ approvals: [own], type: "approvals" });
		await act(async () => button("Approve", detail() ?? host)?.click());
		const [text, options] = mocks.toast.mock.calls.at(-1) ?? [];
		expect(text).toBe("Approved. Atlas will carry on.");
		expect(options.action.label).toBe("Open the conversation");
		await act(async () => options.action.onClick());
		expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_ada" },
		});
	});

	it("offers no conversation the decider can't open", async () => {
		// Priya's chat with a team bot: the core shows a conversation only to the one who asked
		const theirs = approval("apv_1", { conversation: "cnv_priya" });
		mocks.approve.mockResolvedValue({ ...theirs, state: "approved" });
		await show({ approvals: [theirs], type: "approvals" });
		await act(async () => button("Approve", detail() ?? host)?.click());
		expect(mocks.toast.mock.calls.at(-1)).toEqual([
			"Approved. Support bot will carry on.",
		]);
	});

	it("answers, hands over or declines a question from the page, and says so", async () => {
		mocks.answer.mockResolvedValue(undefined);
		mocks.decline.mockResolvedValue(undefined);
		mocks.delegate.mockResolvedValue({ conversation: "cnv_new" });
		await show({ type: "questions" });
		const field = detail()?.querySelector("input") as HTMLInputElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(field, "Yes, it's final");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Send", detail() ?? host)?.click());
		expect(mocks.answer).toHaveBeenCalledWith(
			"req_in",
			"Yes, it's final",
			"asker",
		);
		expect(mocks.toast).toHaveBeenLastCalledWith("You answered Priya.");

		await act(async () => button("Decline", detail() ?? host)?.click());
		expect(mocks.decline).toHaveBeenCalledWith("req_in");
		expect(mocks.toast).toHaveBeenLastCalledWith(
			"You declined Priya's request.",
		);

		await act(async () =>
			button("Let my agent draft it", detail() ?? host)?.click(),
		);
		expect(mocks.delegate).toHaveBeenCalledWith("req_in");
		expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_new" },
		});
		expect(mocks.toast).toHaveBeenLastCalledWith(
			"Your agent is drafting an answer.",
		);
		// the request's own page still opens, for an answer to the whole thread
		const full = [...(detail()?.querySelectorAll("a") ?? [])].find(
			(a) => a.textContent === "Open the full request",
		);
		expect(full?.getAttribute("href")).toBe("/requests/req_in");
	});

	it("links a handoff to taking over the browser", async () => {
		await show({ type: "handoffs" });
		const take = detail()?.querySelector("a");
		expect(take?.textContent).toBe("Take over");
		expect(take?.getAttribute("href")).toBe("/browser/brs_1");
	});

	it("cancels your agent's question once confirmed, and says so", async () => {
		mocks.cancel.mockResolvedValue(undefined);
		await show({ tab: "fyi", type: "questions" });
		await act(async () => rows()[1].click());
		expect(detail()?.textContent).toContain(
			"Your agent picks this up again once Kenji answers",
		);
		await act(async () => button("Cancel", detail() ?? host)?.click());
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain("Cancel this question?");
		await act(async () => button("Cancel question", document.body)?.click());
		expect(mocks.cancel).toHaveBeenCalledWith("req_sent");
		expect(mocks.toast).toHaveBeenCalledWith("Question cancelled");
	});

	it("opens the approval a channel card links to, in its place in the list", async () => {
		const refund = approval("apv_refund", {
			args: { url: "https://billing.acme.com/refunds/77" },
			requested_at: at(-20),
			requested_by: { id: "ada", name: "Ada", email: null },
			conversation: "cnv_refund",
		});
		await show({
			approvals: [approval("apv_1"), refund],
			type: "approvals",
			open: "apv_refund",
		});
		expect(titles()).toEqual([
			"Submit a form on help.acme.com",
			"Submit a form on billing.acme.com",
		]);
		expect(rows()[1].getAttribute("aria-current")).toBe("true");
		expect(detail()?.getAttribute("aria-label")).toBe(
			"Submit a form on billing.acme.com",
		);
		mocks.approve.mockResolvedValue({ ...refund, state: "approved" });
		await act(async () => button("Approve", detail() ?? host)?.click());
		expect(mocks.approve).toHaveBeenCalledWith("apv_refund");
		// the card's link lands here, so the way back to the chat is offered here too
		const [text, options] = mocks.toast.mock.calls.at(-1) ?? [];
		expect(text).toBe("Approved. Support bot will carry on.");
		await act(async () => options.action.onClick());
		expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_refund" },
		});
	});

	it("shows the list as usual when the linked approval isn't one of yours waiting", async () => {
		// decided, expired, another org's or never there: the core didn't list it, so it can't show
		await show({ type: "approvals", open: "apv_gone" });
		expect(detail()?.getAttribute("aria-label")).toBe(
			"Submit a form on help.acme.com",
		);
		expect(rows()[0].getAttribute("aria-current")).toBe("true");
		// waiting on another approver: under For your information, not shown as yours to decide
		await act(async () => root.unmount());
		host.remove();
		await show({ type: "approvals", open: "apv_theirs" });
		expect(titles()).toEqual(["Submit a form on help.acme.com"]);
		expect(detail()?.textContent).not.toContain("Ada");
	});

	it("says when nothing needs you, and what a chip hides", async () => {
		await show({ approvals: [], pending: [], inbox: [], sent: [] });
		expect(host.textContent).toContain("Nothing needs you right now.");
		expect(detail()).toBeNull();
		await act(async () => root.unmount());
		host.remove();
		await show({
			approvals: [],
			pending: [],
			inbox: [],
			sent: [],
			type: "approvals",
		});
		expect(host.textContent).toContain("No approvals need you right now.");
	});

	it("says when questions couldn't load, still lists the rest, and tries again", async () => {
		await show({ inbox: null });
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Questions for you couldn't be loaded.",
		);
		expect(titles()).toEqual([
			"Submit a form on help.acme.com",
			"Your agent handed you the browser",
		]);
		await act(async () => button("Try again")?.click());
		expect(mocks.invalidate).toHaveBeenCalled();
		// an empty list isn't claimed while a part is missing
		await act(async () => root.unmount());
		host.remove();
		await show({ approvals: [], pending: [], inbox: null, sent: [] });
		expect(host.textContent).not.toContain("Nothing needs you right now.");
	});
});

const viewport = (width: number, height: number) =>
	(
		window as unknown as {
			happyDOM: { setViewport: (v: { width: number; height: number }) => void };
		}
	).happyDOM.setViewport({ width, height });
const frame = () =>
	act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
const list = () =>
	host.querySelector<HTMLElement>("section[aria-labelledby=needs-you-h]");

describe("the Needs you page on a phone (375 px)", () => {
	const scroll = vi.fn();
	const had = HTMLElement.prototype.scrollIntoView;
	beforeEach(() => {
		viewport(375, 812);
		scroll.mockClear();
		HTMLElement.prototype.scrollIntoView = scroll;
	});
	afterEach(() => {
		HTMLElement.prototype.scrollIntoView = had;
		viewport(1024, 768);
	});

	it("shows the list alone, and a tapped item as its own view instead of under the list", async () => {
		await show();
		expect(list()?.hidden).toBe(false);
		expect(titles()).toHaveLength(3);
		expect(detail()).toBeNull();

		await act(async () => rows()[1].click());
		await frame();
		// the item in place of the list, with the way back above it, brought to the top and focused
		expect(list()?.hidden).toBe(true);
		expect(detail()?.getAttribute("aria-label")).toBe(
			"Your agent handed you the browser",
		);
		const back = button("Back to the list");
		expect(back).toBeDefined();
		expect(scroll.mock.contexts.at(-1)).toBe(back?.parentElement);
		expect(document.activeElement).toBe(detail()?.querySelector("h3"));
	});

	it("goes back to the list, to the row it came from", async () => {
		await show();
		await act(async () => rows()[2].click());
		await act(async () => button("Back to the list")?.click());
		await frame();
		expect(list()?.hidden).toBe(false);
		expect(detail()).toBeNull();
		expect(document.activeElement).toBe(rows()[2]);
		expect(rows()[2].getAttribute("aria-current")).toBe("true");
	});

	it("opens the approval a channel card links to as its own view", async () => {
		await show({ type: "approvals", open: "apv_1" });
		await frame();
		expect(list()?.hidden).toBe(true);
		expect(detail()?.getAttribute("aria-label")).toBe(
			"Submit a form on help.acme.com",
		);
		expect(scroll.mock.contexts.at(-1)).toBe(
			button("Back to the list")?.parentElement,
		);
	});

	it("keeps the list when the linked approval isn't one of yours waiting", async () => {
		await show({ type: "approvals", open: "apv_gone" });
		expect(list()?.hidden).toBe(false);
		expect(titles()).toEqual(["Submit a form on help.acme.com"]);
		expect(detail()).toBeNull();
	});

	it("goes back to the list once the item is decided", async () => {
		mocks.approve.mockResolvedValue(approval("apv_1", { state: "approved" }));
		await show();
		await act(async () => rows()[0].click());
		await act(async () => button("Approve", detail() ?? host)?.click());
		expect(mocks.approve).toHaveBeenCalledWith("apv_1");
		expect(mocks.toast).toHaveBeenCalledWith(
			"Approved. Support bot will carry on.",
		);
		expect(host.querySelector("output.sr-only")?.textContent).toBe(
			"Approved. Support bot will carry on.",
		);
		expect(list()?.hidden).toBe(false);
		expect(detail()).toBeNull();
	});
});
