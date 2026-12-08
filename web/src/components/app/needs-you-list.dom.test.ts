// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AgentThreadDetail,
	ApiError,
	type Approval,
	type InboxCount,
	type InboxItem,
	type MemberRequest,
} from "#/lib/api/index.ts";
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
	getRequest: vi.fn(),
	getBrowser: vi.fn(),
	inboxList: vi.fn(),
	suggestStanding: vi.fn(),
	confirm: vi.fn(),
	declineSuggestion: vi.fn(),
	getThread: vi.fn(),
	review: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			approvals: {
				approve: mocks.approve,
				deny: mocks.deny,
				suggestStanding: mocks.suggestStanding,
			},
			standing: {
				confirm: mocks.confirm,
				decline: mocks.declineSuggestion,
			},
			agentThreads: { get: mocks.getThread, review: mocks.review },
			requests: {
				get: mocks.getRequest,
				answer: mocks.answer,
				decline: mocks.decline,
				delegate: mocks.delegate,
			},
			pending: { cancel: mocks.cancel },
			browser: { get: mocks.getBrowser },
			inbox: { list: mocks.inboxList },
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
const sent = request("req_sent", {
	from: { id: "ada", name: "Ada" },
	to: { id: "kenji", name: "Kenji" },
	question: "Has legal signed off?",
	created_at: at(-30),
});
const requests = new Map(
	[
		request("req_in"),
		request("req_drafting", {
			state: "working",
			question: "Can you send the renewal terms?",
			created_at: at(-20),
			conversation: "cnv_draft",
		}),
		sent,
		request("req_held", {
			state: "working",
			question: "What did Northwind agree to?",
			conversation: "cnv_held",
			draft: { text: "A two-year renewal.", audience: "asker" },
			sources: [
				{
					tool: "composio.gmail.search",
					effect: "read",
					class: "private",
					calls: 1,
				},
			],
		}),
		request("req_auto", {
			state: "answered",
			question: "Where is the Q4 deck?",
			answer: {
				text: "In the shared drive.",
				audience: "asker",
				by: "ada",
				path: "auto",
			},
			sources: [
				{ tool: "web.search", effect: "read", class: "public", calls: 1 },
			],
		}),
		// what the asker's view would be if the core ever sent a draft: never shown to them
		request("req_theirs_held", {
			from: { id: "ada", name: "Ada" },
			to: { id: "kenji", name: "Kenji" },
			state: "working",
			question: "Is the contract signed?",
			draft: { text: "Kenji's private draft", audience: "asker" },
			sources: [
				{
					tool: "composio.gmail.search",
					effect: "read",
					class: "private",
					calls: 1,
				},
			],
		}),
	].map((r) => [r.id, r]),
);

const inbox = (
	id: string,
	more: Partial<InboxItem> & Pick<InboxItem, "summary">,
): InboxItem => ({
	id,
	type: id.split(":")[0] as InboxItem["type"],
	tab: "needs_you",
	created_at: at(-1),
	expires_at: at(55),
	agent: { id: "agt_support", name: "Support bot" },
	owner: null,
	team: null,
	tool: null,
	grant: null,
	link: null,
	resolution: null,
	...more,
});

const heldItem = inbox("question:req_held", {
	summary: "Your agent drafted an answer for you to review",
	agent: { id: "agt_priya", name: "Priya's agent" },
	link: "/requests/req_held",
});
const autoItem = inbox("question:req_auto", {
	tab: "fyi",
	summary: "Your agent answered a teammate's question",
	agent: { id: "agt_priya", name: "Priya's agent" },
	link: "/requests/req_auto",
	expires_at: null,
});
const theirsItem = inbox("question:req_theirs_held", {
	tab: "fyi",
	summary: "Your agent asked a teammate a question",
	agent: { id: "agt_ada", name: "Atlas" },
	link: "/requests/req_theirs_held",
});

/** The core's inbox, as `/v1/inbox` lists it: three that need you, three for your information. */
const everything: InboxItem[] = [
	inbox("approval:apv_1", {
		summary: "Approve web.submit_form",
		tool: "web.submit_form",
		link: "/approvals/apv_1",
	}),
	inbox("handoff:tsk_1", {
		summary: "Your agent handed you the browser",
		created_at: at(-5),
		expires_at: at(25),
		agent: { id: "agt_ada", name: "Atlas" },
		link: "/browser/brs_1",
	}),
	inbox("question:req_in", {
		summary: "A teammate asked you a question",
		created_at: at(-10),
		expires_at: at(60 * 20),
		agent: { id: "agt_priya", name: "Priya's agent" },
		link: "/requests/req_in",
	}),
	inbox("question:req_drafting", {
		tab: "fyi",
		summary: "Your agent is drafting an answer",
		created_at: at(-20),
		agent: { id: "agt_priya", name: "Priya's agent" },
		link: "/agent/cnv_draft",
	}),
	inbox("question:req_sent", {
		tab: "fyi",
		summary: "Your agent asked a teammate a question",
		created_at: at(-30),
		agent: { id: "agt_ada", name: "Atlas" },
		link: "/requests/req_sent",
	}),
	inbox("approval:apv_theirs", {
		tab: "fyi",
		summary: "Waiting for an approver: web.submit_form",
		tool: "web.submit_form",
		created_at: at(-40),
	}),
];
const approvals = [
	approval("apv_1"),
	approval("apv_theirs", {
		can_decide: false,
		requested_by: { id: "ada", name: "Ada", email: null },
		requested_at: at(-40),
	}),
];
const count = (items: InboxItem[]): InboxCount =>
	({
		needs_you: items.filter((i) => i.tab === "needs_you").length,
		fyi: items.filter((i) => i.tab === "fyi").length,
		done: items.filter((i) => i.tab === "done").length,
	}) as InboxCount;
