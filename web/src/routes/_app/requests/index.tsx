import { createFileRoute } from "@tanstack/react-router";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { RequestList } from "#/components/app/request-list.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

/** Both boxes; one that fails shows as unloaded without hiding the other. */
export const loadRequests = async () => {
	const [inbox, sent] = await Promise.all(
		(["inbox", "sent"] as const).map((box) =>
			api.requests.list(box).then(
				(r) => r.requests,
				() => null,
			),
		),
	);
	return { inbox, sent };
};

export const Route = createFileRoute("/_app/requests/")({
	head: () => ({ meta: [{ title: `Requests · ${brand.name}` }] }),
	staticData: { title: "Requests" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(loadRequests),
	component: Requests,
});

// ponytail: the core lists at most 100 per box, newest first; add paging if inboxes grow.
function Requests() {
	const { inbox, sent } = Route.useLoaderData();
	return <RequestList inbox={inbox} sent={sent} />;
}
