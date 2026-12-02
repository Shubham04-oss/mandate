// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Conversation } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	update: vi.fn(),
	invalidate: vi.fn(),
	toast: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: { ...mod.api, conversations: { update: mocks.update } },
	};
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		children,
		to: _to,
		params: _params,
		...rest
	}: {
		children: ReactNode;
		to: string;
		params?: object;
	}) => createElement("a", rest, children),
	useRouter: () => ({ invalidate: mocks.invalidate }),
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));

const { Switcher } = await import("./conversation-view.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const long: Conversation = {
	id: "c-1",
	title:
		"Search the web: what is the latest status of the launch and who owns it",
	state: "idle",
	channel: "web",
	continued_from: null,
	pinned: false,
	archived: false,
	created_at: "2026-12-01T10:00:00Z",
	updated_at: "2026-12-01T10:00:00Z",
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	mocks.update.mockReset();
	mocks.invalidate.mockReset();
	mocks.toast.mockReset();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

const classes = (el: Element | null) =>
	(el?.getAttribute("class") ?? "").split(/\s+/);

describe("the conversation's title row on a phone", () => {
	it("lets a long title shrink, so the new-conversation pencil stays on screen", () => {
		act(() =>
			root.render(
				createElement(Switcher, { current: long, conversations: [long] }),
			),
		);
		const title = host.querySelector("button");
		// a flex item that won't shrink pushes its neighbour past a 375 px screen
		expect(classes(title)).toContain("min-w-0");
		expect(classes(title)).not.toContain("shrink-0");
		expect(title?.querySelector(".truncate")?.textContent).toBe(long.title);

		const pencil = host.querySelector('a[aria-label="New conversation"]');
		expect(pencil).not.toBeNull();
		expect(classes(pencil)).toContain("shrink-0");
		// 44 px to a finger, whatever its drawn size
		expect(classes(pencil)).toContain("tap-target");
	});
});

describe("a chat with a team's bot", () => {
	it("is headed with the bot's name before its title", () => {
		act(() =>
			root.render(
				createElement(Switcher, {
					current: long,
					conversations: [long],
					bot: "Ops bot",
				}),
			),
		);
		const title = host.querySelector("button");
		expect(title?.textContent).toContain("Ops bot");
		expect(title?.querySelector(".truncate:last-of-type")?.textContent).toBe(
			long.title,
		);
	});

	it("names no bot in a chat with your own agent", () => {
		act(() =>
			root.render(
				createElement(Switcher, { current: long, conversations: [long] }),
			),
		);
		expect(host.querySelector("button")?.textContent).not.toContain("bot");
	});
});

describe("the chat's title row in the header", () => {
	it("names every button and link in it, for screen readers", () => {
		act(() =>
			root.render(
				createElement(Switcher, { current: long, conversations: [long] }),
			),
		);
		const controls = [...host.querySelectorAll("button, a")];
		expect(controls).toHaveLength(2);
		for (const c of controls)
			expect(
				c.getAttribute("aria-label") ?? c.textContent?.trim(),
			).toBeTruthy();
	});
});

describe("renaming the chat from its title", () => {
	const chat: Conversation = { ...long, title: "hi there" };

	async function startRenaming() {
		await act(async () =>
			root.render(
				createElement(Switcher, { current: chat, conversations: [chat] }),
			),
		);
		await act(async () => host.querySelector("button")?.click());
		const rename = [
			...document.querySelectorAll<HTMLElement>("[role=menuitem]"),
		].find((i) => i.textContent === "Rename");
		await act(async () => rename?.click());
		const field = host.querySelector<HTMLInputElement>(
			'input[aria-label="Chat title"]',
		);
		if (!field) throw new Error("no title field");
		return field;
	}
	async function type(field: HTMLInputElement, value: string) {
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(field, value);
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}
	const press = (field: HTMLInputElement, key: string) =>
		act(async () => {
			field.dispatchEvent(
				new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
			);
		});
	const shownTitle = () =>
		host.querySelector("button .truncate")?.textContent ?? null;

	it("puts the title in a field, and saves the trimmed one on Enter", async () => {
		mocks.update.mockResolvedValue({ ...chat, title: "Launch status" });
		const field = await startRenaming();
		expect(field.value).toBe("hi there");
		expect(document.activeElement).toBe(field);
		await type(field, "  Launch status  ");
		await press(field, "Enter");
		expect(mocks.update).toHaveBeenCalledWith("c-1", {
			title: "Launch status",
		});
		expect(mocks.invalidate).toHaveBeenCalled();
		expect(host.querySelector("input")).toBeNull();
	});

	it("keeps the old title on Escape, or when the field is left empty", async () => {
		const field = await startRenaming();
		await type(field, "Something else");
		await press(field, "Escape");
		expect(shownTitle()).toBe("hi there");

		const again = await startRenaming();
		await type(again, "   ");
		await press(again, "Enter");
		expect(shownTitle()).toBe("hi there");
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("saves when the field is left", async () => {
		mocks.update.mockResolvedValue({ ...chat, title: "Launch status" });
		const field = await startRenaming();
		await type(field, "Launch status");
		await act(async () => field.blur());
		expect(mocks.update).toHaveBeenCalledWith("c-1", {
			title: "Launch status",
		});
	});

	it("says so and keeps the old title when it isn't yours to rename", async () => {
		mocks.update.mockRejectedValue(
			new ApiError("forbidden", "Not yours.", 403),
		);
		const field = await startRenaming();
		await type(field, "Launch status");
		await press(field, "Enter");
		expect(mocks.toast).toHaveBeenCalledWith(
			"Only the person who started this chat can change it.",
		);
		expect(mocks.invalidate).not.toHaveBeenCalled();
		expect(shownTitle()).toBe("hi there");
	});
});
