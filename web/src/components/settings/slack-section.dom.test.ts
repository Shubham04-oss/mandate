// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "#/lib/api/index.ts";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	remove: vi.fn(),
	agents: vi.fn(),
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			channels: { list: api.list, remove: api.remove },
			agents: api.agents,
		},
	};
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	getRouteApi: () => ({
		useLoaderData: () => ({ me: { person: { id: "ann" }, is_admin: true } }),
	}),
	Link: ({ children }: { children: ReactNode }) =>
		createElement("a", null, children),
}));

const { SlackSection } = await import("./slack-section.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	for (const f of Object.values(api)) f.mockReset();
	api.agents.mockResolvedValue({ items: [] });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const shown = async () => {
	await act(async () => root.render(createElement(SlackSection)));
	await act(async () => {
		await new Promise((r) => setTimeout(r, 20));
	});
	return host.textContent ?? "";
};

const NOT_SET_UP = "Slack isn't set up for oryxa yet.";
const FAILED = "Slack couldn't be loaded. Try again in a moment.";

describe("Settings › Slack when the channel list doesn't load", () => {
	it("says Slack isn't set up when the core has no channel routes (404)", async () => {
		api.list.mockRejectedValue(new ApiError("not_found", "Not found.", 404));
		const text = await shown();
		expect(text).toContain(NOT_SET_UP);
		expect(text).not.toContain(FAILED);
	});

	it("keeps the error for a request that got no answer", async () => {
		api.list.mockRejectedValue(
			new ApiError("unreachable", "Can't reach oryxa right now.", 0),
		);
		const text = await shown();
		expect(text).toContain(FAILED);
		expect(text).not.toContain(NOT_SET_UP);
	});

	it("keeps the error for a server failure (5xx)", async () => {
		api.list.mockRejectedValue(
			new ApiError("internal", "Something went wrong.", 500),
		);
		const text = await shown();
		expect(text).toContain(FAILED);
		expect(text).not.toContain(NOT_SET_UP);
	});
});

describe("Settings › Slack, removing the app", () => {
	const button = (name: string) =>
		[...document.querySelectorAll("button")].find(
			(b) => b.textContent === name,
		);

	it("asks before removing it from the workspace", async () => {
		api.list.mockResolvedValue({
			channels: [
				{
					kind: "slack",
					enabled: true,
					linked: false,
					installation: { id: "inst_1", agent: null },
				},
			],
		});
		api.remove.mockResolvedValue(undefined);
		await shown();
		await act(async () => button("Remove")?.click());
		expect(api.remove).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Remove oryxa from Slack?");
		await act(async () => button("Remove from Slack")?.click());
		expect(api.remove).toHaveBeenCalledExactlyOnceWith("inst_1");
	});
});
