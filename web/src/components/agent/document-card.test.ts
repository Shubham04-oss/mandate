import { describe, expect, it } from "vitest";
import { documentHost } from "./document-card.tsx";
import { documentFileName } from "./panels.tsx";

describe("a document's names", () => {
	it("shows the site a page came from, or a browser session's host as it is", () => {
		expect(documentHost("https://www.acme.com/legal/refunds")).toBe("acme.com");
		expect(documentHost("help.acme.com")).toBe("help.acme.com");
		expect(documentHost(null)).toBeNull();
	});

	it("downloads under a safe file name from its title, never an empty one", () => {
		expect(documentFileName("Refund policy · Acme Help Center")).toBe(
			"Refund policy Acme Help Center.txt",
		);
		expect(documentFileName("../../etc/passwd")).toBe(".. .. etc passwd.txt");
		expect(documentFileName("   ")).toBe("document.txt");
	});
});
