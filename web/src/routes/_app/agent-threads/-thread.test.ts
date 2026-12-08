import { describe, expect, it, vi } from "vitest";
import { ApiError } from "#/lib/api/index.ts";

const mocks = vi.hoisted(() => ({ get: vi.fn(), byId: vi.fn() }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return {
		...mod,
		api: {
			agentThreads: { get: mocks.get },
			directory: { byId: mocks.byId },
		},
	};
});

const { loadThread } = await import("./$threadId.tsx");
const ctx = { cause: "enter" as const, params: { threadId: "ath_1" } };

describe("the agent thread page's loader", () => {
	it("is empty for a thread that's gone or not yours", async () => {
		mocks.get.mockRejectedValue(new ApiError("not_found", "Not found.", 404));
		expect(await loadThread(ctx)).toEqual({ thread: null, names: {} });
	});

	it("fails on anything else, so the page offers a retry", async () => {
		mocks.get.mockRejectedValue(new ApiError("internal", "Down.", 500));
		await expect(loadThread(ctx)).rejects.toThrow("Down.");
	});

	it("loads the names the thread shows", async () => {
		const thread = {
			id: "ath_1",
			asker: { agent: "agt_a", member: "mem_a" },
			target: { agent: "agt_b", team: null },
		};
		mocks.get.mockResolvedValue(thread);
		mocks.byId.mockResolvedValue({ status: "none" });
		expect(await loadThread(ctx)).toEqual({ thread, names: {} });
		expect(mocks.byId).toHaveBeenCalledTimes(3);
	});
});