const tabs = { you: "needs_you", fyi: "fyi", done: "done" } as const;
const chips = {
	approvals: "approval",
	questions: "question",
	handoffs: "handoff",
	runs: "run_failed",
	grants: "grant_ending",
} as const;

let host: HTMLElement;
let root: Root;
const onView = vi.fn();

beforeEach(() => {
	for (const f of [...Object.values(mocks), onView]) f.mockReset();
	mocks.getRequest.mockImplementation(async (id: string) => {
		const r = requests.get(id);
		if (!r) throw new Error("not found");
		return r;
	});
	mocks.getBrowser.mockResolvedValue({
		state: "human",
		host: "portal.acme.com",
		expires_at: at(25),
	});
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

/** The page as its loader gives it: the tab's items narrowed to the chip, and the count. */
async function show(
	props: {
		items?: InboxItem[];
		approvals?: Approval[];
		next?: string | null;
		counts?: InboxCount | null;
		tab?: NeedsYouTab;
		type?: NeedsYouType;
		open?: string;
		narrow?: boolean;
	} = {},
) {
	const all = props.items ?? everything;
	const tab = props.tab ?? "you";
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			createElement(NeedsYouList, {
				items: all.filter(
					(i) =>
						i.tab === tabs[tab] &&
						(!props.type || i.type === chips[props.type]),
				),
				next: props.next ?? null,
				counts: props.counts === undefined ? count(all) : props.counts,
				approvals: props.approvals ?? approvals,
				me: "ada",
				onView,
				tab,
				...(props.type ? { type: props.type } : {}),
				...(props.open ? { open: props.open } : {}),
				...(props.narrow ? { narrow: true } : {}),
			}),
		),
	);
	// the opened item's words load after it shows
	await act(async () => {});
}

// each row's own button, not the quick Approve and Deny under it
const rows = () => [
	...host.querySelectorAll<HTMLButtonElement>(
		"li > div > button[aria-expanded]",
	),
];
const titles = () =>
	rows().map((r) => r.querySelector("span > span")?.textContent);
const button = (text: string, within: ParentNode = host) =>
	[...within.querySelectorAll<HTMLButtonElement>("button")].find(
		(b) => b.textContent === text,
	);
const detail = () => host.querySelector("article");

