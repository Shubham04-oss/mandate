// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ApiError,
	type DirectoryNode,
	type HomeInbox,
	type HomeInboxItem,
	type Today,
} from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	done: vi.fn(),
	hand: vi.fn(),
	navigate: vi.fn(),
	toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			...mod.api,
			homeInbox: { list: mocks.list, done: mocks.done, hand: mocks.hand },
		},
	};
});
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useNavigate: () => mocks.navigate,
	Link: ({ params, children, ...rest }: Record<string, unknown>) =>
		createElement(
			"a",
			{
				...rest,
				href: `/agent/${(params as { conversationId: string }).conversationId}`,
			},
			children as string,
		),
}));
// the picker has its own tests: here it only hands back the agent chosen
const forge: DirectoryNode = { kind: "agent", id: "agt_forge", name: "Forge" };
vi.mock("#/components/app/directory-picker.tsx", () => ({
	DirectoryPicker: ({
		onChange,
		error,
	}: {
		onChange: (n: DirectoryNode) => void;
		error?: string | null;
	}) =>
		createElement(
			"div",
			null,
			createElement(
				"button",
				{ type: "button", onClick: () => onChange(forge) },
				"Pick Forge",
			),
			error ? createElement("p", { "data-error": "" }, error) : null,
		),
}));

const { InboxPanel, useHomeInbox } = await import("./home-inbox.tsx");
const { TodayStrip } = await import("./today-strip.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const item = (
	id: string,
	over: Partial<HomeInboxItem> = {},
): HomeInboxItem => ({
	id,
	app: "slack",
	ref: id,
	agent: { id: "agt_atlas", name: "Atlas" },
	from: "Priya",
	subject: null,
	text: `Message ${id}`,
	note: null,
	url: null,
	state: "open",
	received_at: "2026-12-03T09:00:00",
	conversation: null,
	...over,
});
const inbox = (items: HomeInboxItem[]): HomeInbox => ({
	items,
	open: { slack: 0, gmail: 0, linear: 0, github: 0 },
});
const now = new Date("2026-12-03T12:00:00");

function Panel({ initial }: { initial: HomeInbox | null }) {
	return createElement(InboxPanel, { inbox: useHomeInbox(initial), now });
}

let host: HTMLElement;
let root: Root;
beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	for (const m of [mocks.list, mocks.done, mocks.hand, mocks.navigate])
		m.mockReset();
	mocks.toast.mockReset();
	mocks.toast.error.mockReset();
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

const render = (initial: HomeInbox | null) =>
	act(() => root.render(createElement(Panel, { initial })));
const text = () => document.body.textContent ?? "";
const button = (label: string) =>
	[...document.body.querySelectorAll("button")].find((b) =>
		b.textContent?.trim().startsWith(label),
	);
const click = async (el: Element | null | undefined) =>
	act(async () => {
		(el as HTMLElement).click();
	});
const rows = () =>
	[...host.querySelectorAll("li[data-item]")].map(
		(r) => (r as HTMLElement).dataset.item,
	);
// past the row's fold-away
const settle = () => act(() => new Promise((r) => setTimeout(r, 200)));

