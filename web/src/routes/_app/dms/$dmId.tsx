import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { PageError, PageLoading } from "#/components/app/page-states.tsx";
import {
	type ThreadData,
	ThreadEmpty,
	ThreadPage,
} from "#/components/rooms/thread-page.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { notServed } from "#/lib/rooms.ts";

const appRoute = getRouteApi("/_app");

/** The DM from the viewer's DMs, and its newest messages. */
export async function loadDm({
	params,
}: RefreshCtx<{ dmId: string }>): Promise<ThreadData> {
	try {
		const dms = await api.dms.list();
		const dm = dms.items.find((d) => d.id === params.dmId);
		if (!dm) return { state: "missing" };
		const page = await api.dms.messages(dm.id);
		return { state: "ready", target: { kind: "dm", dm }, page };
	} catch (e) {
		if (notServed(e)) return { state: "unavailable" };
		throw e;
	}
}

// ponytail: the newest page of messages only; older ones (next_cursor) load in a later pass.
export const Route = createFileRoute("/_app/dms/$dmId")({
	head: () => ({ meta: [{ title: `Direct message · ${brand.name}` }] }),
	staticData: { title: "Direct message" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(loadDm),
	pendingComponent: PageLoading,
	errorComponent: PageError,
	component: DmRoute,
});

function DmRoute() {
	const data = Route.useLoaderData();
	const { me, agents } = appRoute.useLoaderData();
	if (data.state !== "ready") return <ThreadEmpty state={data.state} />;
	return (
		<ThreadPage target={data.target} page={data.page} me={me} agents={agents} />
	);
}
