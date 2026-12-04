// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemberRequest } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	answer: vi.fn(),
	decline: vi.fn(),
	delegate: vi.fn(),
	cancel: vi.fn(),
	invalidate: vi.fn(),
	navigate: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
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
		search: _,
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
			},
			children,
		),
	useRouter: () => ({ invalidate: mocks.invalidate }),
	useNavigate: () => mocks.navigate,
}));
vi.mock("sonner", () => ({ toast: vi.fn() }));

const { RequestPage } = await import("./request-page.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
const request = (more: Partial<MemberRequest> = {}): MemberRequest => ({
	id: "req_1",
	state: "waiting",
	from: { id: "priya", name: "Priya" },
	to: { id: "ada", name: "Ada" },
	agent: { id: "agt_priya", name: "Priya's agent" },
	question: "Is the Q4 deck final?",
	created_at: at(-10),
	expires_at: at(60 * 20),
	...more,
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const f of Object.values(mocks)) f.mockReset();
});

afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
});

async function show(r: MemberRequest | null) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(createElement(RequestPage, { request: r, me: "ada" })),
	);
}

const button = (text: string, within: ParentNode = host) =>
	[...within.querySelectorAll<HTMLButtonElement>("button")].find(
		(b) => b.textContent === text,
	);

describe("a question's full request (ORY-279)", () => {
	it("takes a long answer for the whole thread", async () => {
		mocks.answer.mockResolvedValue(undefined);
		await show(request());
		expect(host.querySelector("h1")?.textContent).toBe("Priya asks");
		expect(host.querySelector("h2")?.textContent).toBe("Is the Q4 deck final?");
		const field = host.querySelector("textarea") as HTMLTextAreaElement;
		const long = "Not yet.\nLegal still has slide 12.";
		await act(async () => {
			const set = Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)?.set;
			set?.call(field, long);
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const thread = host.querySelector<HTMLInputElement>("input[value=thread]");
		await act(async () => thread?.click());
		await act(async () => button("Send answer")?.click());
		expect(mocks.answer).toHaveBeenCalledWith("req_1", {
			action: "self",
			text: long,
			audience: "thread",
		});
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("shows a settled question's whole answer, and who sees it", async () => {
		await show(
			request({
				from: { id: "ada", name: "Ada" },
				to: { id: "kenji", name: "Kenji" },
				state: "answered",
				answer: {
					text: "Yes, signed.\nThe PDF is in the deal room.",
					audience: "thread",
					by: "kenji",
				},
			}),
		);
		expect(host.querySelector("h1")?.textContent).toBe(
			"Your agent asked Kenji",
		);
		expect(host.textContent).toContain("Answered");
		expect(host.textContent).toContain("everyone in the thread sees it");
		expect(host.textContent).toContain(
			"Yes, signed.\nThe PDF is in the deal room.",
		);
		expect(host.querySelector("textarea")).toBeNull();
		expect(button("Cancel")).toBeUndefined();
	});

	it("lets you call off your agent's question while it waits", async () => {
		await show(
			request({
				from: { id: "ada", name: "Ada" },
				to: { id: "kenji", name: "Kenji" },
			}),
		);
		expect(host.textContent).toContain(
			"Your agent picks this up again once Kenji answers",
		);
		await act(async () => button("Cancel")?.click());
		expect(document.querySelector("[role=alertdialog]")?.textContent).toContain(
			"Cancel this question?",
		);
	});

	it("says how a question ended without an answer", async () => {
		await show(request({ state: "expired" }));
		expect(host.querySelector("article")?.textContent).toContain(
			"No answer in time.",
		);
		expect(host.querySelector("textarea")).toBeNull();
	});

	it("says so when the question is gone, with the way back", async () => {
		await show(null);
		expect(host.textContent).toContain(
			"This question is gone, or it isn't yours to see.",
		);
		expect(
			[...host.querySelectorAll("a")].map((a) => a.getAttribute("href")),
		).toEqual(["/"]);
	});
});
