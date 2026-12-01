import { createFileRoute, redirect } from "@tanstack/react-router";

// What was Pending is split between Needs you's two tabs now.
export const Route = createFileRoute("/_app/pending")({
	ssr: false,
	beforeLoad: () => {
		throw redirect({ to: "/needs-you", replace: true });
	},
});
