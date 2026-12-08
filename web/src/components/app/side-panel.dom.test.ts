// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Activity } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	activity: vi.fn(),
	inbox: vi.fn(),
	threads: vi.fn(),
	byId: vi.fn(),
	navigate: vi.fn(),
	search: {} as Record<string, unknown>,
	app: {
		pending: [],
		inbox: { needs_you: 2, fyi: 0, done: 0, needs_you_by_type: {} },
	},
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			...mod.api,
			activity: mocks.activity,
			inbox: { ...mod.api.inbox, list: mocks.inbox },
			agentThreads: { ...mod.api.agentThreads, list: mocks.threads },
			directory: { ...mod.api.directory, byId: mocks.byId },
		},
	};
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({ to, children }: { to: string; children: ReactNode }) =>
		createElement("a", { href: to }, children),
	useNavigate: () => mocks.navigate,
	useRouter: () => ({ invalidate: vi.fn() }),
	useSearch: ({ select }: { select: (s: unknown) => unknown }) =>
		select(mocks.search),
	// the same frame data each render, as the router keeps it until a reload
	getRouteApi: () => ({ useLoaderData: () => mocks.app }),
}));

const { SidePanel, SidePanelButton } = await import("./side-panel.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ada = { id: "mem_ada", name: "Ada", email: null };
const ran = (id: string, at: Date): Activity => ({
	id,
	at: at.toISOString(),
	agent: {
		id: "agt_ops",
		name: "Ops bot",
		kind: "team",
		owner: { id: "team_1", name: "Ops" },
		enabled: true,
	},
	member: ada,
	tool: "slack.reply",
	decision: "run",
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const m of [
		mocks.activity,
		mocks.inbox,
		mocks.threads,
		mocks.byId,
		mocks.navigate,
	])
		m.mockReset();
	mocks.inbox.mockResolvedValue({ items: [], next: null });
	mocks.threads.mockResolvedValue({ items: [] });
	mocks.byId.mockResolvedValue({ status: "none" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const render = (el: ReturnType<typeof createElement>) =>
	act(async () => root.render(el));
const tab = (label: string) =>
	[...host.querySelectorAll("[role=tab]")].find((t) =>
		t.textContent?.startsWith(label),
	) as HTMLElement | undefined;
const lastSearch = (prev: object = {}) =>
	mocks.navigate.mock.calls.at(-1)?.[0].search(prev);

describe("the side panel", () => {
	it("toggles between Needs you, without a count, and Activity, in the address", async () => {
		mocks.search = { side: "needs" };
		await render(createElement(SidePanel, { me: ada.id }));
		expect(tab("Needs you")?.getAttribute("aria-selected")).toBe("true");
		expect(tab("Needs you")?.textContent).toBe("Needs you");
		expect(mocks.inbox).toHaveBeenCalledWith({ tab: "needs_you" });
		await act(async () => tab("Activity")?.click());
		// switching sides takes no step of its own, and leaves a link's item behind
		expect(mocks.navigate.mock.calls.at(-1)?.[0].replace).toBe(true);
		expect(lastSearch({ side: "needs", open: "apv_1", q: "x" })).toEqual({
			side: "activity",
			type: undefined,
			open: undefined,
			q: "x",
		});
	});

	it("shows Activity as skeleton rows, then a section a day with the latest open", async () => {
		mocks.search = { side: "activity" };
		let answer: (v: { items: Activity[] }) => void = () => {};
		mocks.activity.mockReturnValue(new Promise((r) => (answer = r)));
		await render(createElement(SidePanel, { me: ada.id }));
		expect(host.querySelector('output[aria-label="Loading"]')).not.toBeNull();
		const now = new Date();
		const before = new Date(now);
		before.setDate(now.getDate() - 1);
		await act(async () =>
			answer({
				items: [
					ran("a1", now),
					{ ...ran("a2", now), tool: "web.read_page" },
					ran("a3", before),
				],
			}),
		);
		const days = [...host.querySelectorAll("button[aria-expanded]")].map(
			(b) => [b.textContent, b.getAttribute("aria-expanded")],
		);
		expect(days).toEqual([
			["Today", "true"],
			["Yesterday", "false"],
		]);
	});

	it("says when Activity didn't load, and tries again", async () => {
		mocks.search = { side: "activity" };
		mocks.activity.mockRejectedValueOnce(new Error("down"));
		mocks.activity.mockResolvedValueOnce({ items: [] });
		await render(createElement(SidePanel, { me: ada.id }));
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Activity couldn't load.",
		);
		const retry = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Try again",
		);
		await act(async () => retry?.click());
		expect(host.textContent).toContain("Nothing yet.");
	});

	it("lists the agents' conversations above the days, each opening its thread", async () => {
		mocks.search = { side: "activity" };
		mocks.activity.mockResolvedValue({ items: [] });
		mocks.threads.mockResolvedValue({
			items: [
				{
					id: "ath_1",
					state: "closed",
					side: "asker",
					asker: { agent: "agt_ada", member: ada.id },
					target: { agent: "agt_ops", team: null },
					hop: 1,
					root: { id: ada.id, name: "Ada" },
					may_review: false,
					created_at: new Date().toISOString(),
					expires_at: new Date().toISOString(),
				},
			],
		});
		mocks.byId.mockImplementation(async (kind: string, id: string) =>
			kind === "agent"
				? {
						status: "resolved",
						pick: { kind, id, name: id === "agt_ada" ? "Atlas" : "Ops bot" },
					}
				: { status: "none" },
		);
		await render(createElement(SidePanel, { me: ada.id }));
		const section = host.querySelector("button[aria-expanded]");
		expect(section?.textContent).toBe("Agent conversations");
		expect(section?.getAttribute("aria-expanded")).toBe("true");
		const link = host.querySelector("a");
		expect(link?.getAttribute("href")).toBe("/agent-threads/$threadId");
		expect(link?.textContent).toContain("Atlas asked Ops bot");
		expect(link?.textContent).toContain("Ended");
		expect(host.textContent).not.toContain("Nothing yet.");
	});

	it("leaves the conversations out when they don't load, and still shows Activity", async () => {
		mocks.search = { side: "activity" };
		mocks.activity.mockResolvedValue({ items: [] });
		mocks.threads.mockRejectedValue(new Error("down"));
		await render(createElement(SidePanel, { me: ada.id }));
		expect(host.querySelector("[role=alert]")).toBeNull();
		expect(host.textContent).toContain("Nothing yet.");
	});

	it("takes the focus as it opens, and gives it back to its toggle as it closes", async () => {
		mocks.search = { side: "needs" };
		const toggle = document.createElement("button");
		toggle.setAttribute("data-side-toggle", "");
		document.body.append(toggle);
		await render(createElement(SidePanel, { me: ada.id }));
		expect(document.activeElement).toBe(tab("Needs you"));
		// Escape closes it from anywhere inside
		await act(async () =>
			tab("Needs you")?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
			),
		);
		expect(lastSearch({ side: "needs" }).side).toBeUndefined();
		await act(() => new Promise((r) => requestAnimationFrame(r)));
		expect(document.activeElement).toBe(toggle);
		toggle.remove();
	});

	it("folds one agent's runs of one tool into a row that opens, but never a refusal", async () => {
		mocks.search = { side: "activity" };
		const now = new Date();
		mocks.activity.mockResolvedValue({
			items: [
				ran("a1", now),
				ran("a2", now),
				{ ...ran("a3", now), decision: "refuse", reason: "Not allowed" },
				ran("a4", now),
			],
		});
		await render(createElement(SidePanel, { me: ada.id }));
		const group = [
			...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
		].find((b) => b.textContent?.includes("2 times"));
		expect(group?.textContent).toContain("Ops bot replied in Slack 2 times");
		expect(group?.getAttribute("aria-expanded")).toBe("false");
		const refused = [...host.querySelectorAll("li")].find((l) =>
			l.textContent?.includes("Not allowed"),
		);
		// the refusal stands on its own, its reason in the warning colour
		expect(refused?.querySelector(".text-destructive")?.textContent).toBe(
			"Not allowed",
		);
		const rows = () => host.querySelectorAll("li").length;
		const before = rows();
		await act(async () => group?.click());
		expect(group?.getAttribute("aria-expanded")).toBe("true");
		expect(rows()).toBe(before + 2);
	});

	it("filters by plain words and a search, and clears when nothing matches", async () => {
		mocks.search = { side: "activity" };
		const now = new Date();
		mocks.activity.mockResolvedValue({
			items: [
				ran("a1", now),
				{ ...ran("a2", now), decision: "refuse", reason: "Not allowed" },
			],
		});
		await render(createElement(SidePanel, { me: ada.id }));
		const filters = [...host.querySelectorAll("fieldset button")];
		// Approvals has nothing to show, so it isn't offered
		expect(filters.map((b) => b.textContent)).toEqual([
			"All",
			"Needs attention",
			"Tools",
		]);
		await act(async () => (filters[1] as HTMLElement).click());
		expect(host.textContent).toContain("Not allowed");
		expect(host.textContent).not.toContain("For you");
		const search = host.querySelector<HTMLInputElement>("input[type=search]");
		await act(async () => {
			if (!search) return;
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(search, "nothing like it");
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(host.querySelector("output")?.textContent).toBe("Nothing matches.");
		const clear = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Clear",
		);
		await act(async () => clear?.click());
		expect(search?.value).toBe("");
		expect(filters[0].getAttribute("aria-pressed")).toBe("true");
		expect(host.textContent).toContain("For you");
	});

	it("closes, replacing the step so Back doesn't reopen it", async () => {
		mocks.search = { side: "activity" };
		mocks.activity.mockResolvedValue({ items: [] });
		await render(createElement(SidePanel, { me: ada.id }));
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>(
					'button[aria-label="Close the panel"]',
				)
				?.click(),
		);
		expect(mocks.navigate.mock.calls.at(-1)?.[0].replace).toBe(true);
		expect(lastSearch({ side: "activity" }).side).toBeUndefined();
	});
});

describe("Needs you in the panel", () => {
	it("lists what waits on you, with no second row of tabs, and the toggle's pills share the row", async () => {
		mocks.search = { side: "needs" };
		await render(createElement(SidePanel, { me: ada.id }));
		expect(host.querySelectorAll("[role=tablist]")).toHaveLength(1);
		expect(tab("Needs you")?.className).toContain("flex-1");
	});

	it("folds what waits on others and what's done into sections, loading each once it opens", async () => {
		mocks.search = { side: "needs" };
		mocks.app.inbox = { ...mocks.app.inbox, fyi: 1, done: 4 };
		await render(createElement(SidePanel, { me: ada.id }));
		const section = (title: string) =>
			[
				...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]"),
			].find((b) => b.textContent?.startsWith(title));
		expect(section("Waiting on others")?.textContent).toBe("Waiting on others");
		expect(section("Done this week")?.getAttribute("aria-expanded")).toBe(
			"false",
		);
		expect(mocks.inbox).toHaveBeenCalledTimes(1);
		await act(async () => section("Done this week")?.click());
		expect(mocks.inbox).toHaveBeenLastCalledWith({ tab: "done" });
		mocks.app.inbox = { ...mocks.app.inbox, fyi: 0, done: 0 };
	});

	it("draws a skeleton row for each waiting item, and the later sections only once the list is there", async () => {
		mocks.search = { side: "needs" };
		mocks.app.inbox = { ...mocks.app.inbox, fyi: 1 };
		let answer: (v: { items: []; next: null }) => void = () => {};
		mocks.inbox.mockReturnValue(new Promise((r) => (answer = r)));
		await render(createElement(SidePanel, { me: ada.id }));
		const loading = host.querySelector('output[aria-label="Loading"]');
		expect(loading?.children).toHaveLength(2);
		expect(host.textContent).not.toContain("Waiting on others");
		await act(async () => answer({ items: [], next: null }));
		expect(host.textContent).toContain("Waiting on others");
		mocks.app.inbox = { ...mocks.app.inbox, fyi: 0 };
	});

	it("leaves a section out when it holds nothing", async () => {
		mocks.search = { side: "needs" };
		await render(createElement(SidePanel, { me: ada.id }));
		expect(host.textContent).not.toContain("Waiting on others");
		expect(host.textContent).not.toContain("Done this week");
	});
});

