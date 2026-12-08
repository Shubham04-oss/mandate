// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({ to, children }: { to: string; children: ReactNode }) =>
		createElement("a", { href: to }, children),
}));

const { PageNotFound } = await import("./page-states.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("says an address has no page and offers the way home", async () => {
	const host = document.createElement("div");
	const root = createRoot(host);
	await act(async () => root.render(createElement(PageNotFound)));
	expect(host.querySelector("main h1")?.textContent).toBe(
		"There's no page here",
	);
	expect(document.title).toBe("Page not found · oryxa");
	expect(host.querySelector("a")?.getAttribute("href")).toBe("/");
	await act(async () => root.unmount());
});
