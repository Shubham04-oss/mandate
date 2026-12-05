// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	getRouteApi: () => ({
		useLoaderData: () => ({
			me: {
				org: { name: "Northstar" },
				person: { id: "ada", name: "Ada" },
				is_admin: false,
			},
		}),
	}),
}));

const { SettingsDialog } = await import("./settings-dialog.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const viewport = (width: number, height: number) =>
	(
		window as unknown as {
			happyDOM: { setViewport: (v: { width: number; height: number }) => void };
		}
	).happyDOM.setViewport({ width, height });

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	viewport(375, 812);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	viewport(1024, 768);
});

const classes = (el: Element | null | undefined) =>
	(el?.getAttribute("class") ?? "").split(/\s+/);

describe("Settings on a phone (375 px)", () => {
	it("scrolls the sections in a strip that ends before the close button, focus on the open one", async () => {
		await act(async () =>
			root.render(
				createElement(SettingsDialog, {
					section: "tools",
					onSection: () => {},
				}),
			),
		);
		await act(() => new Promise<void>((r) => setTimeout(r, 50)));
		const nav = document.querySelector("nav[aria-label=Settings]");
		const strip = nav?.querySelector(":scope > div:last-child");
		const open = nav?.querySelector("[aria-current=page]");
		expect(open?.textContent).toBe("Tools");
		// the sections scroll inside the strip; the band keeps room at its end for the close button
		expect(classes(strip)).toContain("max-[720px]:overflow-x-auto");
		expect(strip?.contains(open ?? null)).toBe(true);
		expect(classes(nav)).not.toContain("max-[720px]:overflow-x-auto");
		expect(classes(nav)).toContain("max-[720px]:pr-14");
		// each group keeps its full width, so a label that could wrap doesn't let the next group in
		for (const group of strip?.children ?? [])
			expect(classes(group)).toContain("max-[720px]:shrink-0");
		const close = document.querySelector("[data-slot=dialog-close]");
		expect(close?.getAttribute("aria-label")).toBe("Close");
		expect(nav?.contains(close)).toBe(false);
		// focus starts on the open section, which brings it into the strip rather than past its edge
		expect(document.activeElement).toBe(open);
	});
});
