// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScenePicture } from "./auth-layout.tsx";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.restoreAllMocks();
});

const load = async (decode: () => Promise<void>) => {
	vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(decode);
	await act(async () =>
		root.render(createElement(ScenePicture, { src: "/a.webp" })),
	);
	const img = host.querySelector("img") as HTMLImageElement;
	expect(img.hasAttribute("data-loaded")).toBe(false);
	await act(async () => {
		img.dispatchEvent(new Event("load"));
	});
	return img;
};

describe("ScenePicture", () => {
	it("stays hidden until the picture has decoded, then fades in", async () => {
		const img = await load(() => Promise.resolve());
		expect(img.hasAttribute("data-loaded")).toBe(true);
	});

	it("still shows a picture that fails to decode", async () => {
		const img = await load(() => Promise.reject(new Error("bad")));
		expect(img.hasAttribute("data-loaded")).toBe(true);
	});
});
