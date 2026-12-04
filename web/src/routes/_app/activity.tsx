import { createFileRoute, redirect } from "@tanstack/react-router";

// Activity has no page of its own (ORY-246): it opens in the side panel, over Home.
export const Route = createFileRoute("/_app/activity")({
	ssr: false,
	beforeLoad: () => {
		throw redirect({ to: "/", search: { side: "activity" }, replace: true });
	},
});
