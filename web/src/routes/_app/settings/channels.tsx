import { createFileRoute, redirect } from "@tanstack/react-router";
import { keepSlackOutcome, slackOutcome } from "#/lib/slack.ts";

// Where the core sends the browser back from Slack's install and sign-in pages
// (core/src/channels/identity.rs): Settings opens on Slack and says how it went.
export const Route = createFileRoute("/_app/settings/channels")({
	ssr: false,
	beforeLoad: ({ search }) => {
		keepSlackOutcome(slackOutcome(search as Record<string, unknown>));
		throw redirect({ to: "/", search: { settings: "slack" } });
	},
});
