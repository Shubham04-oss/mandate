import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StateMark } from "./marks.tsx";

describe("a conversation's mark", () => {
	const html = (state: Parameters<typeof StateMark>[0]["state"]) =>
		renderToStaticMarkup(createElement(StateMark, { state }));

	it("uses the run-state words, and says nothing when done", () => {
		expect(html("working")).toContain('aria-label="Running"');
		expect(html("waiting")).toContain('aria-label="Waiting for you"');
		expect(html("expired")).toContain('aria-label="Stopped"');
		expect(html("failed")).toContain('aria-label="Failed"');
		expect(html("idle")).toBe("");
	});
});
