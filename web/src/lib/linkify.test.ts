import { describe, expect, it } from "vitest";
import { inlineRuns, linkify } from "./linkify.ts";

describe("linkify", () => {
	it("keeps plain text as text", () => {
		expect(linkify("No links here.")).toEqual([
			{ kind: "text", text: "No links here." },
		]);
	});

	it("turns web addresses into links, leaving sentence punctuation outside", () => {
		expect(linkify("Details are at https://help.acme.com/refunds.")).toEqual([
			{ kind: "text", text: "Details are at " },
			{
				kind: "link",
				href: "https://help.acme.com/refunds",
				text: "https://help.acme.com/refunds",
			},
			{ kind: "text", text: "." },
		]);
	});

	it("never links anything but http and https", () => {
		const s = linkify("javascript:alert(1) and data:text/html,x");
		expect(s.every((p) => p.kind === "text")).toBe(true);
	});

	it("doesn't take markup along with an address", () => {
		const s = linkify('<a href="https://evil.example">x</a>');
		expect(s.find((p) => p.kind === "link")).toEqual({
			kind: "link",
			href: "https://evil.example",
			text: "https://evil.example",
		});
	});
});

describe("inlineRuns", () => {
	it("drops the backticks around inline code, keeping a link inside it a link", () => {
		expect(
			inlineRuns("The request to read `https://example.com` was denied."),
		).toEqual([
			{ kind: "text", text: "The request to read ", code: false },
			{
				kind: "link",
				href: "https://example.com",
				text: "https://example.com",
				code: true,
			},
			{ kind: "text", text: " was denied.", code: false },
		]);
	});

	it("marks plain code as code, and links outside it as links", () => {
		expect(inlineRuns("Run `ls -la` then see https://acme.com")).toEqual([
			{ kind: "text", text: "Run ", code: false },
			{ kind: "text", text: "ls -la", code: true },
			{ kind: "text", text: " then see ", code: false },
			{
				kind: "link",
				href: "https://acme.com",
				text: "https://acme.com",
				code: false,
			},
		]);
	});

	it("leaves a lone or empty backtick as written", () => {
		expect(inlineRuns("half `written")).toEqual([
			{ kind: "text", text: "half `written", code: false },
		]);
		expect(inlineRuns("a `` b")).toEqual([
			{ kind: "text", text: "a `` b", code: false },
		]);
	});
});
