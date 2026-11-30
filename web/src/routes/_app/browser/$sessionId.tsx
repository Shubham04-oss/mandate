import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { BrowserPage } from "#/components/browser/browser-page.tsx";
import { ApiError, api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

// Where the core sends people to watch or take over the agent's browser
// (docs/tools.md 3.2: takeover_url = {web}/browser/<session>). The page itself is no credential:
// it asks the core for a live view only after sign-in, and only its opener or a decider gets one.
export const Route = createFileRoute("/_app/browser/$sessionId")({
	head: () => ({ meta: [{ title: `Browser · ${brand.name}` }] }),
	staticData: { title: "Browser" },
	ssr: false,
	loader: keepOnFailedRefresh(
		async ({ params }: RefreshCtx<{ sessionId: string }>) => {
			try {
				return { session: await api.browser.get(params.sessionId) };
			} catch (e) {
				if (e instanceof ApiError && e.code === "not_found") throw notFound();
				throw e;
			}
		},
	),
	notFoundComponent: NoSuchBrowser,
	component: Browser,
});

function Browser() {
	const { session } = Route.useLoaderData();
	const { sessionId } = Route.useParams();
	return <BrowserPage key={sessionId} id={sessionId} session={session} />;
}

function NoSuchBrowser() {
	return (
		<div className="grid flex-1 place-items-center p-6 text-center">
			<div className="flex max-w-sm flex-col items-center gap-3">
				<h2 className="m-0 font-semibold text-[17px]">
					There's no browser to show here
				</h2>
				<p className="m-0 text-[13px] text-muted-foreground leading-normal">
					It was opened for someone else, or the link is wrong.
				</p>
				<Link to="/agent" className="text-[13px] text-foreground underline">
					Your conversations
				</Link>
			</div>
		</div>
	);
}
