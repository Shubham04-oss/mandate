import { describe, expect, it } from "vitest";
import { highlight, knownLang } from "./highlight.ts";

describe("highlighting a reply's code", () => {
	it("knows the everyday names a fence uses", () => {
		expect(knownLang("ts")).toBe("typescript");
		expect(knownLang("Shell")).toBe("bash");
		expect(knownLang("json")).toBe("json");
		expect(knownLang("cobol")).toBeNull();
		expect(knownLang(undefined)).toBeNull();
	});

	it("colours code with the JavaScript engine, a colour for each theme", async () => {
		const lines = await highlight('{ "days": 30 }', "json");
		expect(lines).toHaveLength(1);
		const text = lines?.[0].map((t) => t.content).join("");
		expect(text).toBe('{ "days": 30 }');
		const coloured = lines?.[0].find((t) => t.content.includes("days"));
		expect(coloured?.light).toMatch(/^#/);
		expect(coloured?.dark).toMatch(/^#/);
	});

	it("leaves a language it doesn't know as plain text", async () => {
		expect(await highlight("PERFORM X", "cobol")).toBeNull();
	});
});
