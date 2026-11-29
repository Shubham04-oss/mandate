import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { ApprovalList } from "#/components/app/approval-list.tsx";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/approvals")({
	head: () => ({ meta: [{ title: `Approvals · ${brand.name}` }] }),
	staticData: { title: "Approvals" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	// What was decided is only for its tab; if it fails, the waiting asks still show.
	loader: keepOnFailedRefresh(async () => ({
		decided: await api.approvals.list("decided").then(
			(p) => p.items,
			() => null,
		),
	})),
	component: Approvals,
});

// The app frame already loads what's waiting (and refreshes it), so the page and the count agree.
// ponytail: the first page only (50, newest first); add "Show more" with `next` if inboxes grow.
function Approvals() {
	const { me, pending } = appRoute.useLoaderData();
	const { decided } = Route.useLoaderData();
	return (
		<ApprovalList approvals={pending} decided={decided} me={me.person.id} />
	);
}
