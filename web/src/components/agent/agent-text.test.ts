import { describe, expect, it } from "vitest";
import { streamedLength } from "./agent-text.tsx";

describe("a reply writing itself out", () => {
	const text = "The new refund policy gives thirty days.";

	it("starts empty and ends whole", () => {
		expect(streamedLength(text, 0)).toBe(0);
		expect(streamedLength(text, 1_400)).toBe(text.length);
		expect(streamedLength(text, 99_999)).toBe(text.length);
	});

	it("stops at the end of a word part way through", () => {
		const n = streamedLength(text, 500);
		expect(n).toBeGreaterThan(0);
		expect(n).toBeLessThan(text.length);
		expect(text[n]).toBe(" ");
	});

	it("only grows", () => {
		let last = 0;
		for (let ms = 0; ms <= 1_400; ms += 50) {
			const n = streamedLength(text, ms);
			expect(n).toBeGreaterThanOrEqual(last);
			last = n;
		}
	});
});
