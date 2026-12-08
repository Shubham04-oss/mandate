// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { StarterPrompts } from "./starter-prompts.tsx";
import { starters } from "./starters.ts";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("the new chat's starters", () => {
	it("hands a starter's words to the box, without sending", async () => {
		const host = document.createElement("div");
		const root = createRoot(host);
		const onPick = vi.fn();
		await act(async () =>
			root.render(createElement(StarterPrompts, { onPick })),
		);
		const buttons = [...host.querySelectorAll("button")];
		expect(buttons.map((b) => b.textContent)).toEqual(
			starters.map((s) => s.title),
		);
		await act(async () => buttons[1].click());
		expect(onPick).toHaveBeenCalledWith(starters[1].prompt);
		await act(async () => root.unmount());
	});
});
