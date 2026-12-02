import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import {
	AgentProfile,
	AgentUnavailable,
} from "#/components/app/agent-pages.tsx";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { PageLoading } from "#/components/app/page-states.tsx";
import {
	agentApprovals,
	botTeam,
	findAgent,
	loadWeek,
	readProfileSearch,
} from "#/lib/agent-profile.ts";
import {
	ApiError,
	api,
	type Conversation,
	type Grant,
	type Team,
} from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/agents/$agentId")({
	head: () => ({ meta: [{ title: `Agents · ${brand.name}` }] }),
	staticData: { title: "Agents" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	// the open tab lives in the address, so a reload or a shared link keeps it
	validateSearch: readProfileSearch,
	loader: keepOnFailedRefresh(
		async ({ params }: RefreshCtx<{ agentId: string }>) => {
			const id = params.agentId;
			const [agent, week, schedules, chats] = await Promise.all([
				findAgent(id, { agents: api.agents, byId: api.directory.byId }),
				// the header and Settings still show without the week's runs
				loadWeek((cursor) => api.activity(cursor)).catch(() => null),
				api.schedules.list().then(
					(r) =>
						r.schedules.filter((s) => s.agent === id && s.state !== "removed"),
					// the core mounts schedules only where they're set up
					(e: unknown) =>
						e instanceof ApiError && e.status === 404 ? ("off" as const) : null,
				),
				// whether your own agent is running; a failure leaves it idle
				api.conversations.list().then(
					(r) => r.items,
					(): Conversation[] => [],
				),
			]);
			const team = botTeam(agent);
			// A bot's team settings, mandates and asks: each failure stays on its own tab.
			const [teams, grants, approvals] = await Promise.all([
				team
					? api.org.teams().then(
							(r) => r.items,
							(): Team[] | null => null,
						)
					: null,
				team
					? api.grants.list().then(
							(r): { items: Grant[] } | { error: unknown } => ({
								items: r.items,
							}),
							(error: unknown) => ({ error }),
						)
					: null,
				// ponytail: the newest page of each; an agent's older asks are on Needs you
				Promise.all([
					api.approvals.list("pending"),
					api.approvals.list("decided"),
				]).then(
					([p, d]) => agentApprovals([...p.items, ...d.items], id),
					() => null,
				),
			]);
			return { agent, week, schedules, chats, teams, grants, approvals };
		},
	),
	pendingComponent: PageLoading,
	errorComponent: ({ error }) => (
		<AgentUnavailable error={error} what="agent" />
	),
	component: Agent,
});

function Agent() {
	const { agent, week, schedules, chats, teams, grants, approvals } =
		Route.useLoaderData();
	const { me, pending } = appRoute.useLoaderData();
	const { tab } = Route.useSearch();
	const navigate = Route.useNavigate();
	return (
		<AgentProfile
			key={agent.id}
			agent={agent}
			week={week}
			schedules={schedules}
			chats={chats}
			teams={teams}
			grants={grants}
			approvals={approvals}
			pending={pending}
			me={me}
			tab={tab}
			onTab={(next) =>
				void navigate({
					search: (prev) => ({ ...prev, tab: next }),
					replace: true,
				})
			}
		/>
	);
}
