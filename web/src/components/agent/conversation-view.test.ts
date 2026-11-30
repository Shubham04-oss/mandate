import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "#/lib/chat-messages.ts";
import { turnGoing } from "#/lib/conversation.ts";
import { ChatMessages } from "./conversation-view.tsx";

const openStep = (id: string) =>
	({
		type: "dynamic-tool",
		toolName: "browser",
		toolCallId: id,
		input: {},
		state: "input-available",
	}) as const;

const render = (messages: ChatMessage[], going: boolean) =>
	renderToStaticMarkup(
		createElement(ChatMessages, {
			messages,
			going,
			failed: false,
			isLive: () => false,
			approvals: new Map(),
		}),
	);

describe("steps in the chat", () => {
	it("while an ask waits, says an earlier turn's open step didn't finish, and leaves the current one to the thinking line", () => {
		const html = render(
			[
				{ id: "1", role: "user", parts: [{ type: "text", text: "first" }] },
				{ id: "2", role: "assistant", parts: [openStep("2")] },
				{ id: "3", role: "user", parts: [{ type: "text", text: "second" }] },
				{ id: "4", role: "assistant", parts: [openStep("4")] },
			],
			turnGoing("waiting"),
		);
		expect(html.match(/didn(&#x27;|')t finish/g)?.length).toBe(1);
		expect(html.indexOf("didn")).toBeLessThan(html.indexOf("second"));
	});

	it("once the turn ends, says every open step didn't finish", () => {
		const html = render(
			[
				{ id: "1", role: "user", parts: [{ type: "text", text: "first" }] },
				{ id: "2", role: "assistant", parts: [openStep("2")] },
				{ id: "3", role: "user", parts: [{ type: "text", text: "second" }] },
				{ id: "4", role: "assistant", parts: [openStep("4")] },
			],
			false,
		);
		expect(html.match(/didn(&#x27;|')t finish/g)?.length).toBe(2);
	});
});
