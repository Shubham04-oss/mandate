import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { nextDoodle, Thinking } from "./thinking.tsx";

describe("your agent at work", () => {
	it("shows a doodle and says what it's doing, as one live status", () => {
		const html = renderToStaticMarkup(
			createElement(Thinking, {
				steps: [{ tool: "web.read_page", status: "running" }],
				since: Date.now(),
			}),
		);
		expect(html).toMatch(/^<output/);
		expect(html).toContain('class="doodle"');
		// the band is sized to the words: 18 characters
		expect(html).toContain(
			'<span class="shimmer" style="--shimmer-len:18">Reading a web page</span>',
		);
	});

	it("cycles through every doodle and comes back to the first", () => {
		const seen = [0];
		for (let i = nextDoodle(0); i !== 0; i = nextDoodle(i)) seen.push(i);
		expect(seen).toEqual([0, 1, 2, 3, 4]);
	});
});
