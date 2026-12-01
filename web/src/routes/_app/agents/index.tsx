import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { AgentsList, AgentUnavailable } from "#/components/app/agent-pages.tsx";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { PageLoading } from "#/components/app/page-states.tsx";
import { loadWeek } from "#/lib/agent-profile.ts";
import { api, type Conversation } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/agents/")({
	head: () => ({ meta: [{ title: `Agents · ${brand.name}` }] }),
	staticData: { title: "Agents" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(async () => {
		const [agents, week, chats] = await Promise.all([
			api.agents().then((r) => r.items),
			// last runs; the list still shows without them
			loadWeek((cursor) => api.activity(cursor)).catch(() => null),
			// whether your own agent is running; a failure leaves it idle
			api.conversations.list().then(
				(r) => r.items,
				(): Conversation[] => [],
			),
		]);
		return { agents, week, chats };
	}),
	pendingComponent: PageLoading,
	errorComponent: ({ error }) => <AgentUnavailable error={error} what="list" />,
	component: Agents,
});

function Agents() {
	const { agents, week, chats } = Route.useLoaderData();
	const { me, pending } = appRoute.useLoaderData();
	return (
		<AgentsList
			agents={agents}
			week={week}
			pending={pending}
			chats={chats}
			me={me}
		/>
	);
}
