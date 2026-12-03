import { createFileRoute, redirect } from "@tanstack/react-router";

// The agents list is gone (ORY-234, chat-first): an old link opens a chat with your agent.
export const Route = createFileRoute("/_app/agents/")({
	ssr: false,
	beforeLoad: () => {
		throw redirect({ to: "/agent", replace: true });
	},
});
