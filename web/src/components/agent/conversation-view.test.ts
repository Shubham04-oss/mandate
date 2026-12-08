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
});

describe("replies from the person's own AI apps", () => {
	it("label a local reply with its app, and leave Mandate's own replies as they were", () => {
		const html = render([
			{
				id: "1",
				role: "assistant",
				parts: [
					{
						type: "text",
						text: "From your Mac",
						state: "done",
						providerMetadata: { mandate: { source: "local_claude" } },
					},
				],
			},
			{
				id: "2",
				role: "assistant",
				parts: [{ type: "text", text: "From Mandate", state: "done" }],
			},
		]);
		expect(html).toContain("Claude Code");
		expect(html).toContain("From your Mac");
		expect(html.match(/Claude Code|Codex|Antigravity/g)).toHaveLength(1);
	});

	it("show the core's notice as one quiet line", () => {
		const html = render([
			{
				id: "1",
				role: "assistant",
				parts: [
					{
						type: "data-notice",
						data: {
							text: "You're signed out of Claude Code, so Mandate's model answered.",
						},
					},
				],
			},
		]);
		expect(html).toContain(
			"You&#x27;re signed out of Claude Code, so Mandate&#x27;s model answered.",
		);
	});
});
