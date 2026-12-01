import { cn } from "cn";
import { describe, expect, it } from "vitest";

describe("cn", () => {
	it("keeps an ink beside a Finish type size", () => {
		expect(cn("text-meta text-muted-foreground")).toBe(
			"text-meta text-muted-foreground",
		);
		expect(cn("text-primary-foreground", "text-ui")).toBe(
			"text-primary-foreground text-ui",
		);
	});

	it("lets a later Finish size, weight or shadow win", () => {
		expect(cn("text-meta text-body")).toBe("text-body");
		expect(cn("font-medium font-label")).toBe("font-label");
		expect(cn("shadow-ring", "shadow-ring-strong")).toBe("shadow-ring-strong");
		expect(cn("rounded-md", "rounded-item")).toBe("rounded-item");
	});
});
