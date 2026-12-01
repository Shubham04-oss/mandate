import { createFileRoute } from "@tanstack/react-router";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { PageError, PageLoading } from "#/components/app/page-states.tsx";
import { PendingList } from "#/components/app/pending-list.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

/**
 * The core's pending items, and both request boxes for the questions' words and what waits on
 * you. A box that fails shows as unloaded without hiding the rest; the pending list itself is
 * the page, so its failure is the page's error.
 */
export const loadPending = async () => {
	const [pending, inbox, sent] = await Promise.all([
		api.pending.list().then((r) => r.items),
		...(["inbox", "sent"] as const).map((box) =>
			api.requests.list(box).then(
				(r) => r.requests,
				() => null,
			),
		),
	]);
	return { pending, inbox, sent };
};

export const Route = createFileRoute("/_app/pending")({
	head: () => ({ meta: [{ title: `Pending · ${brand.name}` }] }),
	staticData: { title: "Pending" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(loadPending),
	pendingComponent: PageLoading,
	errorComponent: PageError,
	component: Pending,
});

// ponytail: the core lists at most 100 pending items and 100 per request box, newest first.
function Pending() {
	const { pending, inbox, sent } = Route.useLoaderData();
	return <PendingList pending={pending} inbox={inbox} sent={sent} />;
}
