// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolApp } from "#/lib/api/index.ts";

const apps = vi.hoisted(() => vi.fn());
vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { ...mod.api, tools: { apps } } };
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	useParams: () => "cnv_1",
}));

const { ToolsRail } = await import("./app-shell.tsx");
const { TooltipProvider } = await import("#/components/ui/tooltip.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const gmail: ToolApp = {
	slug: "gmail",
	name: "Gmail",
	logo: null,
	description: null,
	actions: 12,
	connectable: true,
	state: { mode: "member", connected: true },
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	apps.mockResolvedValue({
		enabled: [gmail],
		items: [],
		next_cursor: null,
		total: 1,
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

describe("the right sidebar in a chat", () => {
	it("has only buttons that change the side panel, or the sidebar itself", async () => {
		const onSearch = vi.fn();
		await act(async () =>
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(ToolsRail, {
						open: false,
						onToggle: () => {},
						approvals: [],
						search: { panel: "apps" },
						onSearch,
						activity: null,
						needsYou: null,
					}),
				),
			),
		);
		const buttons = [...host.querySelectorAll("button")];
		// a connected app or "Connect apps" would only open the Apps panel already showing
		expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
			"Browser",
			"Apps",
			"Expand tools",
		]);
		await act(async () => buttons[0].click());
		await act(async () => buttons[1].click());
		expect(onSearch.mock.calls.map(([s]) => s.panel)).toEqual([
			"browser",
			undefined,
		]);
	});
});
