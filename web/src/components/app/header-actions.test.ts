import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApprovalsAction, HeaderAction } from "./header-actions.tsx";

describe("a header action", () => {
	it("starts as an icon with its count, its panel shut to keyboards and readers", () => {
		const html = renderToStaticMarkup(
			createElement(HeaderAction, {
				label: "2 need you",
				icon: "shield-check",
				count: 2,
				// biome-ignore lint/correctness/noChildrenProp: tests are .ts (no JSX), and the props type requires children
				children: createElement("p", null, "inside"),
			}),
		);
		expect(html).toContain('aria-label="2 need you"');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toMatch(/<section[^>]*aria-label="2 need you"[^>]*inert/);
		// mounted on first open, so an ask in it isn't counted as shown on every page load
		expect(html).not.toContain("inside");
		// below the split it spans the screen with a gutter clear of any notch, rather than running
		// off the left
		expect(html).toMatch(
			/class="fixed[^"]*right-\[calc\(0\.75rem\+env\(safe-area-inset-right\)\)\] left-\[calc\(0\.75rem\+env\(safe-area-inset-left\)\)\][^"]*split:absolute/,
		);
	});

	it("is not there at all when nothing waits", () => {
		expect(
			renderToStaticMarkup(createElement(ApprovalsAction, { waiting: [] })),
		).toBe("");
	});
});
