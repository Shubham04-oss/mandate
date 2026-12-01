import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

describe("the eyebrow over Settings pages and on Home cards", () => {
	it("is a plain label: the Website Language retired its orange dash", () => {
		expect(css).toMatch(/\.eyebrow\s*\{/);
		expect(css).not.toMatch(/\.eyebrow::before/);
	});
});
