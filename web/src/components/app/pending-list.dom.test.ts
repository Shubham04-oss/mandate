// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ApiError,
	type MemberRequest,
	type PendingItem,
} from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	cancel: vi.fn(),
	invalidate: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { pending: { cancel: mocks.cancel } } };
});
// A link as the router would write its address, so the test reads where each action goes.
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
				href: Object.entries(params).reduce(
					(path, [k, v]) => path.replace(`$${k}`, v),
					to,
				),
				"data-search":
					typeof search === "function"
						? JSON.stringify(search({}))
						: search
							? JSON.stringify(search)
							: undefined,
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const { PendingList } = await import("./pending-list.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

const handoff: PendingItem = {
	id: "tsk_1",
	kind: "tool_task",
	state: "waiting",
	created_at: at(-2),
	expires_at: at(25),
	session: "brs_1",
	host: "portal.acme.com",
};
const ask: PendingItem = {
	id: "req_sent",
	kind: "member_request",
	state: "waiting",
	created_at: at(-30),
	expires_at: at(60 * 23),
};
const request = (
	id: string,
	over: Partial<MemberRequest> = {},
): MemberRequest => ({
	id,
	state: "waiting",
	from: { id: "priya", name: "Priya" },
	to: { id: "ada", name: "Ada" },
	agent: { id: "agt_priya", name: "Priya's agent" },
	question: "Is the Q4 deck final?",
	created_at: at(-12),
	expires_at: at(60 * 20),
	...over,
});
const sent = request("req_sent", {
	from: { id: "ada", name: "Ada" },
	to: { id: "kenji", name: "Kenji" },
	question: "Has legal signed off?",
	expires_at: at(60 * 23),
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	mocks.cancel.mockReset();
	mocks.invalidate.mockReset();
	mocks.toast.mockReset();
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function show(props: {
	pending: PendingItem[];
	inbox: MemberRequest[] | null;
	sent: MemberRequest[] | null;
}) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(createElement(PendingList, props)));
}

const section = (name: string) =>
	[...host.querySelectorAll("section")].find(
		(s) => s.querySelector("h2")?.textContent === name,
	);
const rows = (name: string) => [
	...(section(name)?.querySelectorAll("li") ?? []),
];
const dialogButton = (text: string) =>
	[
		...document.querySelectorAll<HTMLButtonElement>(
			"[role=alertdialog] button",
		),
	].find((b) => b.textContent === text);

describe("the pending page", () => {
	it("lists what waits on you and on your agent, each with its kind, who, time left and action", async () => {
		await show({
			pending: [handoff, ask],
			inbox: [request("req_in")],
			sent: [sent],
		});
		const [browser, question] = rows("Waiting on you");
		expect(browser.textContent).toContain("Your agent handed you the browser");
		expect(browser.textContent).toContain("Browser · portal.acme.com");
		expect(browser.textContent).toContain("25 min left");
		const take = browser.querySelector("a");
		expect(take?.textContent).toBe("Take over");
		expect(take?.getAttribute("href")).toBe("/browser/brs_1");
		expect(take?.getAttribute("aria-label")).toBe(
			"Take over the browser on portal.acme.com",
		);
		expect(question.textContent).toContain("Is the Q4 deck final?");
		expect(question.textContent).toContain("Request · Priya asks");
		const answer = question.querySelector("a");
		expect(answer?.textContent).toBe("Answer");
		// Needs you in the side panel, over the page you're on
		expect(answer?.getAttribute("href")).toBe(".");
		expect(answer?.dataset.search).toBe(
			JSON.stringify({ side: "needs", type: "questions", open: "req_in" }),
		);

		const [mine] = rows("Waiting on your agent");
		expect(mine.textContent).toContain("Has legal signed off?");
		expect(mine.textContent).toContain(
			"Request · To Kenji · Waiting for an answer",
		);
		expect(mine.querySelector("button")?.getAttribute("aria-label")).toBe(
			"Cancel the question to Kenji",
		);
	});

	it("says when nothing waits", async () => {
		await show({ pending: [], inbox: [], sent: [] });
		expect(section("Waiting on you")?.textContent).toContain(
			"Nothing needs you right now.",
		);
		expect(section("Waiting on your agent")?.textContent).toContain(
			"Your agent isn't waiting on anything.",
		);
	});

	it("says when questions for you couldn't load, and tries again", async () => {
		await show({ pending: [handoff], inbox: null, sent: [] });
		const you = section("Waiting on you");
		expect(you?.querySelector("[role=alert]")?.textContent).toBe(
			"Questions for you couldn't be loaded.",
		);
		// what did load still shows
		expect(rows("Waiting on you")).toHaveLength(1);
		const retry = [...(you?.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent === "Try again",
		);
		await act(async () => retry?.click());
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("cancels an ask only once confirmed, then reloads and says so", async () => {
		let settle = () => {};
		mocks.cancel.mockReturnValue(
			new Promise<void>((r) => {
				settle = r;
			}),
		);
		await show({ pending: [ask], inbox: [], sent: [sent] });
		await act(async () =>
			rows("Waiting on your agent")[0].querySelector("button")?.click(),
		);
		const dialog = document.querySelector("[role=alertdialog]");
		expect(dialog?.textContent).toContain("Cancel this question?");
		expect(dialog?.textContent).toContain("Kenji won't be asked any more");
		expect(mocks.cancel).not.toHaveBeenCalled();
		await act(async () => dialogButton("Cancel question")?.click());
		expect(mocks.cancel).toHaveBeenCalledWith("req_sent");
		// in flight: no second cancel
		expect(dialogButton("Cancel question")?.disabled).toBe(true);
		await act(async () => settle());
		expect(mocks.invalidate).toHaveBeenCalled();
		expect(mocks.toast).toHaveBeenCalledWith("Question cancelled");
	});

	it("keeps the dialog open and says why when the core refuses", async () => {
		mocks.cancel.mockRejectedValue(new ApiError("conflict", "", 409));
		await show({ pending: [ask], inbox: [], sent: [sent] });
		await act(async () =>
			rows("Waiting on your agent")[0].querySelector("button")?.click(),
		);
		await act(async () => dialogButton("Cancel question")?.click());
		expect(
			document.querySelector("[role=alertdialog] [role=alert]")?.textContent,
		).toBe(
			"It was already answered, declined or ended, so there's nothing to cancel.",
		);
		expect(mocks.toast).not.toHaveBeenCalled();
	});
});
