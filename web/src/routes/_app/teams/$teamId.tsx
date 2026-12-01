import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { PageLoading } from "#/components/app/page-states.tsx";
import { TeamUnavailable, TeamView } from "#/components/app/team-pages.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

const appRoute = getRouteApi("/_app");

// ponytail: Members and Approvals only; the Overview, Chats, Bots, Mandates and Knowledge tabs
// come with team spaces (ORY-181).
export const Route = createFileRoute("/_app/teams/$teamId")({
	head: () => ({ meta: [{ title: `Teams · ${brand.name}` }] }),
	staticData: { title: "Teams" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(
		async ({ params }: RefreshCtx<{ teamId: string }>) => ({
			team: await api.org.team.get(params.teamId),
		}),
	),
	pendingComponent: PageLoading,
	errorComponent: ({ error }) => <TeamUnavailable error={error} what="team" />,
	component: Team,
});

function Team() {
	const { team } = Route.useLoaderData();
	const { me } = appRoute.useLoaderData();
	return <TeamView key={team.id} team={team} me={me} />;
}
