import { createFileRoute, redirect } from "@tanstack/react-router";

// Approvals are one type on Needs you now; the core's emails still link here (core/src/events/email.rs).
export const Route = createFileRoute("/_app/approvals")({
	ssr: false,
	beforeLoad: () => {
		throw redirect({
			to: "/",
			search: { side: "needs", type: "approvals" },
			replace: true,
		});
	},
});
