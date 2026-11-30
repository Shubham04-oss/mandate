// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The stream's callbacks, kept so the test decides when the first frame arrives or the link drops.
const stream = vi.hoisted(() => ({
	callbacks: {} as { firstFrame?: () => void; disconnect?: () => void },
}));

vi.mock("../../../vendor/dcv/dcv.js", () => ({
	default: {
		LogLevel: { ERROR: 0, WARN: 1, INFO: 2 },
		setLogLevel: () => {},
		authenticate: (
			_url: string,
			cb: { success: (a: unknown, r: object[]) => void },
		) => cb.success(null, [{ sessionId: "s", authToken: "t" }]),
		connect: (o: { callbacks: typeof stream.callbacks }) => {
			stream.callbacks = o.callbacks;
			return Promise.resolve({ disconnect: () => {} });
		},
	},
}));

const { LiveView } = await import("./live-view.tsx");

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(async () => {
	stream.callbacks = {};
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			createElement(LiveView, {
				url: "https://live.example/stream?sig=x",
				onLost: () => {},
			}),
		),
	);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
});

const announcer = () => host.querySelector("[aria-live=polite]");

describe("the live view for screen readers", () => {
	it("names the stream box as a region", () => {
		const box = host.querySelector("section");
		expect(box?.getAttribute("aria-label")).toBe("Live view of the browser");
	});

	it("announces connecting, going live and dropping from one polite region", async () => {
		expect(announcer()?.textContent).toBe("Connecting to the browser…");

		await act(async () => stream.callbacks.firstFrame?.());
		// the region stays in place, empty, so the next change is announced
		expect(announcer()?.textContent).toBe("");

		await act(async () => stream.callbacks.disconnect?.());
		expect(announcer()?.textContent).toBe(
			"The live view dropped. Reconnecting…",
		);
	});
});
