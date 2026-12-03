import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

describe("the eyebrow over Settings pages and on Home cards", () => {
	it("is a plain label: the Website Language retired its orange dash", () => {
		expect(css).toMatch(/\.eyebrow\s*\{/);
		expect(css).not.toMatch(/\.eyebrow::before/);
	});
});

describe("the shell's glass (ORY-234)", () => {
	it("blurs what's behind, and turns solid when the device asks for less transparency", () => {
		const glass = css.match(/@utility glass \{[\s\S]*?\n\}/)?.[0] ?? "";
		expect(glass).toMatch(/backdrop-filter: blur\(24px\) saturate\(140%\)/);
		expect(glass).toMatch(
			/prefers-reduced-transparency: reduce\)[\s\S]*backdrop-filter: none[\s\S]*var\(--glass-solid\)/,
		);
	});

	it("has its own values in both themes", () => {
		const light = css.match(/\.light \{[\s\S]*?\n\}/)?.[0] ?? "";
		for (const token of [
			"--glass-bg",
			"--sidebar-bg",
			"--main-bg",
			"--hairline",
		])
			expect(light).toContain(`${token}:`);
	});
});
