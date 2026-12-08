import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { useEffect } from "react";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { PageLoading } from "#/components/app/page-states.tsx";
import { teammateAgent } from "#/components/app/sidebar/model.ts";
import { TeamUnavailable, TeamView } from "#/components/app/team-pages.tsx";
import { ApiError, api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { sidebarTeam, sidebarView, writePref } from "#/lib/preferences.ts";
import { type FoundAgents, readTeamSearch } from "#/lib/team-space.ts";

const appRoute = getRouteApi("/_app");

// ponytail: Overview, Teammates, Their agents, Team bots, Conversations, Memory, Connected and Activity (Mandates opens from Team bots); Team chat and Knowledge come later (ORY-181).
export const Route = createFileRoute("/_app/teams/$teamId")({
	staticData: { title: "Teams" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	// the tab lives in the address, so a link or Back opens the same one
	validateSearch: readTeamSearch,
	loader: keepOnFailedRefresh(
		async ({ params }: RefreshCtx<{ teamId: string }>) => {
			// Only the team is needed to show the page; the rest fails on its own section.
			const [team, bots, activity, grants, teams, apps] = await Promise.all([
				api.org.team.get(params.teamId),
				api.org.team.agents
					.list(params.teamId)
					.then((r) => ({ items: r.items }), failed),
				api.org.team
					.activity(params.teamId)
					.then((r) => r.items, signedOutOr(null)),
				api.grants.list().then((r) => ({ items: r.items }), failed),
				// the tiles' sizes; without them the tiles show names only
				api.org.teams().then((r) => r.items, signedOutOr(null)),
				// apps are the org's, not a team's: the ones that are on
				api.tools.apps().then((r) => ({ items: r.enabled }), failed),
			]);
			// each teammate's own agent, found as the sidebar finds it; a miss leaves "<Name>'s agent"
			const found: FoundAgents = Object.fromEntries(
				(
					await Promise.all(
						team.members.map(async (m) => {
							const nodes = await api.directory
								.search(m.name, "agent")
								.then((r) => r.items)
								.catch(() => []);
							const node = teammateAgent(nodes, m.id);
							return node ? [[m.id, { id: node.id, name: node.name }]] : [];
						}),
					)
				).flat(),
			);
			return { team, space: { bots, activity, grants, teams, apps, found } };
		},
	),
	// typed by hand, as chatHead is: inferring it from the loader is circular
	head: ({ loaderData }: { loaderData?: { team: { name: string } } }) => ({
		meta: [{ title: `${loaderData?.team.name ?? "Teams"} · ${brand.name}` }],
	}),
	pendingComponent: PageLoading,
	errorComponent: ({ error }) => <TeamUnavailable error={error} what="team" />,
	component: Team,
});

function Team() {
	const { team, space } = Route.useLoaderData();
	const { me, agents, needs } = appRoute.useLoaderData();
	const { tab = "overview" } = Route.useSearch();
	// the sidebar follows the team page: its Team view, on this team
	useEffect(() => {
		if (!me.teams.some((t) => t.id === team.id)) return;
		writePref(sidebarTeam(me.person.id), team.id);
		writePref(sidebarView(me.person.id), "team");
	}, [team.id, me]);
	return (
		<TeamView
			key={team.id}
			team={team}
			me={me}
			tab={tab}
			data={{ ...space, usable: agents, needs }}
		/>
	);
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
