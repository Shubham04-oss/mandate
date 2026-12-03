import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { NeedsYouList } from "#/components/app/needs-you-list.tsx";
import { PageError, PageLoading } from "#/components/app/page-states.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import {
	inboxTab,
	inboxType,
	type NeedsYouSearch,
	readNeedsYouSearch,
} from "#/lib/needs-you.ts";

const appRoute = getRouteApi("/_app");

/** One tab of the core's inbox, narrowed to the chip's type: the first page. */
export const loadNeedsYou = ({
	deps,
}: RefreshCtx<object, Pick<NeedsYouSearch, "view" | "type">>) =>
	api.inbox.list({
		tab: inboxTab[deps?.view ?? "you"],
		...(deps?.type ? { type: inboxType[deps.type] } : {}),
	});

export const Route = createFileRoute("/_app/needs-you")({
	head: () => ({ meta: [{ title: `Needs you · ${brand.name}` }] }),
	staticData: { title: "Needs you", headsItself: true },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	validateSearch: readNeedsYouSearch,
	loaderDeps: ({ search: { view, type } }) => ({ view, type }),
	loader: keepOnFailedRefresh(loadNeedsYou),
	pendingComponent: PageLoading,
	errorComponent: PageError,
	component: NeedsYou,
});

// The badges are the app frame's `/v1/inbox/count`, so the rail, Home and this page agree; an
// approval's detail is read from the app frame's waiting approvals.
function NeedsYou() {
	const { me, pending: approvals, inbox: counts } = appRoute.useLoaderData();
	const { items, next } = Route.useLoaderData();
	const { type, view, open } = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<NeedsYouList
			items={items}
			next={next}
			counts={counts}
			approvals={approvals}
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
