// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Activity } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({
	activity: vi.fn(),
	navigate: vi.fn(),
	search: { activity: true } as Record<string, unknown>,
}));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { ...mod.api, activity: mocks.activity } };
});
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({ to, children }: { to: string; children: ReactNode }) =>
		createElement("a", { href: to }, children),
	useNavigate: () => mocks.navigate,
	useSearch: ({ select }: { select: (s: unknown) => unknown }) =>
		select(mocks.search),
}));

const { ActivityPanel, ActivityButton } = await import("./activity-panel.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ada = { id: "mem_ada", name: "Ada", email: null };
const ops = {
	id: "agt_ops",
	name: "Ops bot",
	kind: "team" as const,
	owner: { id: "team_1", name: "Ops" },
	enabled: true,
};
const ran = (id: string, at: Date): Activity => ({
	id,
	at: at.toISOString(),
	agent: ops,
	member: ada,
	tool: "slack.reply",
	decision: "run",
});

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	mocks.activity.mockReset();
	mocks.navigate.mockReset();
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
const settle = () => act(async () => {});
const sections = () =>
	[...host.querySelectorAll("button[aria-expanded]")].map((b) => [
		b.textContent,
		b.getAttribute("aria-expanded"),
	]);

describe("Activity in the right panel", () => {
	it("shows skeleton rows while it loads, then a section a day with the latest open", async () => {
		let answer: (v: { items: Activity[] }) => void = () => {};
		mocks.activity.mockReturnValue(new Promise((r) => (answer = r)));
		await render(createElement(ActivityPanel, { me: ada.id }));
		expect(host.querySelector('output[aria-label="Loading"]')).not.toBeNull();
		const now = new Date();
		const before = new Date(now);
		before.setDate(now.getDate() - 1);
		await act(async () =>
			answer({ items: [ran("a1", now), ran("a2", now), ran("a3", before)] }),
		);
		expect(sections()).toEqual([
			["Today2", "true"],
			["Yesterday1", "false"],
		]);
		expect(host.textContent).toContain("Ops bot replied in Slack");
	});

	it("says when there's nothing yet, and when it didn't load, with a retry", async () => {
		mocks.activity.mockResolvedValueOnce({ items: [] });
		await render(createElement(ActivityPanel, { me: ada.id }));
		await settle();
		expect(host.textContent).toContain("Nothing yet.");
		await act(async () => root.unmount());
		root = createRoot(host);
		mocks.activity.mockRejectedValueOnce(new Error("down"));
		await render(createElement(ActivityPanel, { me: ada.id }));
		await settle();
		expect(host.querySelector("[role=alert]")?.textContent).toBe(
			"Activity couldn't load.",
		);
		mocks.activity.mockResolvedValueOnce({ items: [] });
		const retry = [...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Try again",
		);
		await act(async () => retry?.click());
		await settle();
		expect(mocks.activity).toHaveBeenCalledTimes(3);
		expect(host.textContent).toContain("Nothing yet.");
	});

	it("closes from its button, replacing the step so Back doesn't reopen it", async () => {
		mocks.activity.mockResolvedValue({ items: [] });
		await render(createElement(ActivityPanel, { me: ada.id }));
		const close = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Close Activity"]',
		);
		await act(async () => close?.click());
		const call = mocks.navigate.mock.calls[0][0];
		expect(call.replace).toBe(true);
		expect(call.search({ activity: true, settings: "agent" })).toEqual({
			activity: undefined,
			settings: "agent",
		});
	});

	it("opens from the sidebar's icon over the page you're on", async () => {
		mocks.search = {};
		await render(createElement(ActivityButton));
		const button = host.querySelector<HTMLButtonElement>(
			'button[aria-label="Activity"]',
		);
		expect(button?.getAttribute("aria-pressed")).toBe("false");
		await act(async () => button?.click());
		const call = mocks.navigate.mock.calls[0][0];
		expect(call.to).toBe(".");
		expect(call.replace).toBe(false);
		expect(call.search({ view: "fyi" })).toEqual({
			view: "fyi",
			activity: true,
		});
		mocks.search = { activity: true };
	});
});
