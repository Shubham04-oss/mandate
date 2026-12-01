import { describe, expect, it } from "vitest";
import { ApiError, type ErrorCode } from "#/lib/api/index.ts";
import { errorText, waitFor } from "#/lib/errors.ts";

const err = (
	status: number,
	code: ErrorCode,
	message = "The core's sentence.",
	retryAfter?: number,
) => new ApiError(code, message, status, retryAfter);

describe("errorText", () => {
	it("puts the core's generic codes in plain words", () => {
		expect(
			errorText(err(400, "invalid_input", "Please check what you entered.")),
		).toBe("Check what you entered and try again.");
		expect(
			errorText(err(403, "forbidden", "This request is not allowed.")),
		).toBe("You're not allowed to do this. Ask an owner or admin.");
		expect(errorText(err(404, "not_found", "Not found."))).toBe(
			"This isn't here any more. Reload to see the latest.",
		);
		expect(
			errorText(
				err(500, "internal", "Something went wrong. Please try again."),
			),
		).toBe("Something went wrong. Try again.");
	});

	it("says how long to wait after a rate limit, rounded up to minutes", () => {
		expect(errorText(err(429, "rate_limited", "x", 90))).toBe(
			"Too many tries. Try again in 2 minutes.",
		);
		expect(errorText(err(429, "rate_limited"))).toBe(
			"Too many tries. Try again in a few minutes.",
		);
	});

	it("keeps the core's sentence where it names the case", () => {
		expect(
			errorText(
				err(409, "conflict", "This team is managed by your directory."),
			),
		).toBe("This team is managed by your directory.");
		expect(
			errorText(
				err(503, "unavailable", "The app catalogue could not be reached."),
			),
		).toBe("The app catalogue could not be reached.");
		expect(
			errorText(err(0, "unreachable", "Can't reach oryxa right now.")),
		).toBe("Can't reach oryxa right now.");
	});

	it("says to sign in again when the session is gone, not that it's forbidden", () => {
		expect(errorText(err(401, "forbidden", "Please sign in."))).toBe(
			"Your session ended. Sign in again.",
		);
	});

	it("takes a form's own words for a code over the shared ones", () => {
		const own = { conflict: "Bob can already use it." };
		expect(errorText(err(409, "conflict"), own)).toBe(
			"Bob can already use it.",
		);
		expect(errorText(err(404, "not_found"), own)).toBe(
			"This isn't here any more. Reload to see the latest.",
		);
	});

	it("falls back for anything that isn't the core's answer, or an empty sentence", () => {
		expect(errorText(new Error("boom"))).toBe(
			"Something went wrong. Try again.",
		);
		expect(errorText("nope")).toBe("Something went wrong. Try again.");
		expect(errorText(err(409, "conflict", ""))).toBe(
			"Something went wrong. Try again.",
		);
	});
});

describe("waitFor", () => {
	it("rounds up to whole minutes, and says a few without a wait", () => {
		expect(waitFor(1)).toBe("in 1 minute");
		expect(waitFor(61)).toBe("in 2 minutes");
		expect(waitFor(undefined)).toBe("in a few minutes");
	});
});
