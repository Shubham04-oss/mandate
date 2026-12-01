import { describe, expect, it } from "vitest";
import { sourcesOf } from "./sources.ts";

describe("a reply's sources", () => {
	it("lists each linked page once, in order, with a Markdown link's words as its title", () => {
		const text =
			"See [the refund policy](https://acme.com/legal/refunds) and https://help.acme.com/t/1. " +
			"Again: https://acme.com/legal/refunds, and www: https://www.example.org/";
		expect(sourcesOf(text)).toEqual([
			{
				url: "https://acme.com/legal/refunds",
				host: "acme.com",
				title: "the refund policy",
			},
			{ url: "https://help.acme.com/t/1", host: "help.acme.com", title: null },
			{ url: "https://www.example.org/", host: "example.org", title: null },
		]);
	});

	it("takes only web addresses, never a script or mail link", () => {
		expect(
			sourcesOf("[x](javascript:alert(1)) mailto:a@b.c ftp://files.test/x"),
		).toEqual([]);
	});

	it("stops at the limit", () => {
		const many = Array.from(
			{ length: 12 },
			(_, i) => `https://s${i}.test/`,
		).join(" ");
		expect(sourcesOf(many, 3)).toHaveLength(3);
	});
});