describe("the inbox", () => {
	it("lists each item with its app, sender, subject and note, linked out", () => {
		render(
			inbox([
				item("hin_1", {
					app: "gmail",
					from: "Dana",
					subject: "Order form",
					note: "Sign by Friday.",
					url: "https://mail.example/1",
				}),
			]),
		);
		expect(text()).toContain("Gmail · Dana");
		expect(text()).toContain("Sign by Friday.");
		const a = host.querySelector("a");
		expect(a?.textContent).toBe("Order form");
		expect(a?.getAttribute("href")).toBe("https://mail.example/1");
		expect(a?.getAttribute("target")).toBe("_blank");
	});

	it("filters by app, without counts, only when more than one app is there", () => {
		render(inbox([item("hin_1"), item("hin_2", { app: "github" })]));
		const filters = [...host.querySelectorAll("fieldset button")];
		expect(filters.map((b) => b.textContent)).toEqual([
			"All",
			"Slack",
			"GitHub",
		]);
		expect(filters[0].getAttribute("aria-pressed")).toBe("true");
		act(() => (filters[2] as HTMLElement).click());
		expect(rows()).toEqual(["hin_2"]);
		expect(filters[2].getAttribute("aria-pressed")).toBe("true");

		act(() => root.unmount());
		root = createRoot(host);
		render(inbox([item("hin_1")]));
		expect(host.querySelector("fieldset")).toBeNull();
	});

	it("marks one done and folds it away, then says all caught up", async () => {
		mocks.done.mockResolvedValue({ id: "hin_1", state: "done" });
		render(inbox([item("hin_1")]));
		await click(button("Done"));
		expect(mocks.done).toHaveBeenCalledWith("hin_1");
		expect(mocks.toast).toHaveBeenCalledWith("Marked done.");
		expect(host.querySelector("li[inert]")).not.toBeNull();
		await settle();
		expect(rows()).toEqual([]);
		expect(text()).toContain("You're all caught up.");
	});

	it("moves focus to the next item's Done once one leaves", async () => {
		mocks.done.mockResolvedValue({});
		render(inbox([item("hin_1"), item("hin_2")]));
		const first = button("Done");
		first?.focus();
		await click(first);
		await settle();
		expect(rows()).toEqual(["hin_2"]);
		expect(document.activeElement?.textContent).toContain("Message hin_2");
	});

	it("drops one settled elsewhere, and keeps one that failed", async () => {
		mocks.done.mockRejectedValueOnce(
			new ApiError("conflict", "This item is already settled.", 409),
		);
		render(inbox([item("hin_1"), item("hin_2")]));
		await click(button("Done"));
		await settle();
		expect(rows()).toEqual(["hin_2"]);
		expect(mocks.toast.error).not.toHaveBeenCalled();

		mocks.done.mockRejectedValueOnce(new ApiError("internal", "boom", 500));
		await click(button("Done"));
		await settle();
		expect(rows()).toEqual(["hin_2"]);
		expect(mocks.toast.error).toHaveBeenCalledWith(
			"Something went wrong. Try again.",
		);
	});

	it("hands one to the agent picked, then offers the chat", async () => {
		mocks.hand.mockResolvedValue({
			id: "hin_1",
			state: "handed",
			conversation: "cnv_9",
		});
		render(inbox([item("hin_1")]));
		await click(button("Hand to…"));
		expect(button("Hand to your agent")).toBeDefined();
		await click(button("Pick Forge"));
		await click(button("Hand to Forge"));
		expect(mocks.hand).toHaveBeenCalledWith("hin_1", "agt_forge");
		const [said, opts] = mocks.toast.mock.calls[0];
		expect(said).toBe("Handed to Forge.");
		opts.action.onClick();
		expect(mocks.navigate).toHaveBeenCalledWith({
			to: "/agent/$conversationId",
			params: { conversationId: "cnv_9" },
		});
		await settle();
		expect(rows()).toEqual([]);
	});

	it("says why a hand-over was refused, and keeps the item", async () => {
		mocks.hand.mockRejectedValue(
			new ApiError("no_access", "You can't hand this to that agent.", 403),
		);
		render(inbox([item("hin_1")]));
		await click(button("Hand to…"));
		await click(button("Hand to your agent"));
		expect(mocks.hand).toHaveBeenCalledWith("hin_1", undefined);
		expect(document.body.querySelector("[data-error]")?.textContent).toBe(
			"You can't hand this to that agent.",
		);
		expect(rows()).toEqual(["hin_1"]);
	});

	it("offers a retry when it didn't load", async () => {
		mocks.list.mockRejectedValueOnce(new ApiError("internal", "boom", 500));
		mocks.list.mockResolvedValueOnce(inbox([item("hin_1")]));
		render(null);
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Your inbox didn't load.",
		);
		await click(button("Try again"));
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Something went wrong. Try again.",
		);
		await click(button("Try again"));
		expect(rows()).toEqual(["hin_1"]);
	});
});

const day = (over: Partial<Today> = {}): Today => ({
	calendar: "connected",
	date: "2026-12-03",
	tz: "UTC",
	now: now.toISOString(),
	events: [
		{
			id: "evt_1",
			title: "1:1 with Kenji",
			withheld: false,
			start: "2026-12-03T10:00:00",
			end: "2026-12-03T10:30:00",
			all_day: false,
			preps: [
				{
					agent: "agt_atlas",
					agent_name: "Atlas",
					note: "Your week so far.",
					conversation: "cnv_prep",
				},
			],
		},
		{
			id: "evt_2",
			title: null,
			withheld: true,
			start: "2026-12-03T00:00:00",
			end: "2026-12-04T00:00:00",
			all_day: true,
			preps: [],
		},
	],
	...over,
});
const strip = (today: Today | null) =>
	act(() => root.render(createElement(TodayStrip, { today, now })));

describe("today's meetings", () => {
	it("lists each meeting's time and title, with a link to its notes", () => {
		strip(day());
		const cards = [...host.querySelectorAll("li")];
		expect(cards).toHaveLength(2);
		expect(cards[0].textContent).toContain("1:1 with Kenji");
		expect(cards[0].querySelector("a")?.getAttribute("href")).toBe(
			"/agent/cnv_prep",
		);
		expect(cards[0].textContent).toContain("Notes from Atlas");
		expect(cards[1].textContent).toBe("All dayTitle hidden");
	});

	it("isn't there without a connected calendar, a load, or a meeting", () => {
		for (const t of [
			null,
			day({ calendar: "not_connected" }),
			day({ events: [] }),
		]) {
			strip(t);
			expect(host.querySelector("section")).toBeNull();
		}
	});
});
