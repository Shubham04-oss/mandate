import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { PageLoading } from "#/components/app/page-states.tsx";
import { TeamUnavailable, TeamView } from "#/components/app/team-pages.tsx";
import { ApiError, api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { readTeamSearch } from "#/lib/team-space.ts";

const appRoute = getRouteApi("/_app");

// ponytail: Overview, Bots, Mandates and Members; the Chats and Knowledge tabs come later (ORY-181).
export const Route = createFileRoute("/_app/teams/$teamId")({
	head: () => ({ meta: [{ title: `Teams · ${brand.name}` }] }),
	staticData: { title: "Teams" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	// the tab lives in the address, so a link or Back opens the same one
	validateSearch: readTeamSearch,
	loader: keepOnFailedRefresh(
		async ({ params }: RefreshCtx<{ teamId: string }>) => {
			// Only the team is needed to show the page; the rest fails on its own section.
			const [team, bots, activity, grants] = await Promise.all([
				api.org.team.get(params.teamId),
				api.org.team.agents
					.list(params.teamId)
					.then((r) => ({ items: r.items }), failed),
				api.org.team
					.activity(params.teamId)
					.then((r) => r.items, signedOutOr(null)),
				api.grants.list().then((r) => ({ items: r.items }), failed),
			]);
			return { team, space: { bots, activity, grants } };
		},
	),
	pendingComponent: PageLoading,
	errorComponent: ({ error }) => <TeamUnavailable error={error} what="team" />,
	component: Team,
});

function Team() {
	const { team, space } = Route.useLoaderData();
	const { me } = appRoute.useLoaderData();
	const { tab = "overview" } = Route.useSearch();
	return <TeamView key={team.id} team={team} me={me} tab={tab} data={space} />;
}

/** A section's failure shows in that section, except a lost session, which still signs you out. */
const signedOutOr =
	<T,>(value: T) =>
	(e: unknown): T => {
		if (e instanceof ApiError && e.signedOut) throw e;
		return value;
	};

/** Keeps why a section didn't load (a 403 is read-only, not an error) for that section to say. */
const failed = (error: unknown) => signedOutOr({ error })(error);
