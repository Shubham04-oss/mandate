import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { PageLoading } from "#/components/app/page-states.tsx";
import { TeamsList, TeamUnavailable } from "#/components/app/team-pages.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/teams/")({
	head: () => ({ meta: [{ title: `Teams · ${brand.name}` }] }),
	staticData: { title: "Teams", headsItself: true },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(async () => ({
		teams: (await api.org.teams()).items,
	})),
	pendingComponent: PageLoading,
	errorComponent: ({ error }) => <TeamUnavailable error={error} what="list" />,
	component: Teams,
});

function Teams() {
	const { teams } = Route.useLoaderData();
	const { me } = appRoute.useLoaderData();
	const navigate = Route.useNavigate();
	return (
		<TeamsList
			teams={teams}
			me={me}
			onCreated={(t) =>
				void navigate({ to: "/teams/$teamId", params: { teamId: t.id } })
			}
		/>
	);
}
