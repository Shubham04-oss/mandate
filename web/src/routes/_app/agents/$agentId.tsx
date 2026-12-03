import { createFileRoute, redirect } from "@tanstack/react-router";

// Agents have no page of their own (ORY-234, chat-first): an old link opens a chat with the agent.
export const Route = createFileRoute("/_app/agents/$agentId")({
	ssr: false,
	beforeLoad: ({ params }) => {
		throw redirect({
			to: "/agent",
			search: { with: params.agentId },
			replace: true,
		});
	},
});
