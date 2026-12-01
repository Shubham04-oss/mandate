import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { appsUsed, Group, stepMark } from "./chat-activity.tsx";

const rows = (n: number) =>
	Array.from({ length: n }, (_, i) =>
		createElement("li", { key: i }, `step ${i}`),
	);

describe("a chat's activity", () => {
	it("names each connected app its calls went to once, and nothing else", () => {
		expect(
			appsUsed([
				"web.read_page",
				"composio.gmail.fetch_emails",
				"composio.github.list_issues",
				"composio.gmail.send_email",
				"memory.save",
			]),
		).toEqual(["gmail", "github"]);
	});

	it("marks a step on the timeline: a quiet dot when done, a spinner under way, a cross if not", () => {
		expect(stepMark("completed")).toBe("dot");
		expect(stepMark("running")).toBe("working");
		expect(stepMark("requested")).toBe("working");
		expect(stepMark("failed")).toBe("failed");
		expect(stepMark("denied")).toBe("failed");
	});

	it("joins each pair of timeline rows with one short connector, and shows at most four", () => {
		const html = renderToStaticMarkup(
			createElement(Group, {
				title: "Steps",
				count: 6,
				timeline: true,
				// biome-ignore lint/correctness/noChildrenProp: tests are .ts (no JSX), and the props type requires children
				children: rows(6),
			}),
		);
		// 4 rows shown, so 3 joins: 1px wide, 8px tall, in the line colour
		expect(html.match(/h-2 w-px bg-\[var\(--border-quiet\)\]/g)).toHaveLength(
			3,
		);
		expect(html.match(/step \d/g)).toHaveLength(4);
		expect(html).toContain("2 more");
	});

	it("leaves a plain list without connectors", () => {
		const html = renderToStaticMarkup(
			createElement(Group, {
				title: "Sources",
				count: 2,
				// biome-ignore lint/correctness/noChildrenProp: tests are .ts (no JSX), and the props type requires children
				children: rows(2),
			}),
		);
		expect(html).not.toContain("w-px");
	});
});
