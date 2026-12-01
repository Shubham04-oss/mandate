import { describe, expect, it } from "vitest";
import { ApiError, readResponse } from "#/lib/api/index.ts";
import { isPhone, normalizePhone, phoneEnding, phoneProblem } from "./phone.ts";

describe("normalizePhone", () => {
	it("drops the spaces, dashes, dots and brackets people type", () => {
		expect(normalizePhone(" +44 (7700) 900-1.23 ")).toBe("+447700900123");
		expect(normalizePhone("+1 555 123 4567")).toBe("+15551234567");
	});

	it("reads a leading 00 as +", () => {
		expect(normalizePhone("0044 7700 900123")).toBe("+447700900123");
	});

	it("adds no country code of its own", () => {
		expect(normalizePhone("07700 900123")).toBe("07700900123");
	});
});

describe("isPhone", () => {
	it("takes what the core takes: +, then 7 to 15 digits, not starting with 0", () => {
		expect(isPhone("+15551234567")).toBe(true);
		expect(isPhone("+1234567")).toBe(true);
		expect(isPhone("+123456789012345")).toBe(true);
		expect(isPhone("+123456")).toBe(false);
		expect(isPhone("+1234567890123456")).toBe(false);
		expect(isPhone("+05551234567")).toBe(false);
		expect(isPhone("15551234567")).toBe(false);
		expect(isPhone("")).toBe(false);
	});
});

describe("phoneEnding", () => {
	it("shows only the last four digits", () => {
		expect(phoneEnding("+15551234567")).toBe("4567");
	});
});

/** An error as the client builds it from the core's answer. */
const answer = (status: number, code: string, message = "core words") =>
	readResponse(
		new Response(JSON.stringify({ error: { code, message } }), { status }),
	).catch((e: unknown) => e);

describe("phoneProblem", () => {
	it("says a wrong or expired code plainly, and keeps the code step", async () => {
		const p = phoneProblem(await answer(400, "wrong_code"), "WhatsApp");
		expect(p.text).toBe(
			"That code is wrong or has expired. Check it, or send a new code.",
		);
		expect(p.restart).toBeUndefined();
	});

	it("goes back to the number when it's someone else's", async () => {
		const p = phoneProblem(await answer(409, "taken"), "WhatsApp");
		expect(p.text).toBe(
			"This number is already linked to someone else. Use another number.",
		);
		expect(p.restart).toBe(true);
		expect(p.field).toBe(true);
	});

	it("tells a minute's limit from a day's", async () => {
		expect(phoneProblem(await answer(429, "rate_limited"), "SMS").text).toBe(
			"Too many tries. Wait a minute and try again.",
		);
		expect(phoneProblem(await answer(429, "daily_limit"), "SMS").text).toBe(
			"Too many codes were sent today. Try again tomorrow.",
		);
		const locked = phoneProblem(await answer(429, "phone_locked"), "SMS");
		expect(locked.text).toBe(
			"Too many wrong codes for this number today. Try again tomorrow.",
		);
		expect(locked.restart).toBe(true);
	});

	it("points at the number field for a number the core refuses", async () => {
		const p = phoneProblem(await answer(422, "invalid_input"), "WhatsApp");
		expect(p.text).toBe(
			"Enter the number with its country code, like +44 7700 900123.",
		);
		expect(p.field).toBe(true);
	});

	it("says the channel was turned off, and that it isn't set up on a 404", async () => {
		expect(
			phoneProblem(await answer(409, "not_installed"), "WhatsApp").text,
		).toBe(
			"Your organization turned WhatsApp off. Ask an admin to turn it on.",
		);
		const off = phoneProblem(await answer(404, "not_found"), "SMS");
		expect(off).toMatchObject({
			text: "SMS isn't set up for Mandate yet.",
			off: true,
		});
	});

	it("keeps the client's words when the core couldn't be reached", () => {
		const e = new ApiError("unreachable", "Can't reach oryxa right now.", 0);
		expect(phoneProblem(e, "SMS").text).toBe("Can't reach oryxa right now.");
		expect(phoneProblem(new Error("x"), "SMS").text).toBe(
			"That didn't go through. Try again.",
		);
	});
});
