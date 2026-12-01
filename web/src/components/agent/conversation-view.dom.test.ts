// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Conversation } from "#/lib/api/index.ts";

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
}));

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
	created_at: "2026-12-01T10:00:00Z",
	updated_at: "2026-12-01T10:00:00Z",
};

let host: HTMLElement;
let root: Root;

beforeEach(() => {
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
