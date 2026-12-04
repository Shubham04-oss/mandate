import { createFileRoute, redirect } from "@tanstack/react-router";

// A Slack or Twilio card's Open link (core/src/channels/notify.rs) shows that approval on Needs you.
export const Route = createFileRoute("/_app/approvals_/$approvalId")({
	ssr: false,
	beforeLoad: ({ params }) => {
		throw redirect({
			to: "/",
			search: { side: "needs", type: "approvals", open: params.approvalId },
			replace: true,
		});
	},
});
