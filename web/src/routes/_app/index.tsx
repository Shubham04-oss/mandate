import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { PageLoading } from "#/components/app/page-states.tsx";
import { Dashboard } from "#/components/home/dashboard.tsx";
import { type Activity, api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import {
	lastVisit,
	readPref,
	sidebarMainAgent,
	sidebarView,
	usePref,
	writePref,
} from "#/lib/preferences.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/")({
	head: () => ({ meta: [{ title: `Home · ${brand.name}` }] }),
	staticData: { title: "Home", headsItself: true },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	// ponytail: the newest page of activity (50 rows); today's count and the away feed reach no further.
	loader: async () => {
		// a failure leaves its part out (or offers a retry) rather than the page
		const [activity, today, homeInbox] = await Promise.all([
			api.activity().then(
				(r) => r.items,
				(): Activity[] | null => null,
			),
			api
				.today(Intl.DateTimeFormat().resolvedOptions().timeZone)
				.catch(() => null),
			api.homeInbox.list().catch(() => null),
		]);
		return { activity, today, homeInbox };
	},
	pendingComponent: PageLoading,
	component: Home,
});

/** Home is the personal dashboard; everything but the activity comes from the app frame. */
function Home() {
	const { activity, today, homeInbox } = Route.useLoaderData();
	const { me, agents, pending, chats, needs, inbox, asking } =
		appRoute.useLoaderData();
	const picked = usePref(sidebarMainAgent(me.person.id));
	// the visit before this one, kept for as long as Home stays open
	const [since] = useState(() => readPref(lastVisit));
	useEffect(() => writePref(lastVisit, new Date().toISOString()), []);
	// Home is personal, as a team's page is its team: the sidebar follows the page
	useEffect(
		() => writePref(sidebarView(me.person.id), "personal"),
		[me.person.id],
	);
	return (
		<Dashboard
			me={me}
			agents={agents}
			pending={pending}
			chats={chats}
			needs={needs}
			needsCount={inbox?.needs_you ?? null}
			asking={asking}
			activity={activity}
			today={today}
			homeInbox={homeInbox}
			since={since}
			picked={picked}
			now={new Date()}
		/>
	);
}
