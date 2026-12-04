import { createFileRoute, getRouteApi, redirect } from "@tanstack/react-router";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { RequestPage } from "#/components/app/request-page.tsx";
import { ApiError, api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

const appRoute = getRouteApi("/_app");

/** `full` asks for the question's own page; without it the link opens it on Needs you. */
export const readRequestSearch = (
	search: Record<string, unknown>,
): { full?: true } =>
	search.full === true || search.full === "true" ? { full: true } : {};

// The core's emails, Slack cards and inbox link a question here (core/src/events/email.rs,
// pending/notify.rs, api/inbox.rs): it opens on Needs you, with the rest. The panel's row links to
// the full request, with the long answer form, as `?full=true` (ORY-279).
export const Route = createFileRoute("/_app/requests/$requestId")({
	head: () => ({ meta: [{ title: `Question · ${brand.name}` }] }),
	ssr: false,
	validateSearch: readRequestSearch,
	beforeLoad: ({
		params,
		search,
	}: {
		params: { requestId: string };
		search?: { full?: true };
	}) => {
		if (search?.full) return;
		throw redirect({
			to: "/",
			search: { side: "needs", type: "questions", open: params.requestId },
			replace: true,
		});
	},
	loader: keepOnFailedRefresh(
		async ({ params }: RefreshCtx<{ requestId: string }>) =>
			api.requests.get(params.requestId).catch((e) => {
				// gone, or not yours: say so rather than open another question
				if (e instanceof ApiError && e.status === 404) return null;
				throw e;
			}),
	),
	component: FullRequest,
});

function FullRequest() {
	const request = Route.useLoaderData();
	const { me } = appRoute.useLoaderData();
	const { requestId } = Route.useParams();
	return <RequestPage key={requestId} request={request} me={me.person.id} />;
}
