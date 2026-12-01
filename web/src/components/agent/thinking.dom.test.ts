// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Line, Step } from "#/lib/conversation.ts";
import { Thinking, useTurnStart } from "./thinking.tsx";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	vi.useFakeTimers({ now: Date.parse("2026-12-01T12:00:00Z") });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.useRealTimers();
});
const words = () => host.querySelector(".shimmer")?.textContent;
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe("the chat's thinking line", () => {
	it("says Thinking, then how long the turn has run after about 10 s, counting each second", () => {
		const show = (steps: Step[]) =>
			act(() =>
				root.render(createElement(Thinking, { steps, since: Date.now() })),
			);
		show([]);
		expect(words()).toBe("Thinking");
		wait(9_000);
		expect(words()).toBe("Thinking");
		wait(3_000);
		expect(words()).toBe("Still working, 12 s");
		wait(1_000);
		expect(words()).toBe("Still working, 13 s");
	});

	it("says what a step under way is doing instead, however long it has run", () => {
		act(() =>
			root.render(
				createElement(Thinking, {
					steps: [{ tool: "web.read_page", status: "running" }],
					since: Date.now() - 30_000,
				}),
			),
		);
		expect(words()).toBe("Reading a web page");
	});
});

describe("when a turn began", () => {
	const chat = {
		created_at: "2026-12-01T11:00:00Z",
		updated_at: "2026-12-01T11:58:00Z",
	};
	const you = (key: string): Line => ({ key, kind: "you", text: "Go on" });
	let start = 0;
	function Probe({ lines, settled }: { lines: Line[]; settled: boolean }) {
		start = useTurnStart(chat, lines, settled);
		return null;
	}
	const show = (lines: Line[], settled: boolean) =>
		act(() => root.render(createElement(Probe, { lines, settled })));

	it("counts a first turn from the chat's start", () => {
		show([you("1")], false);
		expect(start).toBe(Date.parse(chat.created_at));
	});

	it("counts a later turn replayed on opening from the chat's last update, and one seen arriving from then", () => {
		show([you("1"), you("5")], false);
		expect(start).toBe(Date.parse(chat.updated_at));
		wait(60_000);
		// the replay is over; the next message is new
		show([you("1"), you("5")], true);
		expect(start).toBe(Date.parse(chat.updated_at));
		show([you("1"), you("5"), you("9")], true);
		expect(start).toBe(Date.now());
		wait(5_000);
		show([you("1"), you("5"), you("9")], true);
		expect(start).toBe(Date.now() - 5_000);
	});
});
