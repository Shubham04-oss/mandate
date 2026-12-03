import {
	createFileRoute,
	getRouteApi,
	Link,
	notFound,
} from "@tanstack/react-router";
import { ConversationView } from "#/components/agent/conversation-view.tsx";
import { asksInChat } from "#/components/agent/teammate-ask.tsx";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { isOwn } from "#/lib/agent-profile.ts";
import { ApiError, api } from "#/lib/api/index.ts";
import { botName, chatHead } from "#/lib/conversation.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/agent/$conversationId")({
	head: chatHead,
	staticData: { title: "Your agent" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(
		async ({ params }: RefreshCtx<{ conversationId: string }>) => {
			try {
				return {
					conversation: await api.conversations.get(params.conversationId),
				};
			} catch (e) {
				if (e instanceof ApiError && e.code === "not_found") throw notFound();
				throw e;
			}
		},
	),
	notFoundComponent: NoSuchConversation,
	component: Agent,
});

function Agent() {
	const { conversation } = Route.useLoaderData();
	const { agents, asking, me } = appRoute.useLoaderData();
	const bot = botName(conversation, agents);
	// the agent it speaks to; a chat that names none is with your own
	const agent =
		agents.find((a) => a.id === conversation.agent?.id) ??
		(bot ? null : agents.find((a) => isOwn(a, me.person.id)));
	// A new view per conversation, so one's events never mix into another's.
	return (
		<ConversationView
			key={conversation.id}
			conversation={conversation}
			bot={bot}
			agent={agent}
			asks={asksInChat(asking, conversation.id)}
			agents={agents}
		/>
	);
}

function NoSuchConversation() {
	return (
		<div className="grid flex-1 place-items-center p-6 text-center">
			<div className="flex max-w-sm flex-col items-center gap-3">
				<h2 className="m-0 text-title">There's no conversation here</h2>
				<p className="m-0 text-muted-foreground text-ui">
					It may have been someone else's, or the link is wrong.
				</p>
				<Link to="/agent" className="text-foreground text-ui underline">
					Your conversations
				</Link>
			</div>
		</div>
	);
}
