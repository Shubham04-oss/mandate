import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "#/lib/chat-messages.ts";
import { ChatMessages } from "./conversation-view.tsx";

const render = (messages: ChatMessage[]) =>
	renderToStaticMarkup(
		createElement(ChatMessages, {
			messages,
			failed: false,
			isLive: () => false,
			approvals: new Map(),
		}),
	);

const openStep = (id: string) =>
	({
		type: "dynamic-tool",
		toolName: "browser",
		toolCallId: id,
		input: {},
		state: "input-available",
	}) as const;

const doneStep = (id: string) =>
	({
		type: "dynamic-tool",
		toolName: "browser",
		toolCallId: id,
		input: {},
		state: "output-available",
		output: null,
	}) as const;

describe("the chat, as the artboard draws it", () => {
	it("shows the words, and what the agent did as one folded line between them", () => {
		const html = render([
			{
				id: "1",
				role: "user",
				parts: [{ type: "text", text: "Where does it stand?" }],
			},
			{
				id: "2",
				role: "assistant",
				parts: [doneStep("a"), openStep("b")],
			},
		]);
		expect(html).toContain("Where does it stand?");
		// one line for the run, folded: the step timeline opens only when asked
		expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
		expect(html).not.toContain("<ol");
	});

	it("offers Copy under the agent's words, never under yours or a bare run", () => {
		const html = render([
			{ id: "1", role: "user", parts: [{ type: "text", text: "Hi" }] },
			{ id: "2", role: "assistant", parts: [doneStep("a")] },
			{
				id: "3",
				role: "assistant",
				parts: [{ type: "text", text: "Done.", state: "done" }],
			},
		]);
		expect(html.match(/aria-label="Copy reply"/g)).toHaveLength(1);
	});
});