describe("the Needs you page", () => {
	it("lists the inbox's Needs you tab in its order", async () => {
		await show();
		// the inbox carries no question text: the row says what it is, the detail loads the words
		expect(titles()).toEqual([
			"Submit a form on help.acme.com",
			"Your agent handed you the browser",
			"A teammate asked you a question",
		]);
		const [ask, browser, question] = rows();
		expect(ask.textContent).toContain("Priya · Support bot");
		expect(ask.textContent).toContain("55 min left");
		expect(browser.textContent).toContain("Atlas");
		expect(question.textContent).toContain("Priya's agent");
		const tab = host.querySelector('[role=tab][aria-selected="true"]');
		expect(tab?.textContent).toBe("Needs you");
		// nothing but the shown approval's words is read for the list
		expect(mocks.getRequest).not.toHaveBeenCalled();
		expect(mocks.getBrowser).not.toHaveBeenCalled();
	});

	it("shows no counts on its tabs, however many wait (ORY-319)", async () => {
		await show({
			counts: { needs_you: 12, fyi: 4, done: 30 } as InboxCount,
		});
		const badge = (id: string) =>
			host.querySelector(`[data-tab="${id}"]`)?.textContent;
		expect(badge("you")).toBe("Needs you");
		expect(badge("fyi")).toBe("Waiting on others");
		expect(badge("done")).toBe("Done");
	});

	it("keeps what waits on your agent or on others under For your information only", async () => {
		await show({ tab: "fyi" });
		expect(titles()).toEqual([
			"Your agent is drafting an answer",
			"Your agent asked a teammate a question",
			"Submit a form on help.acme.com",
		]);
		expect(rows()[2].textContent).toContain("Waiting for an approver");
		// the first one opened: its question's words loaded for it alone
		expect(mocks.getRequest).toHaveBeenCalledTimes(1);
		expect(mocks.getRequest).toHaveBeenCalledWith("req_drafting");
		expect(detail()?.textContent).toContain("Can you send the renewal terms?");
		expect(detail()?.textContent).toContain("Your agent is drafting");
	});

	it("lists what settled under Done, and how it ended", async () => {
		const settled = inbox("approval:apv_old", {
			tab: "done",
			summary: "web.submit_form approved",
			tool: "web.submit_form",
			created_at: at(-120),
			resolution: {
				how: "approved",
				by: { id: "ada", name: "Ada" },
				at: at(-90),
			},
		});
		await show({ tab: "done", items: [settled] });
		expect(titles()).toEqual(["Submit a form"]);
		expect(rows()[0].textContent).toContain("Approved by Ada");
		// no time left on what's over, and nothing to decide
		expect(rows()[0].textContent).not.toContain("left");
		expect(button("Approve", detail() ?? host)).toBeUndefined();
		expect(detail()?.textContent).toContain("Approved by Ada");
	});

	it("shows a failed run and a grant ending in plain words, with where to go", async () => {
		const items = [
			inbox("run_failed:run_1", {
				summary: "A scheduled run of your agent failed",
				expires_at: null,
				agent: { id: "agt_ada", name: "Atlas" },
				link: "/agent/cnv_run",
			}),
			inbox("grant_ending:grt_1", {
				summary: "Grant for web.submit_form ends soon",
				tool: "web.submit_form",
				created_at: at(-60),
				expires_at: at(60 * 30),
				link: "/?settings=tools",
			}),
		];
		await show({ items });
		expect(titles()).toEqual([
			"A scheduled run of your agent failed",
			"A grant ends soon: Submit a form",
		]);
		const link = (text: string) =>
			[...(detail()?.querySelectorAll("a") ?? [])].find(
				(a) => a.textContent === text,
			);
		expect(link("Open the conversation")?.getAttribute("href")).toBe(
			"/agent/cnv_run",
		);
		await act(async () => rows()[1].click());
		expect(detail()?.textContent).toContain("Renew it in Settings");
		expect(link("Renew in Settings")).toBeDefined();
	});

	it("narrows the list to a linked type, with a way back to everything", async () => {
		await show({ type: "questions" });
		expect(titles()).toEqual(["A teammate asked you a question"]);
		expect(host.textContent).toContain("Only questions");
		await act(async () => button("Show everything")?.click());
		expect(onView).toHaveBeenLastCalledWith({});
		const fyi = host.querySelector<HTMLButtonElement>('[data-tab="fyi"]');
		await act(async () => fyi?.click());
		expect(onView).toHaveBeenLastCalledWith({ type: "questions", view: "fyi" });
	});

	it("shows only the tabs with something in them, and the one open", async () => {
		await show({
			counts: { needs_you: 3, fyi: 0, done: 0 } as InboxCount,
		});
		expect(host.querySelector('[role="tablist"]')).toBeNull();
		await act(async () => root.unmount());
		host.remove();
		await show({
			counts: { needs_you: 3, fyi: 0, done: 5 } as InboxCount,
		});
		const tabs = [...host.querySelectorAll("[role=tab]")].map((t) =>
			t.getAttribute("data-tab"),
		);
		expect(tabs).toEqual(["you", "done"]);
	});

	it("opens a question an email links to", async () => {
		await show({ type: "questions", open: "req_in" });
		expect(mocks.getRequest).toHaveBeenCalledWith("req_in");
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
		await show({
			approvals: [own],
			items: [
				inbox("approval:apv_own", { summary: "Approve web.submit_form" }),
			],
		});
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
		expect(mocks.getRequest).toHaveBeenCalledWith("req_in");
		expect(detail()?.querySelector("h3")?.textContent).toBe(
			"Is the Q4 deck final?",
		);
		const field = detail()?.querySelector("input") as HTMLInputElement;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(field, "Yes, it's final");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Send", detail() ?? host)?.click());
		expect(mocks.answer).toHaveBeenCalledWith("req_in", {
			action: "self",
			text: "Yes, it's final",
			audience: "asker",
		});
		expect(mocks.toast).toHaveBeenLastCalledWith("You answered Priya.");

		// an answered question leaves the list, so each choice is tried on it afresh
		const again = async () => {
			await act(async () => root.unmount());
			host.remove();
			await show({ type: "questions" });
		};
		await again();
		await act(async () => button("Decline", detail() ?? host)?.click());
		expect(mocks.decline).toHaveBeenCalledWith("req_in");
		expect(mocks.toast).toHaveBeenLastCalledWith(
			"You declined Priya's request.",
		);

		await again();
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
	});

	it("shows a draft held for you, what it used, and sends it from the page", async () => {
		mocks.answer.mockResolvedValue(undefined);
		await show({ items: [heldItem] });
		expect(titles()).toEqual([
			"Your agent drafted an answer for you to review",
		]);
		expect(mocks.getRequest).toHaveBeenCalledWith("req_held");
		const d = detail() ?? host;
		expect(d.querySelector("h3")?.textContent).toBe(
			"What did Northwind agree to?",
		);
		expect(d.textContent).toContain("A two-year renewal.");
		expect(d.textContent).toContain("composio.gmail.search · private to you");
		for (const label of ["Send as is", "Edit", "Write my own", "Decline"])
			expect(button(label, d)).toBeDefined();
		// it waits on you, not on your agent's chat
		expect(d.textContent).not.toContain("Your agent is drafting");
		await act(async () => button("Send as is", d)?.click());
		expect(mocks.answer).toHaveBeenCalledWith("req_held", { action: "send" });
		expect(mocks.toast).toHaveBeenLastCalledWith("You answered Priya.");
	});

	it("tells you your agent answered on its own, and what went", async () => {
		await show({ items: [autoItem], tab: "fyi" });
		const d = detail() ?? host;
		expect(d.querySelector("h3")?.textContent).toBe("Where is the Q4 deck?");
		expect(d.textContent).toContain("In the shared drive.");
		expect(d.textContent).toContain("Your agent answered at once");
		expect(button("Send as is", d)).toBeUndefined();
		// the answer is here; only the whole request is a page of its own
		expect([...d.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
			"Open the full request",
		]);
	});

	it("never shows the asker a draft or what it used", async () => {
		await show({ items: [theirsItem], tab: "fyi" });
		const d = detail() ?? host;
		expect(d.querySelector("h3")?.textContent).toBe("Is the contract signed?");
		expect(d.textContent).not.toContain("Kenji's private draft");
		expect(d.textContent).not.toContain("composio.gmail.search");
		expect(button("Send as is", d)).toBeUndefined();
	});

	it("links a handoff to taking over the browser, and names its site once it loads", async () => {
		await show({ type: "handoffs" });
		const take = detail()?.querySelector("a");
		expect(take?.textContent).toBe("Take over");
		expect(take?.getAttribute("href")).toBe("/browser/brs_1");
		expect(mocks.getBrowser).toHaveBeenCalledWith("brs_1");
		expect(detail()?.textContent).toContain("Your agent · portal.acme.com");
	});

	it("says when an opened question couldn't load, and tries again", async () => {
		mocks.getRequest.mockRejectedValueOnce(new Error("down"));
		await show({ type: "questions" });
		expect(detail()?.querySelector("[role=alert]")?.textContent).toBe(
			"This question couldn't be loaded.",
		);
		await act(async () => button("Try again", detail() ?? host)?.click());
		await act(async () => {});
		expect(mocks.getRequest).toHaveBeenCalledTimes(2);
		expect(detail()?.querySelector("h3")?.textContent).toBe(
			"Is the Q4 deck final?",
		);
	});

	it("shows more from the next page, and says when it couldn't", async () => {
		mocks.inboxList.mockRejectedValueOnce(new Error("down"));
		await show({ type: "questions", next: "c1" });
		await act(async () => button("Show more")?.click());
		expect(mocks.inboxList).toHaveBeenLastCalledWith({
			tab: "needs_you",
			type: "question",
			cursor: "c1",
		});
		expect(host.textContent).toContain("More couldn't be loaded.");
		mocks.inboxList.mockResolvedValueOnce({
			items: [
				inbox("question:req_older", {
					summary: "A teammate asked you a question",
					created_at: at(-200),
				}),
			],
			next: null,
		});
		await act(async () => button("Show more")?.click());
		expect(rows()).toHaveLength(2);
		expect(button("Show more")).toBeUndefined();
	});

	it("cancels your agent's question once confirmed, and says so", async () => {
		mocks.cancel.mockResolvedValue(undefined);
		await show({ tab: "fyi", type: "questions" });
		await act(async () => rows()[1].click());
		await act(async () => {});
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
			items: [
				everything[0],
				inbox("approval:apv_refund", {
					summary: "Approve web.submit_form",
					created_at: at(-20),
				}),
			],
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
		await show({ items: [] });
		expect(host.textContent).toContain("Nothing needs you right now.");
		expect(detail()).toBeNull();
		await act(async () => root.unmount());
		host.remove();
		await show({ items: [], type: "runs" });
		expect(host.textContent).toContain("No failed runs need you right now.");
		await act(async () => root.unmount());
		host.remove();
		await show({ items: [], tab: "done" });
		expect(host.textContent).toContain("Nothing settled this week.");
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
const list = () => host.querySelector<HTMLElement>("section[aria-labelledby]");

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

describe("Needs you in the side panel", () => {
	it("names each tab's list by its tab, so Waiting on others isn't read as Needs you", async () => {
		await show({ narrow: true, tab: "fyi" });
		const id = list()?.getAttribute("aria-labelledby") ?? "";
		expect(document.getElementById(id)?.textContent).toBe("Waiting on others");
	});

	it("approves from the row itself, without opening it", async () => {
		mocks.approve.mockResolvedValue(approval("apv_1", { state: "approved" }));
		await show({ narrow: true });
		// nothing opens until asked
		expect(detail()).toBeNull();
		const row = rows()[0].closest("li") as HTMLElement;
		expect(button("Deny", row)).toBeDefined();
		await act(async () => button("Approve", row)?.click());
		expect(mocks.approve).toHaveBeenCalledWith("apv_1");
		expect(mocks.toast.mock.calls.at(-1)).toEqual([
			"Approved. Support bot will carry on.",
		]);
	});

	it("keeps a decided row in its slot, saying what was done, until the pointer leaves the list", async () => {
		mocks.approve.mockResolvedValue(approval("apv_1", { state: "approved" }));
		await show({ narrow: true });
		const first = rows()[0].closest("li") as HTMLElement;
		await act(async () => button("Approve", first)?.click());
		// the buttons went, so the next row's own button has the focus
		expect(document.activeElement).toBe(rows()[1]);
		// the reload no longer lists it: its row holds its place, so nothing slides under the pointer
		const rest = everything.filter(
			(i) => i.tab === "needs_you" && i.id !== "approval:apv_1",
		);
		await act(async () =>
			root.render(
				createElement(NeedsYouList, {
					items: rest,
					next: null,
					counts: count(rest),
					approvals: approvals.slice(1),
					me: "ada",
					onView,
					tab: "you",
					narrow: true,
				}),
			),
		);
		expect(titles()).toEqual([
			"Submit a form on help.acme.com",
			"Your agent handed you the browser",
			"A teammate asked you a question",
		]);
		expect(first.textContent).toContain("Approved. Support bot will carry on.");
		expect(button("Approve")).toBeUndefined();
		const leave = (pointerType: string) =>
			act(async () => {
				host.querySelector("ul")?.dispatchEvent(
					new PointerEvent("pointerout", {
						bubbles: true,
						pointerType,
						relatedTarget: document.body,
					}),
				);
			});
		// a finger lifting off isn't the pointer moving away
		await leave("touch");
		expect(first.hasAttribute("inert")).toBe(false);
		await leave("mouse");
		expect(first.hasAttribute("inert")).toBe(true);
		await act(() => new Promise((r) => setTimeout(r, 200)));
		expect(rows()).toHaveLength(2);
	});

	it("offers no quick choice on what the viewer can't decide, or what isn't an approval", async () => {
		await show({ narrow: true });
		const [, browser, question] = rows().map(
			(r) => r.closest("li") as HTMLElement,
		);
		expect(button("Approve", browser)).toBeUndefined();
		expect(button("Approve", question)).toBeUndefined();
	});

	it("opens an item in its own row, and folds it again", async () => {
		await show({ narrow: true });
		const question = rows()[2];
		await act(async () => question.click());
		await act(async () => {});
		const li = question.closest("li") as HTMLElement;
		expect(question.getAttribute("aria-expanded")).toBe("true");
		// the card sits in the row, under it, and the list stays
		expect(li.querySelector("article")).not.toBeNull();
		expect(rows()).toHaveLength(3);
		expect(host.textContent).not.toContain("Back to the list");
		await act(async () => question.click());
		expect(li.querySelector("article")).toBeNull();
	});

	it("drops the quick choice once the approval's row is open, as its card has it", async () => {
		await show({ narrow: true });
		await act(async () => rows()[0].click());
		const li = rows()[0].closest("li") as HTMLElement;
		expect(
			[...li.querySelectorAll("button")].filter(
				(b) => b.textContent === "Approve",
			),
		).toHaveLength(1);
	});
});

describe("a question a link names (ORY-279)", () => {
	const answered = request("req_answered", {
		from: { id: "ada", name: "Ada" },
		to: { id: "kenji", name: "Kenji" },
		state: "answered",
		question: "Has legal signed off?",
		answer: {
			text: "Yes, signed this morning.\nThe PDF is in the deal room.",
			audience: "asker",
			by: "kenji",
		},
	});
	const later = request("req_later", { question: "Can you review the SOW?" });
	beforeEach(() => {
		const more = new Map([
			[answered.id, answered],
			[later.id, later],
		]);
		mocks.getRequest.mockImplementation(async (id: string) => {
			const r = requests.get(id) ?? more.get(id);
			if (!r) throw new ApiError("not_found", "Not found", 404);
			return r;
		});
	});
	const opened = () =>
		rows().filter((r) => r.getAttribute("aria-expanded") === "true");
	const fullLink = () =>
		[...host.querySelectorAll("a")].find(
			(a) => a.textContent === "Open the full request",
		);

	it("opens your agent's question, which waits on someone else, in a row of its own", async () => {
		await show({ narrow: true, type: "questions", open: "req_sent" });
		expect(mocks.getRequest).toHaveBeenCalledWith("req_sent");
		expect(titles()).toEqual([
			"Your agent asked a teammate a question",
			"A teammate asked you a question",
		]);
		expect(opened()).toHaveLength(1);
		expect(detail()?.getAttribute("aria-label")).toBe("Has legal signed off?");
		expect(detail()?.textContent).toContain(
			"Your agent picks this up again once Kenji answers",
		);
		// read once for its link, not again when its row opens
		expect(mocks.getRequest).toHaveBeenCalledTimes(1);
		expect(fullLink()?.getAttribute("href")).toBe("/requests/req_sent");
	});

	it("shows a settled question with its whole answer", async () => {
		await show({ narrow: true, type: "questions", open: "req_answered" });
		expect(opened()[0].textContent).toContain("Answered by Kenji");
		expect(detail()?.textContent).toContain(
			"Yes, signed this morning.\nThe PDF is in the deal room.",
		);
		expect(fullLink()?.getAttribute("href")).toBe("/requests/req_answered");
	});

	it("opens one waiting on you that the first page doesn't hold, to answer it there", async () => {
		await show({ narrow: true, type: "questions", open: "req_later" });
		// read for its link, so its row says what was asked; the inbox's own carries no question text
		expect(titles()).toEqual([
			"Can you review the SOW?",
			"A teammate asked you a question",
		]);
		expect(detail()?.getAttribute("aria-label")).toBe(
			"Can you review the SOW?",
		);
		expect(host.querySelector("input[placeholder='Reply to Priya']")).not.toBe(
			null,
		);
	});

	it("reads nothing more for a question the list already holds", async () => {
		await show({ narrow: true, type: "questions", open: "req_in" });
		expect(rows()).toHaveLength(1);
		expect(mocks.getRequest).toHaveBeenCalledTimes(1);
		expect(detail()?.getAttribute("aria-label")).toBe("Is the Q4 deck final?");
	});

	it("says so when the question is gone, and keeps the list", async () => {
		await show({ narrow: true, type: "questions", open: "req_gone" });
		expect(host.textContent).toContain(
			"The question that link names is gone, or isn't yours to see.",
		);
		expect(titles()).toEqual(["A teammate asked you a question"]);
		expect(detail()).toBeNull();
	});

	it("offers to try again when the question couldn't be read", async () => {
		mocks.getRequest.mockRejectedValueOnce(new Error("offline"));
		await show({ narrow: true, type: "questions", open: "req_sent" });
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"The question that link names couldn't be loaded.",
		);
		await act(async () => button("Try again")?.click());
		await act(async () => {});
		expect(detail()?.getAttribute("aria-label")).toBe("Has legal signed off?");
	});

	it("shows a settled question's answer in Done, rather than a link back to itself", async () => {
		await show({
			narrow: true,
			tab: "done",
			items: [
				inbox("question:req_answered", {
					tab: "done",
					summary: "A question your agent asked",
					link: "/requests/req_answered",
					resolution: {
						how: "answered",
						by: { id: "kenji", name: "Kenji" },
						at: null,
					},
				}),
			],
		});
		await act(async () => rows()[0].click());
		await act(async () => {});
		expect(detail()?.textContent).toContain("Yes, signed this morning.");
		expect(host.textContent).not.toContain("Open the request");
		expect(fullLink()?.getAttribute("href")).toBe("/requests/req_answered");
	});
});

describe("always allow (ORY-210)", () => {
	const suggestion = inbox("standing_suggestion:sug_1", {
		summary: "Always allow web.submit_form? Approved 5 of 5 times in 14 days",
		expires_at: null,
		agent: { id: "agt_forge", name: "Forge" },
		tool: "web.submit_form",
		link: "/?settings=tools",
		suggestion: {
			grant: {
				principal: { kind: "agent", id: "agt_forge" },
				tool: "web.submit_form",
				standing: true,
				days: 90,
			},
			evidence: { approved: 5, asked: 5, days: 14 },
		},
	});

	it("offers to always allow an ask once approved, and asks an admin", async () => {
		mocks.approve.mockResolvedValue(approval("apv_1", { state: "approved" }));
		mocks.suggestStanding.mockResolvedValue({});
		await show({ narrow: true });
		const first = rows()[0].closest("li") as HTMLElement;
		await act(async () => button("Approve", first)?.click());
		await act(async () => button("Always allow this?", first)?.click());
		expect(mocks.suggestStanding).toHaveBeenCalledWith("apv_1");
		expect(mocks.toast.mock.calls.at(-1)).toEqual([
			"Asked an admin to always allow it.",
		]);
		expect(first.textContent).toContain("An admin will decide.");
		expect(button("Always allow this?", first)).toBeUndefined();
	});

	it("says why it couldn't ask, and offers nothing once denied", async () => {
		mocks.approve.mockResolvedValue(approval("apv_1", { state: "approved" }));
		mocks.suggestStanding.mockRejectedValue(
			new ApiError("rate_limited", "Slow down.", 429, 60),
		);
		await show({ narrow: true });
		const first = rows()[0].closest("li") as HTMLElement;
		await act(async () => button("Approve", first)?.click());
		await act(async () => button("Always allow this?", first)?.click());
		expect(first.querySelector("[role=alert]")?.textContent).toBe(
			"Too many tries. Try again in 1 minute.",
		);
		await act(async () => root.unmount());
		mocks.deny.mockResolvedValue(approval("apv_1", { state: "denied" }));
		await show({ narrow: true });
		const again = rows()[0].closest("li") as HTMLElement;
		await act(async () => button("Deny", again)?.click());
		expect(again.textContent).toContain("Denied.");
		expect(button("Always allow this?", again)).toBeUndefined();
	});

	it("shows an admin what would be allowed, and always allows it", async () => {
		mocks.confirm.mockResolvedValue({});
		await show({ items: [suggestion] });
		expect(titles()).toEqual(["Always allow: Submit a form"]);
		const card = detail() as HTMLElement;
		expect(card.textContent).toContain(
			"Forge would stop asking before it does this, for the next 90 days.",
		);
		expect(card.textContent).toContain(
			"Approved 5 of 5 times in the last 14 days.",
		);
		await act(async () => button("Always allow", card)?.click());
		expect(mocks.confirm).toHaveBeenCalledWith("sug_1");
		expect(mocks.toast.mock.calls.at(-1)).toEqual([
			"Always allowed. Forge won't ask again for 90 days.",
		]);
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("declines it with Not now, and says the core's reason when it can't", async () => {
		mocks.declineSuggestion.mockResolvedValue({});
		await show({ items: [suggestion] });
		await act(async () => button("Not now", detail() ?? host)?.click());
		expect(mocks.declineSuggestion).toHaveBeenCalledWith("sug_1");
		expect(mocks.toast.mock.calls.at(-1)).toEqual([
			"Not now. Forge keeps asking each time.",
		]);
		await act(async () => root.unmount());
		mocks.confirm.mockRejectedValue(
			new ApiError("conflict", "This suggestion was already decided.", 409),
		);
		await show({ items: [suggestion] });
		await act(async () => button("Always allow", detail() ?? host)?.click());
		expect(detail()?.querySelector("[role=alert]")?.textContent).toBe(
			"This suggestion was already decided.",
		);
		expect(mocks.invalidate).toHaveBeenCalled();
		mocks.confirm.mockRejectedValue(
			new ApiError("forbidden", "Forbidden.", 403),
		);
		await act(async () => button("Always allow", detail() ?? host)?.click());
		expect(detail()?.querySelector("[role=alert]")?.textContent).toBe(
			"Only admins can decide this.",
		);
	});

	it("tells whoever suggested it that an admin decides, with no choice to make", async () => {
		const mine = {
			...suggestion,
			tab: "fyi" as const,
			summary: "Waiting for an admin: always allow web.submit_form",
		};
		await show({ tab: "fyi", items: [mine] });
		expect(rows()[0].textContent).toContain("Waiting for an admin");
		expect(detail()?.textContent).toContain(
			"An admin decides this. Until then, Forge asks each time.",
		);
		expect(button("Always allow", detail() ?? host)).toBeUndefined();
	});

	it("says how it settled, with the way to Settings once allowed", async () => {
		const settled = {
			...suggestion,
			tab: "done" as const,
			resolution: {
				how: "confirmed",
				by: { id: "ada", name: "Ada" },
				at: at(-1),
			},
		};
		await show({ tab: "done", items: [settled] });
		expect(rows()[0].textContent).toContain("Confirmed by Ada");
		expect(detail()?.textContent).toContain("Forge no longer asks for this.");
		expect(detail()?.querySelector("a")?.textContent).toBe("Open Settings");
		expect(button("Always allow", detail() ?? host)).toBeUndefined();
	});
});

describe("a reply your agent drafted to another agent (ORY-232)", () => {
	const item = inbox("agent_reply:amsg_reply", {
		summary: "Your agent drafted a reply to another agent for you to review",
		agent: { id: "agt_ada", name: "Atlas" },
		link: "/agent-threads/ath_1",
	});
	const thread = (
		more: Partial<AgentThreadDetail> = {},
	): AgentThreadDetail => ({
		id: "ath_1",
		state: "open",
		side: "target",
		asker: { agent: "agt_tally", member: "kabir" },
		target: { agent: "agt_ada", team: null },
		hop: 1,
		root: { id: "kabir", name: "Kabir" },
		may_review: true,
		created_at: at(-40),
		expires_at: at(60),
		messages: [
			{
				id: "amsg_ask",
				seq: 1,
				side: "asker",
				state: "posted",
				text: "What did the board deck put Q3 revenue at?",
				path: null,
				created_at: at(-40),
			},
			{
				id: "amsg_reply",
				seq: 2,
				side: "target",
				state: "held",
				text: null,
				path: null,
				created_at: at(-38),
				draft: "Q3 revenue was $4.2M.",
			},
		],
		fed_by: [],
		...more,
	});

	it("shows what was asked, for whom, the draft and what fed it, and sends it", async () => {
		mocks.getThread.mockResolvedValue(
			thread({ fed_by: [{ thread: "ath_2", owner: "Priya" }] }),
		);
		mocks.review.mockResolvedValue(undefined);
		await show({ items: [item] });
		expect(mocks.getThread).toHaveBeenCalledWith("ath_1");
		const card = detail() as HTMLElement;
		expect(card.textContent).toContain("Asked for Kabir");
		expect(card.textContent).toContain(
			"What did the board deck put Q3 revenue at?",
		);
		expect(card.textContent).toContain("Q3 revenue was $4.2M.");
		expect(card.textContent).toContain("Answers from Priya.");
		await act(async () => button("Send", card)?.click());
		expect(mocks.review).toHaveBeenCalledWith("ath_1", "amsg_reply", {
			action: "send",
		});
		expect(mocks.toast.mock.calls.at(-1)).toEqual(["You sent the reply."]);
	});

	it("edits the draft in place before sending, or declines it", async () => {
		mocks.getThread.mockResolvedValue(thread());
		mocks.review.mockResolvedValue(undefined);
		await show({ items: [item] });
		expect(detail()?.textContent).toContain("It asked no one else.");
		await act(async () => button("Edit", detail() ?? host)?.click());
		const field = detail()?.querySelector("textarea") as HTMLTextAreaElement;
		expect(field.value).toBe("Q3 revenue was $4.2M.");
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)?.set?.call(field, "  About $4.2M.  ");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button("Send", detail() ?? host)?.click());
		expect(mocks.review).toHaveBeenCalledWith("ath_1", "amsg_reply", {
			action: "edit",
			text: "About $4.2M.",
		});
		expect(mocks.toast.mock.calls.at(-1)).toEqual([
			"You sent your edited reply.",
		]);
		await act(async () => root.unmount());
		await show({ items: [item] });
		await act(async () => button("Decline", detail() ?? host)?.click());
		expect(mocks.review).toHaveBeenLastCalledWith("ath_1", "amsg_reply", {
			action: "decline",
		});
	});

	it("says the core's reason when the reply is refused", async () => {
		mocks.getThread.mockResolvedValue(thread());
		mocks.review.mockRejectedValue(
			new ApiError("screened_out", "That reply looks like instructions.", 422),
		);
		await show({ items: [item] });
		await act(async () => button("Send", detail() ?? host)?.click());
		expect(detail()?.querySelector("[role=alert]")?.textContent).toBe(
			"That reply looks like instructions.",
		);
		expect(mocks.toast).not.toHaveBeenCalled();
	});

	it("offers to try again when it couldn't load, and says when it's gone or dealt with", async () => {
		mocks.getThread.mockRejectedValueOnce(new Error("offline"));
		mocks.getThread.mockResolvedValueOnce(
			thread({
				state: "closed",
				messages: thread().messages.map((m) =>
					m.id === "amsg_reply" ? { ...m, state: "released" } : m,
				),
			}),
		);
		await show({ items: [item] });
		expect(detail()?.textContent).toContain("This reply couldn't be loaded.");
		await act(async () => button("Try again", detail() ?? host)?.click());
		expect(detail()?.textContent).toContain(
			"This reply was already dealt with.",
		);
		expect(button("Send", detail() ?? host)).toBeUndefined();
		await act(async () => root.unmount());
		mocks.getThread.mockRejectedValue(
			new ApiError("not_found", "Not found.", 404),
		);
		await show({ items: [item] });
		expect(detail()?.textContent).toContain(
			"This conversation between agents is gone.",
		);
	});

	it("shows someone who can't review it the question only", async () => {
		mocks.getThread.mockResolvedValue(thread({ may_review: false }));
		await show({ items: [item] });
		expect(detail()?.textContent).toContain(
			"Only the agent's owner can review this reply.",
		);
		expect(detail()?.textContent).not.toContain("Q3 revenue was $4.2M.");
	});
});

describe("what happened, for your information", () => {
	it("says which admin opened your chat, and opens it", async () => {
		await show({
			tab: "fyi",
			items: [
				inbox("admin_access:acc_1", {
					tab: "fyi",
					summary: "An admin opened your chat to read it",
					agent: { id: "agt_ada", name: "Atlas" },
					link: "/agent/cnv_board",
					by: { id: "priya", name: "Priya" },
				}),
			],
		});
		expect(titles()).toEqual(["Priya opened your chat to read it"]);
		expect(detail()?.textContent).toContain("kept in the audit log");
		const link = detail()?.querySelector("a");
		expect(link?.textContent).toBe("Open the conversation");
		expect(link?.getAttribute("href")).toBe("/agent/cnv_board");
	});

	it("says what a team did in its day, and opens the team", async () => {
		await show({
			tab: "fyi",
			items: [
				inbox("team_digest:dig_1", {
					tab: "fyi",
					summary: "2026-12-07: 14 calls run, 1 ask denied",
					agent: null,
					team: { id: "team_growth", name: "Growth" },
					link: "/teams/team_growth",
					digest: {
						day: "2026-12-07",
						calls_run: 14,
						asks_approved: 0,
						asks_denied: 1,
						asks_expired: 0,
						requests_answered: 0,
						refused: 0,
						withheld: 0,
					},
				}),
			],
		});
		expect(titles()[0]).toMatch(/^What Growth did on /);
		expect(titles()[0]).not.toContain("2026-12-07");
		expect(detail()?.textContent).toContain("14 calls run, 1 ask denied.");
		const link = detail()?.querySelector("a");
		expect(link?.textContent).toBe("Open the team");
		expect(link?.getAttribute("href")).toBe("/teams/team_growth");
	});
});
