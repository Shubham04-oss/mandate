import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "#/lib/api/index.ts";
import { ifServed, resetServed } from "#/lib/served.ts";

beforeEach(() => resetServed());

describe("ifServed", () => {
	it("passes a served route's answer through, every time", async () => {
		const load = vi.fn().mockResolvedValue(["room"]);
		expect(await ifServed("/v1/rooms", load)).toEqual(["room"]);
		expect(await ifServed("/v1/rooms", load)).toEqual(["room"]);
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("asks a route the core answers 404 only once", async () => {
		const load = vi
			.fn()
			.mockRejectedValue(new ApiError("not_found", "Not found.", 404));
		expect(await ifServed("/v1/rooms", load)).toBeNull();
		expect(await ifServed("/v1/rooms", load)).toBeNull();
		expect(load).toHaveBeenCalledTimes(1);
		// another route is still asked
		const dms = vi.fn().mockResolvedValue([]);
		expect(await ifServed("/v1/dms", dms)).toEqual([]);
	});

	it("asks again after a failure that isn't a 404", async () => {
		const load = vi
			.fn()
			.mockRejectedValueOnce(new ApiError("internal", "Down.", 503))
			.mockResolvedValue(["room"]);
		expect(await ifServed("/v1/rooms", load)).toBeNull();
		expect(await ifServed("/v1/rooms", load)).toEqual(["room"]);
	});
});

describe("ifServed across a reload", () => {
	const store = new Map<string, string>();
	// a reload: the modules start again, the tab's storage stays
	let Fresh = ApiError;
	const fresh = async () => {
		vi.resetModules();
		Fresh = (await import("#/lib/api/index.ts")).ApiError;
		return import("#/lib/served.ts");
	};
	const notFound = () =>
		vi.fn(() => Promise.reject(new Fresh("not_found", "Not found.", 404)));
	beforeEach(() => {
		store.clear();
		vi.stubGlobal("sessionStorage", {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => store.set(k, v),
			removeItem: (k: string) => store.delete(k),
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("remembers a 404 in the tab, so a reload doesn't ask again", async () => {
		const load = notFound();
		expect(await (await fresh()).ifServed("/v1/channels", load)).toBeNull();
		const again = await fresh();
		expect(again.isUnserved("/v1/channels")).toBe(true);
		expect(await again.ifServed("/v1/channels", load)).toBeNull();
		expect(load).toHaveBeenCalledTimes(1);
	});

	it("asks as usual when storage holds something else", async () => {
		store.set("oryxa.unserved", "{not json");
		expect((await fresh()).isUnserved("/v1/channels")).toBe(false);
		store.set("oryxa.unserved", '"/v1/rooms"');
		expect((await fresh()).isUnserved("/v1/rooms")).toBe(false);
	});

	it("still remembers for the page load when storage is blocked", async () => {
		const blocked = () => {
			throw new Error("blocked");
		};
		vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked });
		const served = await fresh();
		const load = notFound();
		expect(await served.ifServed("/v1/rooms", load)).toBeNull();
		expect(await served.ifServed("/v1/rooms", load)).toBeNull();
		expect(load).toHaveBeenCalledTimes(1);
	});
});
