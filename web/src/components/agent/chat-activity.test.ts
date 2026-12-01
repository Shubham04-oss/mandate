import { describe, expect, it } from "vitest";
import { appsUsed } from "./chat-activity.tsx";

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
});
