import { createFileRoute, redirect } from "@tanstack/react-router";
import { readNeedsYouSearch } from "#/lib/needs-you.ts";

// Needs you has no page of its own (ORY-246): it opens in the side panel over Home, at the type and
// item a link names. Emails, cards and old bookmarks still land here.
export const Route = createFileRoute("/_app/needs-you")({
	ssr: false,
	validateSearch: readNeedsYouSearch,
	beforeLoad: ({ search }) => {
		throw redirect({
			to: "/",
			search: { side: "needs", type: search.type, open: search.open },
			replace: true,
		});
	},
});
