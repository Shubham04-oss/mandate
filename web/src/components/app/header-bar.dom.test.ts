// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { HeaderBar } = await import("./header-bar.tsx");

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

// happy-dom has no layout, so this pins the structure that keeps them apart; the overlap itself was
// checked in Chromium at 375 × 812.
describe("the app's header on a phone (375 px)", () => {
	it("sets the menu, a long chat title and the actions side by side, so none covers another", () => {
		act(() =>
			root.render(
				createElement(HeaderBar, {
					menu: createElement("button", { type: "button" }, "Menu"),
					actions: [
						createElement("button", { key: "n", type: "button" }, "3 need you"),
						createElement("span", { key: "a" }, "Ada"),
					],
					// biome-ignore lint/correctness/noChildrenProp: tests are .ts (no JSX), and the props type requires children
					children: createElement(
						"span",
						{ className: "truncate" },
						"Summarise the quarterly revenue figures for the Acme renewal",
					),
				}),
			),
		);
		const header = host.querySelector("header");
		const [menu, title, actions] = [...(header?.children ?? [])];
		expect(menu?.textContent).toBe("Menu");
		expect(title?.textContent).toContain("Summarise the quarterly revenue");
		expect(actions?.textContent).toBe("3 need youAda");
		// in the row's flow: nothing is laid over the title, as the pinned menu and avatar were
		for (const part of [menu, title, actions])
			expect(classes(part)).not.toContain("absolute");
		// the ends take equal shares, so a short title stays centred; a long one shrinks between them
		for (const end of [menu, actions])
			expect(classes(end)).toEqual(
				expect.arrayContaining(["flex-1", "basis-0"]),
			);
		expect(classes(title)).toContain("min-w-0");
		// from the split up the rails hold the menu and actions
		for (const end of [menu, actions])
			expect(classes(end)).toContain("split:hidden");
	});
});
