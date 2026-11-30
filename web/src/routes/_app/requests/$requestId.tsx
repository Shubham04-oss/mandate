import { createFileRoute } from "@tanstack/react-router";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { RequestList } from "#/components/app/request-list.tsx";
import { brand } from "#/lib/brand.ts";
import { loadRequests } from "./index.tsx";

// Where the core's email sends the asked member (core/src/pending/notify.rs: /requests/{id}).
export const Route = createFileRoute("/_app/requests/$requestId")({
	head: () => ({ meta: [{ title: `Requests · ${brand.name}` }] }),
	staticData: { title: "Requests" },
	ssr: false,
	// typed so the route keeps its param; the lists are the same whichever request is open
	loader: keepOnFailedRefresh((_: RefreshCtx<{ requestId: string }>) =>
		loadRequests(),
	),
	component: Request,
});

function Request() {
	const { inbox, sent } = Route.useLoaderData();
	const { requestId } = Route.useParams();
	return (
		<RequestList key={requestId} inbox={inbox} sent={sent} chosen={requestId} />
	);
}
