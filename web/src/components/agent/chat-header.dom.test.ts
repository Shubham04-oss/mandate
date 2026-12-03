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

const { ChatHeader, chatStateLabel } = await import("./chat-header.tsx");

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

const render = (state: string) =>
	act(() =>
		root.render(
			createElement(ChatHeader, {
				name: "Ledger",
				character: "moon-fox",
				status: runState(state),
			}),
		),
	);
const pill = () => host.querySelector("button") as HTMLButtonElement;

describe("the chat's head", () => {
	it("names the agent and how it stands", () => {
		render("working");
		expect(pill().getAttribute("aria-label")).toBe("Ledger tools");
		expect(pill().textContent).toContain("Ledger");
		expect(pill().textContent).toContain("Working");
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

describe("the head's state word", () => {
	it("says Working while it runs and Done once finished", () => {
		expect(chatStateLabel(runState("working"))).toBe("Working");
		expect(chatStateLabel(runState("idle"))).toBe("Done");
	});

	it("says Idle for every other run, as the artboard has only three states", () => {
		expect(chatStateLabel(runState("waiting"))).toBe("Idle");
		expect(chatStateLabel(runState("failed"))).toBe("Idle");
		expect(chatStateLabel(runState("expired"))).toBe("Idle");
	});
});
