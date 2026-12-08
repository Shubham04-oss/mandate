// @vitest-environment happy-dom
import type { DynamicToolUIPart } from "ai";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolRunLine } from "./tool-run.tsx";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const call = (id: string, tool: string, done: boolean) =>
	({
		type: "dynamic-tool",
		toolCallId: id,
		toolName: tool,
		input: {},
		...(done
			? { state: "output-available", output: null }
			: { state: "input-available" }),
	}) as DynamicToolUIPart;

let host: HTMLElement;
let root: Root;

beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

const line = () => host.querySelector("button") as HTMLButtonElement;

describe("what the agent did, in the chat", () => {
	it("folds a finished run to what it did, and opens the steps in place", () => {
		act(() =>
			root.render(
				createElement(ToolRunLine, {
					run: {
						parts: [
							call("a", "web.search", true),
							call("b", "web.read_page", true),
						],
					},
				}),
			),
		);
		expect(line().textContent).toBe("Searched the web · Read a web page");
		expect(line().getAttribute("aria-expanded")).toBe("false");
		expect(host.querySelector("ol")).toBeNull();
		act(() => line().click());
		expect(line().getAttribute("aria-expanded")).toBe("true");
		expect(
			[...host.querySelectorAll("ol li")].map((li) => li.textContent),
		).toEqual(["Searched the web", "Read a web page"]);
	});

	it("says the step it's on while it works", () => {
		act(() =>
			root.render(
				createElement(ToolRunLine, {
					run: {
						parts: [
							call("a", "web.search", true),
							call("b", "web.read_page", false),
						],
					},
				}),
			),
		);
		expect(line().textContent).toBe("Reading a web page");
	});

	it("doesn't open a lone step that has nothing more to say", () => {
		const failed = {
			type: "dynamic-tool",
			toolCallId: "a",
			toolName: "web.read_page",
			input: {},
			state: "output-error",
			errorText: "failed",
		} as DynamicToolUIPart;
		act(() =>
			root.render(createElement(ToolRunLine, { run: { parts: [failed] } })),
		);
		// one line, no button and no list repeating it
		expect(host.querySelector("button")).toBeNull();
		expect(host.textContent).toBe("Couldn't read a web page");
		expect(host.querySelector("[data-steps]")?.getAttribute("data-steps")).toBe(
			"a",
		);
	});

	it("opens a lone step to what it was given", () => {
		const asked = {
			type: "dynamic-tool",
			toolCallId: "a",
			toolName: "web.read_page",
			input: { url: "https://acme.example/pricing" },
			state: "output-error",
			errorText: "failed",
		} as DynamicToolUIPart;
		act(() =>
			root.render(createElement(ToolRunLine, { run: { parts: [asked] } })),
		);
		act(() => line().click());
		expect(host.querySelector("ol")).toBeNull();
		expect(host.querySelector("dd")?.textContent).toBe("acme.example/pricing");
	});
});
