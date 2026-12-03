import { createFileRoute, redirect } from "@tanstack/react-router";

// The core's email and inbox link a question here (core/src/events/email.rs, pending/notify.rs):
// it opens on Needs you, with the rest.
export const Route = createFileRoute("/_app/requests/$requestId")({
	ssr: false,
	beforeLoad: ({ params }) => {
		throw redirect({
			to: "/",
			search: { side: "needs", type: "questions", open: params.requestId },
			replace: true,
		});
	},
});
