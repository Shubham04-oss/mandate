import { describe, expect, it } from "vitest";
import { startsWithHost } from "./message.tsx";

describe("a link's host after its words", () => {
	it("is left off when the words are already the address", () => {
		expect(startsWithHost("https://oryxa.in", "https://oryxa.in/")).toBe(true);
		expect(
			startsWithHost("www.Acme.com/pricing", "https://acme.com/pricing"),
		).toBe(true);
		expect(startsWithHost(["acme.com", "/a"], "https://acme.com/a")).toBe(true);
	});

	it("stays for words, lookalikes and marked-up text", () => {
		expect(startsWithHost("our pricing", "https://acme.com/pricing")).toBe(
			false,
		);
		// the words name another site than the link goes to
		expect(startsWithHost("acme.com", "https://acme.com.evil.net/")).toBe(
			false,
		);
		expect(startsWithHost("acme.com", "https://acme.com@evil.net/")).toBe(
			false,
		);
		expect(startsWithHost("acme.co", "https://acme.com/")).toBe(false);
		expect(startsWithHost(null, "https://acme.com/")).toBe(false);
	});
});
