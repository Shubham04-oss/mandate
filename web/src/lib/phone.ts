import { ApiError } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

/** The number as the core takes it, from what people type: spaces, dashes and brackets dropped. */
export function normalizePhone(input: string): string {
	const typed = input.trim();
	const digits = typed.replace(/\D/g, "");
	if (typed.startsWith("+")) return `+${digits}`;
	// 00 is how much of the world dials out, as + is
	if (digits.startsWith("00")) return `+${digits.slice(2)}`;
	return digits;
}

/** International format, as the core's `phone` parser takes it (core/src/channels/twilio.rs). */
export const isPhone = (s: string) => /^\+[1-9]\d{6,14}$/.test(s);

/** The last four digits: all the page shows of a number once it's typed. */
export const phoneEnding = (phone: string) =>
	phone.replace(/\D/g, "").slice(-4);

export type PhoneProblem = {
	text: string;
	/** The number is what's wrong. */
	field?: true;
	/** The code can't be used any more: back to the number. */
	restart?: true;
	/** The core serves no such channel here. */
	off?: true;
};

/** The core's refusals of a phone link in plain words (core/src/channels/twilio.rs). */
export function phoneProblem(e: unknown, channel: string): PhoneProblem {
	if (!(e instanceof ApiError))
		return { text: "That didn't go through. Try again." };
	if (e.status === 404)
		return {
			text: `${channel} isn't set up for ${brand.name} yet.`,
			off: true,
		};
	switch (e.code) {
		case "invalid_input":
			return {
				text: "Enter the number with its country code, like +44 7700 900123.",
				field: true,
			};
		// the core says the same for both, so a guesser learns nothing from it
		case "wrong_code":
			return {
				text: "That code is wrong or has expired. Check it, or send a new code.",
			};
		case "taken":
			return {
				text: "This number is already linked to someone else. Use another number.",
				field: true,
				restart: true,
			};
		case "rate_limited":
			return { text: "Too many tries. Wait a minute and try again." };
		case "daily_limit":
			return { text: "Too many codes were sent today. Try again tomorrow." };
		case "phone_locked":
			return {
				text: "Too many wrong codes for this number today. Try again tomorrow.",
				restart: true,
			};
		case "not_installed":
			return {
				text: `Your organization turned ${channel} off. Ask an admin to turn it on.`,
				restart: true,
			};
		case "installed":
			return { text: `${channel} is already on.` };
		case "unavailable":
			return { text: "The code couldn't be sent. Try again in a moment." };
		case "forbidden":
			return { text: "Only your organization's admins can do this." };
		case "unreachable":
			return { text: e.message };
		default:
			return { text: "That didn't go through. Try again." };
	}
}
