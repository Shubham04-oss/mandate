// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ list: vi.fn(), change: vi.fn() }));

vi.mock("#/lib/api/index.ts", async (real) => {
	const mod = await real<typeof import("#/lib/api/index.ts")>();
	return { ...mod, api: { settings: api } };
});

const { useSettings } = await import("./use-settings.ts");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
let hook: ReturnType<typeof useSettings>;

function Probe() {
	hook = useSettings("member");
	return null;
}

/** A save the test settles by hand, to order the core's answers. */
function pending() {
	let settle!: { ok: () => void; fail: () => void };
	const p = new Promise<void>((resolve, reject) => {
		settle = { ok: resolve, fail: () => reject(new Error("refused")) };
	});
	return { p, ...settle };
}

beforeEach(async () => {
	api.list.mockReset().mockResolvedValue({
		settings: [{ name: "mode", value: "a", source: "default" }],
	});
	api.change.mockReset();
	host = document.createElement("div");
	root = createRoot(host);
	await act(async () => root.render(createElement(Probe)));
});

afterEach(async () => {
	await act(async () => root.unmount());
});

describe("a setting changed twice before the page redraws", () => {
	it("puts back the value the failed change replaced, not the one from the last render", async () => {
		const first = pending();
		const second = pending();
		api.change.mockReturnValueOnce(first.p).mockReturnValueOnce(second.p);
		// both from the same render: the second change's "before" is "b", not the rendered "a"
		const { change } = hook;
		await act(async () => {
			void change("mode", "b");
			void change("mode", "c");
		});
		await act(async () => first.ok());
		await act(async () => second.fail());
		expect(hook.values?.mode).toBe("b");
		expect(hook.error).toBe("That didn't save. Try again.");
	});

	it("leaves a later change standing when an earlier one fails", async () => {
		const first = pending();
		const second = pending();
		api.change.mockReturnValueOnce(first.p).mockReturnValueOnce(second.p);
		await act(async () => void hook.change("mode", "b"));
		await act(async () => void hook.change("mode", "c"));
		await act(async () => second.ok());
		await act(async () => first.fail());
		expect(hook.values?.mode).toBe("c");
	});

	it("puts back the loaded value when the only change fails", async () => {
		api.change.mockRejectedValueOnce(new Error("refused"));
		await act(async () => hook.change("mode", "b"));
		expect(hook.values?.mode).toBe("a");
	});
});
