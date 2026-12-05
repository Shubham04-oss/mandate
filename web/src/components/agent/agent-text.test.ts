import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { safeHref } from "#/components/ai-elements/message.tsx";
import { AgentText, streamedLength } from "./agent-text.tsx";

const html = (text: string) =>
	renderToStaticMarkup(createElement(AgentText, { text }));

describe("a reply as Markdown", () => {
	it("sets lists, bold, italics and code instead of showing the marks", () => {
		const out = html(
			"Here are the tools:\n\n- **Web**\n  - `web.search`: search\n\n*(Some ask first.)*",
		);
		expect(out).toContain("<ul");
		expect(out).toContain("<strong");
		expect(out).toContain("<em>(Some ask first.)</em>");
		expect(out).toContain(">web.search</code>");
		expect(out).not.toContain("**");
	});

	it("opens web links in a new tab, bare addresses too", () => {
		const out = html(
			"See [the policy](https://acme.com/p) or https://acme.com/q",
		);
		expect(out).toContain('href="https://acme.com/p"');
		expect(out).toContain('href="https://acme.com/q"');
		expect(out).toContain('target="_blank"');
		expect(out).toContain('rel="noopener noreferrer nofollow"');
	});

	it("shows each link's host, so its text can't hide where it goes", () => {
		const out = html("[your bank](https://evil.test/login?u=1)");
		expect(out).toContain('href="https://evil.test/login?u=1"');
		expect(out).toMatch(/your bank<span[^>]*>\(evil\.test\)<\/span><\/a>/);
	});

	it("never makes a link of anything but a web address", () => {
		expect(safeHref("javascript:alert(1)")).toBe("");
		expect(safeHref("data:text/html,x")).toBe("");
		expect(safeHref("/settings")).toBe("");
		expect(safeHref("HTTPS://acme.com")).toBe("HTTPS://acme.com");
		const out = html("[click](javascript:alert(1))");
		expect(out).not.toContain("href");
		expect(out).toContain("click");
	});

	it("never renders HTML or images from the message", () => {
		// raw HTML shows as harmless text, never as an element
		const raw = html(
			'<img src="https://evil.test/x"><script>alert(1)</script>',
		);
		expect(raw).not.toContain("<img");
		expect(raw).not.toContain("<script");
		expect(raw).toContain("&lt;script&gt;");
		// a Markdown image is left out entirely, address and all
		const image = html("![leak](https://evil.test/?d=secret)");
		expect(image).not.toContain("<img");
		expect(image).not.toContain("secret");
	});
});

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
