import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "#/lib/chat-messages.ts";
import { type BrowserLink, turnGoing } from "#/lib/conversation.ts";
import { ChatMessages } from "./conversation-view.tsx";

// Link needs a router; a plain anchor is enough to see where it points.
vi.mock("@tanstack/react-router", async (real) => ({
	...(await real<object>()),
	Link: ({
		children,
		params,
	}: {
		children: string;
		params: { sessionId: string };
	}) => createElement("a", { href: `/browser/${params.sessionId}` }, children),
}));

const openStep = (id: string) =>
	({
		type: "dynamic-tool",
		toolName: "browser",
		toolCallId: id,
		input: {},
		state: "input-available",
	}) as const;

const render = (
	messages: ChatMessage[],
	going: boolean,
	browser = new Map<string, BrowserLink>(),
) =>
	renderToStaticMarkup(
		createElement(ChatMessages, {
			messages,
			going,
			failed: false,
			isLive: () => false,
			approvals: new Map(),
			browser,
		}),
	);

const doneStep = (id: string, toolName: string) =>
	({
		type: "dynamic-tool",
		toolName,
		toolCallId: id,
		input: {},
		state: "output-available",
		output: null,
	}) as const;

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

describe("browser steps in the chat", () => {
	it("link a session's steps to its page: watch it, or take over when handed it", () => {
		const html = render(
			[
				{ id: "1", role: "user", parts: [{ type: "text", text: "book it" }] },
				{
					id: "2",
					role: "assistant",
					parts: [
						doneStep("2", "web.session.read"),
						doneStep("3", "web.session.handoff"),
						doneStep("4", "web.search"),
					],
				},
			],
			false,
			new Map([
				["2", { session: "brs_1", label: "Watch live" }],
				["3", { session: "brs_1", label: "Take over" }],
			]),
		);
		expect(html).toContain('<a href="/browser/brs_1">Watch live</a>');
		expect(html).toContain('<a href="/browser/brs_1">Take over</a>');
		expect(html.match(/href="\/browser\//g)).toHaveLength(2);
	});

	it("link nothing for steps the core named no session for", () => {
		const html = render(
			[
				{
					id: "1",
					role: "assistant",
					parts: [doneStep("1", "web.session.read")],
				},
			],
			false,
		);
		expect(html).not.toContain("/browser/");
	});
});
