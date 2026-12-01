import { errorText } from "#/lib/errors.ts";

/** Where Slack's install and sign-in left the person, as the core reports it on /settings/channels. */
const OUTCOME_KEY = "oryxa:slack-outcome";

/** The core's redirect outcome in words, or null for an address that carries none. */
export function slackOutcome(search: Record<string, unknown>): {
	ok: boolean;
	text: string;
} | null {
	if (search.installed === "slack")
		return { ok: true, text: "oryxa is in your Slack workspace." };
	if (search.linked === "slack")
		return { ok: true, text: "Your Slack account is linked." };
	switch (search.error) {
		case "state":
			return {
				ok: false,
				text: "That Slack sign-in expired or was already used. Try again.",
			};
		case "slack":
			return { ok: false, text: "Slack didn't finish. Try again." };
		case "team":
			return {
				ok: false,
				text: "That Slack account belongs to a different workspace.",
			};
		case "taken":
			return {
				ok: false,
				text: "That Slack account or workspace is already linked to someone else here.",
			};
		default:
			return null;
	}
}

/** Kept for the Slack section to show once, across the redirect into Settings. */
export function keepSlackOutcome(o: { ok: boolean; text: string } | null) {
	try {
		if (o) sessionStorage.setItem(OUTCOME_KEY, JSON.stringify(o));
	} catch {
		// private mode: the section just shows its current state
	}
}

export function takeSlackOutcome(): { ok: boolean; text: string } | null {
	try {
		const raw = sessionStorage.getItem(OUTCOME_KEY);
		sessionStorage.removeItem(OUTCOME_KEY);
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
}

/**
 * Why the Slack agent wasn't changed. The core's only 422 here is a choice that isn't one of the
 * org's enabled team agents (core/src/channels/identity.rs `set_agent`), e.g. one turned off since.
 */
export const agentError = (e: unknown) =>
	errorText(e, {
		invalid_input:
			"That agent can't answer in Slack. Choose one of your organization's team agents.",
	});
