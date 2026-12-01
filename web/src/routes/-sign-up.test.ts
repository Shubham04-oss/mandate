// @vitest-environment happy-dom
import { isRedirect } from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ has: vi.fn() }));
vi.mock("#/lib/api/index.ts", async (real) => ({
	...(await real<object>()),
	hasSession: session.has,
}));

const { Route } = await import("./sign-up.tsx");

/** Where /sign-up's beforeLoad sends the browser, or null when the form shows. */
async function goesTo() {
	const before = Route.options.beforeLoad;
	if (typeof before !== "function") return null;
	try {
		await (before as () => unknown)();
	} catch (e) {
		if (isRedirect(e)) return { to: e.options.to, replace: e.options.replace };
		throw e;
	}
	return null;
}

beforeEach(() => session.has.mockReset());

describe("a visit to /sign-up", () => {
	it("goes Home when the person is already signed in", async () => {
		session.has.mockResolvedValue(true);
		expect(await goesTo()).toEqual({ to: "/", replace: true });
	});

	it("shows the form to someone signed out", async () => {
		session.has.mockResolvedValue(false);
		expect(await goesTo()).toBeNull();
	});
});