describe("the sidebar's button for it", () => {
	it("opens Needs you when something waits, its icon gold, else Activity", async () => {
		mocks.search = {};
		await render(createElement(SidePanelButton, { waiting: true }));
		const button = host.querySelector("button");
		// what waits on you turns its inbox gold, with no badge
		expect(button?.querySelector("svg")?.getAttribute("class")).toContain(
			"text-gold-text",
		);
		expect(button?.getAttribute("aria-label")).toBe(
			"Needs you and Activity, something needs you",
		);
		await act(async () => button?.click());
		expect(mocks.navigate.mock.calls.at(-1)?.[0].replace).toBe(false);
		expect(lastSearch().side).toBe("needs");
		await render(createElement(SidePanelButton, { waiting: false }));
		expect(
			host.querySelector("button svg")?.getAttribute("class") ?? "",
		).not.toContain("text-gold-text");
		await act(async () => host.querySelector("button")?.click());
		expect(lastSearch().side).toBe("activity");
	});

	it("closes the panel when it's open", async () => {
		mocks.search = { side: "needs" };
		await render(createElement(SidePanelButton, { waiting: true }));
		expect(host.querySelector("button")?.getAttribute("aria-pressed")).toBe(
			"true",
		);
		await act(async () => host.querySelector("button")?.click());
		expect(lastSearch({ side: "needs" }).side).toBeUndefined();
	});
});
