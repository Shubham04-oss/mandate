// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runState } from "#/lib/run-state.ts";

const panel = vi.hoisted(() => ({ open: false, toggle: vi.fn() }));
vi.mock("#/components/agent/tools-panel.tsx", () => ({
	useAgentPanel: () => ({
		open: panel.open,
		wide: false,
		toggle: panel.toggle,
		setWide: vi.fn(),
	}),
}));

const { ChatHeader } = await import("./chat-header.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	panel.open = false;
	panel.toggle.mockReset();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

const rename = vi.fn(async (_: string) => {});
const render = (state: string, title?: string) =>
	act(() =>
		root.render(
			createElement(ChatHeader, {
				name: "Ledger",
				character: "moon-fox",
				status: runState(state),
				...(title ? { title, onRename: rename } : {}),
			}),
		),
	);
const pill = () => host.querySelector("button") as HTMLButtonElement;

describe("the chat's head", () => {
	it("names the agent, with no state word: its character shows how it stands", () => {
		render("working");
		expect(pill().getAttribute("aria-label")).toBe("Ledger tools");
		expect(pill().textContent).toBe("Ledger");
		render("idle");
		expect(pill().textContent).not.toContain("Done");
	});

	it("shows the chat's name and renames it in place", async () => {
		rename.mockClear();
		render("idle", "Refund policy summary");
		const name = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Rename Refund policy summary"]',
		);
		expect(name?.textContent).toBe("Refund policy summary");
		act(() => name?.click());
		const field = host.querySelector<HTMLInputElement>(
			'input[aria-label="Chat title"]',
		);
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(field, "Refunds");
			field?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			field?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
			);
		});
		expect(rename).toHaveBeenCalledWith("Refunds");
	});

	it("toggles the agent's panel, and says whether it is open", () => {
		render("idle");
		expect(pill().getAttribute("aria-expanded")).toBe("false");
		act(() => pill().click());
		expect(panel.toggle).toHaveBeenCalledOnce();
		panel.open = true;
		render("idle");
		expect(pill().getAttribute("aria-expanded")).toBe("true");
	});
});
