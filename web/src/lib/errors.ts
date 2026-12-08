import { ApiError, type ErrorCode } from "#/lib/api/index.ts";

/** For anything that isn't the core's answer. */
export const fallback = "Something went wrong. Try again.";

/** "in 1 minute", "in 25 minutes"; rounds up so the wait is never shorter than said. */
export function waitFor(seconds: number | undefined): string {
	if (!seconds) return "in a few minutes";
	const m = Math.max(1, Math.ceil(seconds / 60));
	return m === 1 ? "in 1 minute" : `in ${m} minutes`;
}

/**
 * The core's error codes in plain words (core/src/api/mod.rs). `null` keeps the core's own sentence,
 * which names the case: a conflict says what clashed, a channel what is off.
 */
const plain: Record<ErrorCode, string | ((e: ApiError) => string) | null> = {
	invalid_input: "Check what you entered and try again.",
	rate_limited: (e) => `Too many tries. Try again ${waitFor(e.retryAfter)}.`,
	forbidden: (e) =>
		e.signedOut
			? "Your session ended. Sign in again."
			: "You're not allowed to do this. Ask an owner or admin.",
	not_found: "This isn't here any more. Reload to see the latest.",
	internal: fallback,
	conflict: null,
	unavailable: null,
	// the core says what the guard refused
	screened_out: null,
	// sign-in's own pages word these (lib/sign-in-flow.ts)
	invalid_credentials: null,
	code_invalid: null,
	code_expired: null,
	pending_expired: null,
	mfa_required: null,
	email_unverified: null,
	org_required: null,
	no_access: null,
	method_off: null,
	// phone links word these (lib/phone.ts)
	not_installed: null,
	installed: null,
	wrong_code: null,
	taken: null,
	daily_limit: null,
	phone_locked: null,
	other_channel: null,
	handoff_unavailable: null,
	// the web's own sentence: the request never reached the core
	unreachable: null,
};

/** Why a request failed, in plain words: a form's own words for a code first, then the shared ones. */
export function errorText(
	e: unknown,
	own: Partial<Record<ErrorCode, string>> = {},
): string {
	if (!(e instanceof ApiError)) return fallback;
	const words = own[e.code] ?? plain[e.code];
	if (typeof words === "function") return words(e);
	return words ?? (e.message || fallback);
}
