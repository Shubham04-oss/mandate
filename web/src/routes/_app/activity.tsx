import { createFileRoute, redirect } from "@tanstack/react-router";

// Activity has no page of its own (ORY-246): it slides in over Home, as it does over any page.
export const Route = createFileRoute("/_app/activity")({
	ssr: false,
	beforeLoad: () => {
		throw redirect({ to: "/", search: { activity: true }, replace: true });
	},
});
