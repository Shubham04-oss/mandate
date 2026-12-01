import { describe, expect, it } from "vitest";
import { ApiError } from "#/lib/api/index.ts";
import { agentError } from "#/lib/slack.ts";

describe("agentError", () => {
	it("says the chosen agent can't answer, not to check what was entered", () => {
		const e = new ApiError(
			"invalid_input",
			"Choose one of your organization's team agents.",
			422,
		);
		expect(agentError(e)).toBe(
			"That agent can't answer in Slack. Choose one of your organization's team agents.",
		);
	});

	it("leaves the other refusals to the shared words", () => {
		expect(agentError(new ApiError("forbidden", "x", 403))).toBe(
			"You're not allowed to do this. Ask an owner or admin.",
		);
	});
});
