import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { NeedsYouList } from "#/components/app/needs-you-list.tsx";
import { PageError, PageLoading } from "#/components/app/page-states.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { readNeedsYouSearch } from "#/lib/needs-you.ts";

const appRoute = getRouteApi("/_app");

/**
 * The core's pending items, and both request boxes for the questions' words and what waits on
 * you. A box that fails shows as unloaded without hiding the rest; the pending list holds your
 * handoffs and asks, so its failure is the page's error (kept over on a failed refresh).
 */
export const loadNeedsYou = async () => {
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

export const Route = createFileRoute("/_app/needs-you")({
	head: () => ({ meta: [{ title: `Needs you · ${brand.name}` }] }),
	staticData: { title: "Needs you" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	validateSearch: readNeedsYouSearch,
	loader: keepOnFailedRefresh(loadNeedsYou),
	pendingComponent: PageLoading,
	errorComponent: PageError,
	component: NeedsYou,
});

// The app frame already loads the waiting approvals (and refreshes them), so this page, the rail
// and Home's "needs your OK" count the same ones.
// ponytail: the first page of approvals (50) and at most 100 pending items and 100 per request box,
// newest first; the core's /v1/inbox (Step C) replaces this merge.
function NeedsYou() {
	const { me, pending: approvals } = appRoute.useLoaderData();
	const { pending, inbox, sent } = Route.useLoaderData();
	const { type, view, open } = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<NeedsYouList
			approvals={approvals}
			pending={pending}
			inbox={inbox}
			sent={sent}
			me={me.person.id}
			tab={view ?? "you"}
			type={type}
			open={open}
			onView={(search) =>
				navigate({
					// the app frame's own search (an open Settings or panel) stays as it is; a card's
					// link is done with once the person moves on
					search: ({ type: _t, view: _v, open: _o, ...rest }) => ({
						...rest,
						...search,
					}),
					replace: true,
				})
			}
		/>
	);
}
