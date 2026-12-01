import { createFileRoute, redirect } from "@tanstack/react-router";
import { api } from "#/lib/api/index.ts";

/** Both boxes; one that fails shows as unloaded without hiding the other. */
export const loadRequests = async () => {
	const [inbox, sent] = await Promise.all(
		(["inbox", "sent"] as const).map((box) =>
			api.requests.list(box).then(
				(r) => r.requests,
				() => null,
			),
		),
	);
	return { inbox, sent };
};

// Questions are one type on Needs you now; a request's own link (/requests/{id}) still opens it.
export const Route = createFileRoute("/_app/requests/")({
	ssr: false,
	beforeLoad: () => {
		throw redirect({
			to: "/needs-you",
			search: { type: "questions" },
			replace: true,
		});
	},
});
