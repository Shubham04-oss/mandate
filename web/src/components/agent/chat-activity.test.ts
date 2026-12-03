import { describe, expect, it } from "vitest";
import {
	appActions,
	appsUsed,
	browsersUsed,
	codeOf,
	stepMark,
} from "./chat-activity.tsx";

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

	it("says what the agent last did in each app, and how many calls it made there", () => {
		expect(
			appActions([
				{ tool: "composio.gmail.fetch_emails", status: "completed" },
				{ tool: "web.read_page", status: "completed" },
				{ tool: "composio.slack.list_messages", status: "completed" },
				{ tool: "composio.gmail.send_email", status: "running" },
			]),
		).toEqual([
			{ slug: "gmail", did: "Send email", calls: 2 },
			{ slug: "slack", did: "List messages", calls: 1 },
		]);
	});

	it("lists the browsers its steps drove once each, the latest last", () => {
		expect(
			browsersUsed([
				{
					key: "1",
					tool: "web.session.open",
					status: "completed",
					session: "a",
				},
				{
					key: "2",
					tool: "web.session.open",
					status: "completed",
					session: "b",
				},
				{
					key: "3",
					tool: "web.session.act",
					status: "completed",
					session: "a",
				},
				{ key: "4", tool: "memory.save", status: "completed" },
			]),
		).toEqual(["b", "a"]);
	});

	it("finds a reply's code blocks, named by the file the fence names, else by language", () => {
		const text = [
			"Here it is:",
			"```ts schedule.ts",
			"await mail.schedule({});",
			"```",
			"and a query:",
			"```sql",
			"select 1;",
			"```",
			"```sql",
			"select 2;",
			"```",
			'```js title="run.js"',
			"run();",
			"```",
			"```",
			"plain",
			"```",
			"```",
			"   ",
			"```",
		].join("\n");
		expect(codeOf(text)).toEqual([
			{ lang: "ts", name: "schedule.ts", text: "await mail.schedule({});" },
			{ lang: "sql", name: "sql snippet", text: "select 1;" },
			{ lang: "sql", name: "sql snippet 2", text: "select 2;" },
			{ lang: "js", name: "run.js", text: "run();" },
			{ lang: null, name: "Code", text: "plain" },
		]);
		expect(codeOf("no code here")).toEqual([]);
	});

	it("marks a step on the timeline: a quiet dot when done, a spinner under way, a cross if not", () => {
		expect(stepMark("completed")).toBe("dot");
		expect(stepMark("running")).toBe("working");
		expect(stepMark("requested")).toBe("working");
		expect(stepMark("failed")).toBe("failed");
		expect(stepMark("denied")).toBe("failed");
	});
});
