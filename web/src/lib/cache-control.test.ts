import { describe, expect, it } from "vitest";
import {
	pageCacheControl,
	relayCacheControl,
	withCacheControl,
} from "./cache-control.ts";

describe("the Worker's caching", () => {
	it("revalidates pages every time and keeps them out of shared caches", () => {
		expect(pageCacheControl).toBe("private, no-cache");
	});

	it("never keeps a relayed response", () => {
		expect(relayCacheControl).toBe("no-store");
	});

	it("is set on a response, replacing any earlier value and keeping the rest", async () => {
		const original = new Response("<p>hi</p>", {
			status: 201,
			headers: { "Content-Type": "text/html", "Cache-Control": "max-age=600" },
		});
		const out = withCacheControl(original, pageCacheControl);
		expect(out.status).toBe(201);
		expect(out.headers.get("Content-Type")).toBe("text/html");
		expect(out.headers.get("Cache-Control")).toBe("private, no-cache");
		expect(await out.text()).toBe("<p>hi</p>");
	});
});
