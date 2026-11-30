import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { RequestList } from "#/components/app/request-list.tsx";
import { ApiError, api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { withLinked } from "#/lib/requests.ts";
import { loadRequests } from "./index.tsx";

const appRoute = getRouteApi("/_app");

// Where the core's email sends the asked member (core/src/pending/notify.rs: /requests/{id}).
export const Route = createFileRoute("/_app/requests/$requestId")({
	head: () => ({ meta: [{ title: `Requests · ${brand.name}` }] }),
	staticData: { title: "Requests" },
	ssr: false,
	// The lists hold at most 100 per box, so an older linked request is fetched on its own.
	loader: keepOnFailedRefresh(
		async ({ params }: RefreshCtx<{ requestId: string }>) => {
			const lists = await loadRequests();
			const known = [...(lists.inbox ?? []), ...(lists.sent ?? [])].some(
				(r) => r.id === params.requestId,
			);
			const linked = known
				? null
				: await api.requests.get(params.requestId).catch((e) => {
						// gone, or not yours: say so rather than open another request
						if (e instanceof ApiError && e.status === 404) return null;
						throw e;
					});
			return { ...lists, linked };
		},
	),
	component: Request,
});

function Request() {
	const { inbox: listed, sent: listedSent, linked } = Route.useLoaderData();
	const { me } = appRoute.useLoaderData();
	const { requestId } = Route.useParams();
	const { inbox, sent } = withLinked(listed, listedSent, linked, me.person.id);
	return (
		<RequestList key={requestId} inbox={inbox} sent={sent} chosen={requestId} />
	);
}
