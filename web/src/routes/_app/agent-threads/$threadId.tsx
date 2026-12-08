import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import {
	AgentThreadPage,
	threadNames,
} from "#/components/app/agent-thread-page.tsx";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { PageError, PageLoading } from "#/components/app/page-states.tsx";
import { ApiError, api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

const appRoute = getRouteApi("/_app");

/** The thread, or null when it's gone or not the viewer's, with the names it shows. */
export async function loadThread({ params }: RefreshCtx<{ threadId: string }>) {
	const thread = await api.agentThreads.get(params.threadId).catch((e) => {
		if (e instanceof ApiError && e.status === 404) return null;
		throw e;
	});
	return { thread, names: thread ? await threadNames([thread]) : {} };
}

// Activity links a thread here (ORY-270); a review reloads it through the router.
export const Route = createFileRoute("/_app/agent-threads/$threadId")({
	head: () => ({ meta: [{ title: `Agent conversation · ${brand.name}` }] }),
	staticData: { title: "Agent conversation" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(loadThread),
	pendingComponent: PageLoading,
	errorComponent: PageError,
	component: ThreadRoute,
});

function ThreadRoute() {
	const { thread, names } = Route.useLoaderData();
	const { me } = appRoute.useLoaderData();
	return <AgentThreadPage thread={thread} names={names} me={me.person.id} />;
}
