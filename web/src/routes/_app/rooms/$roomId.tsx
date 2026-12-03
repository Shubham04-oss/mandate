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

/** The room from the viewer's rooms, its newest messages, and its team's people for the header. */
export async function loadRoom({
	params,
}: RefreshCtx<{ roomId: string }>): Promise<ThreadData> {
	try {
		const rooms = await api.rooms.list();
		const room = rooms.items.find((r) => r.id === params.roomId);
		if (!room) return { state: "missing" };
		const [page, members] = await Promise.all([
			api.rooms.messages(room.id),
			room.team
				? api.org.team.get(room.team.id).then(
						(t) => t.members,
						() => null,
					)
				: Promise.resolve(null),
		]);
		return { state: "ready", target: { kind: "room", room, members }, page };
	} catch (e) {
		if (notServed(e)) return { state: "unavailable" };
		throw e;
	}
}

// ponytail: the newest page of messages only; older ones (next_cursor) load in a later pass.
export const Route = createFileRoute("/_app/rooms/$roomId")({
	head: () => ({ meta: [{ title: `Room · ${brand.name}` }] }),
	staticData: { title: "Room" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(loadRoom),
	pendingComponent: PageLoading,
	errorComponent: PageError,
	component: RoomRoute,
});

function RoomRoute() {
	const data = Route.useLoaderData();
	const { me, agents } = appRoute.useLoaderData();
	if (data.state !== "ready") return <ThreadEmpty state={data.state} />;
	return (
		<ThreadPage target={data.target} page={data.page} me={me} agents={agents} />
	);
}
