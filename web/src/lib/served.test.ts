import { beforeEach, describe, expect, it, vi } from "vitest";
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
