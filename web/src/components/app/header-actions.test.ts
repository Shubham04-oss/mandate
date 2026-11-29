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
	});

	it("is not there at all when nothing waits", () => {
		expect(
			renderToStaticMarkup(createElement(ApprovalsAction, { waiting: [] })),
		).toBe("");
	});
});
