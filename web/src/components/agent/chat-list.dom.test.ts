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

const { ChatList } = await import("./chat-list.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const now = new Date().toISOString();
const chat = (id: string, title: string, pinned = false): Conversation => ({
	id,
	title,
	state: "idle",
	channel: "web",
	continued_from: null,
	pinned,
	archived: false,
	created_at: now,
	updated_at: now,
});
const launch = chat("c-launch", "Launch status", true);
const refund = chat("c-refund", "Refund policy");

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	mocks.update.mockReset().mockResolvedValue({});
	mocks.invalidate.mockReset().mockResolvedValue(undefined);
	mocks.toast.mockReset();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const show = (props: Parameters<typeof ChatList>[0]) =>
	act(async () => root.render(createElement(ChatList, props)));
const headings = () =>
	[...host.querySelectorAll("h4")].map((h) => h.textContent);
const button = (label: string) =>
	host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
async function choose(chatTitle: string, item: string) {
	await act(async () => button(`Options for ${chatTitle}`)?.click());
	const found = [
		...document.querySelectorAll<HTMLElement>("[role=menuitem]"),
	].find((i) => i.textContent === item);
	if (!found) throw new Error(`no menu item ${item}`);
	await act(async () => found.click());
}
const dialogButton = (text: string) =>
	[
		...document.querySelectorAll<HTMLButtonElement>(
			"[role=alertdialog] button",
		),
	].find((b) => b.textContent === text);

describe("your chats", () => {
	it("puts pinned chats in their own section on top, the rest by day", async () => {
		await show({ conversations: [refund, launch] });
		expect(headings()).toEqual(["Pinned", "Today"]);
		const [pinned, today] = [...host.querySelectorAll("ul")];
		expect(pinned.textContent).toContain("Launch status");
		expect(today.textContent).toContain("Refund policy");
	});

	it("pins and unpins from a row's menu, then reloads the list", async () => {
		await show({ conversations: [refund, launch] });
		await choose("Refund policy", "Pin");
		expect(mocks.update).toHaveBeenCalledWith("c-refund", { pinned: true });
		await choose("Launch status", "Unpin");
		expect(mocks.update).toHaveBeenCalledWith("c-launch", { pinned: false });
		expect(mocks.invalidate).toHaveBeenCalledTimes(2);
	});

	it("archives only once confirmed", async () => {
		await show({ conversations: [refund] });
		await choose("Refund policy", "Archive");
		expect(document.querySelector("[role=alertdialog]")?.textContent).toContain(
			"Archive this chat?",
		);
		expect(mocks.update).not.toHaveBeenCalled();
		await act(async () => dialogButton("Archive")?.click());
		expect(mocks.update).toHaveBeenCalledWith("c-refund", { archived: true });
		expect(mocks.toast).toHaveBeenCalledWith("Chat archived");
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("renames a row in place", async () => {
		await show({ conversations: [refund] });
		await choose("Refund policy", "Rename");
		const field = host.querySelector<HTMLInputElement>(
			'input[aria-label="Chat title"]',
		);
		if (!field) throw new Error("no title field");
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(field, "Refund rules");
			field.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () =>
			field.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			),
		);
		expect(mocks.update).toHaveBeenCalledWith("c-refund", {
			title: "Refund rules",
		});
	});

	it("says why a change was refused", async () => {
		mocks.update.mockRejectedValue(new ApiError("forbidden", "No.", 403));
		await show({ conversations: [refund] });
		await choose("Refund policy", "Pin");
		expect(mocks.toast).toHaveBeenCalledWith(
			"Only the person who started this chat can change it.",
		);
		expect(mocks.invalidate).not.toHaveBeenCalled();
	});

	it("says when a search finds nothing", async () => {
		await show({ conversations: [], query: "invoice" });
		expect(host.textContent).toBe("No chats match “invoice”.");
	});
});

describe("archived chats", () => {
	const archived = { ...refund, archived: true, pinned: true };

	it("lists them by day, each with Unarchive instead of the menu", async () => {
		await show({ conversations: [archived], archived: true });
		expect(headings()).toEqual(["Today"]);
		expect(button("Options for Refund policy")).toBeNull();
		await act(async () => button("Unarchive Refund policy")?.click());
		expect(mocks.update).toHaveBeenCalledWith("c-refund", { archived: false });
		expect(mocks.toast).toHaveBeenCalledWith("Chat unarchived");
		expect(mocks.invalidate).toHaveBeenCalled();
	});

	it("says when there are none", async () => {
		await show({ conversations: [], archived: true });
		expect(host.textContent).toBe("No archived chats.");
	});
});

describe("the agent on each row", () => {
	const agents = [
		{ id: "agt_ada", kind: "personal" as const, name: "Atlas" },
		{ id: "agt_ops", kind: "team" as const, name: "Ops bot" },
	];

	it("names every row's agent, your own included, and yours when the chat doesn't say", async () => {
		await show({
			conversations: [
				{ ...refund, agent: { id: "agt_ops", name: "Ops bot" } },
				{ ...launch, pinned: false, agent: { id: "agt_ada", name: "Atlas" } },
				chat("c-old", "Old one"),
			],
			agents,
		});
		const rows = [...host.querySelectorAll("li a")].map((a) => a.textContent);
		expect(rows.find((r) => r?.includes("Refund"))).toContain("Ops bot");
		expect(rows.find((r) => r?.includes("Launch"))).toContain("Atlas");
		expect(rows.find((r) => r?.includes("Old one"))).toContain("Atlas");
	});

	it("names them in Archived too", async () => {
		await show({
			conversations: [
				{ ...refund, archived: true, agent: { id: "agt_ada", name: "Atlas" } },
			],
			agents,
			archived: true,
		});
		expect(host.querySelector("li a")?.textContent).toContain("Atlas");
	});

	it("tells two chats of one name and agent apart by time, only them", async () => {
		const at = (h: number) => new Date(2020, 0, 2, h, 5).toISOString();
		await show({
			conversations: [
				{ ...chat("c-1", "Invoice"), updated_at: at(9) },
				{ ...chat("c-2", "Invoice"), updated_at: at(15) },
				{ ...chat("c-3", "Trip"), updated_at: at(10) },
			],
			agents,
		});
		// newest first; rows from another day show the date, so a time can only be the tag
		const [second, trip, first] = [...host.querySelectorAll("li a")].map(
			(a) => a.textContent,
		);
		expect(second).toMatch(/3:05|15:05/);
		expect(trip).not.toContain(":");
		expect(first).toMatch(/9:05/);
	});
});
