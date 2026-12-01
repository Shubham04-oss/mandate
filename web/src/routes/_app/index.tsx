import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { PageError } from "#/components/app/page-states.tsx";
import {
	awaySummary,
	inScope,
	orgWaiting,
	todayCounts,
} from "#/components/home/briefing.ts";
import {
	AwayCard,
	ChatsCard,
	TeamsCard,
	TodayCard,
} from "#/components/home/cards.tsx";
import { Composer } from "#/components/home/composer.tsx";
import { HomeHeader } from "#/components/home/home-header.tsx";
import { NeedsYouCard } from "#/components/home/needs-you-card.tsx";
import { WorkingNow } from "#/components/home/working-now.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { ownAgent } from "#/lib/agent-name.ts";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { inView, needsYouItems } from "#/lib/needs-you.ts";
import {
	homeScope,
	lastVisit,
	readPref,
	usePref,
	writePref,
} from "#/lib/preferences.ts";
import { useShortcut } from "#/lib/shortcuts.ts";

const appRoute = getRouteApi("/_app");

// Each piece but the activity feed loads on its own: one that fails shows in its own card.
const orNull = <T,>(p: Promise<T>) => p.catch(() => null);

export const Route = createFileRoute("/_app/")({
	head: () => ({ meta: [{ title: `Home · ${brand.name}` }] }),
	staticData: { title: "Home" },
	ssr: false,
	// ponytail: the newest page of activity (50 rows) and of chats; counts reach no further back.
	loader: keepOnFailedRefresh(async () => {
		const [activity, conversations, agents, pending, inbox, sent] =
			await Promise.all([
				api.activity(),
				orNull(api.conversations.list().then((r) => r.items)),
				orNull(api.agents().then((r) => r.items)),
				// what waits on you, merged as the Needs you page merges it
				orNull(api.pending.list().then((r) => r.items)),
				orNull(api.requests.list("inbox").then((r) => r.requests)),
				orNull(api.requests.list("sent").then((r) => r.requests)),
			]);
		return {
			activity: activity.items,
			conversations,
			agents,
			pending,
			inbox,
			sent,
		};
	}),
	pendingComponent: HomeLoading,
	errorComponent: PageError,
	component: Home,
});

/**
 * Home is a briefing: what needs you, what's running, and what your agents did since you last
 * looked. Owners and admins can switch every card to the whole org's day.
 */
function Home() {
	const { activity, conversations, agents, pending, inbox, sent } =
		Route.useLoaderData();
	const { pending: approvals, me } = appRoute.useLoaderData();
	const chosen = usePref(homeScope);
	// the core shows members only their own and their teams' bots, so only admins get the switch
	const scope = me.is_admin ? chosen : "me";
	// the visit before this one, kept for as long as Home stays open
	const [since] = useState(() => readPref(lastVisit));
	useEffect(() => writePref(lastVisit, new Date().toISOString()), []);
	const askInput = useRef<HTMLInputElement>(null);
	useShortcut("k", () => askInput.current?.focus());

	const agent = ownAgent(agents ?? [], me.person.id)?.name ?? "Your agent";
	const needsYou =
		pending === null
			? null
			: inView(needsYouItems({ approvals, pending, inbox, sent }), "you");
	const scoped = inScope(activity, scope, me.person.id);
	const now = new Date();

	return (
		<div className="flex flex-1 flex-col items-center px-4 pt-6 pb-10 sm:px-6 sm:pt-8">
			<div className="flex w-full max-w-[1040px] flex-col gap-4">
				<HomeHeader
					name={me.person.name}
					canSeeOrg={me.is_admin}
					scope={scope}
					onScope={(s) => writePref(homeScope, s)}
				/>
				<Composer
					agent={agent}
					chats={conversations?.length ?? 0}
					inputRef={askInput}
				/>
				<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
					<NeedsYouCard
						items={needsYou}
						orgWaiting={scope === "org" ? orgWaiting(activity) : undefined}
					/>
					<WorkingNow conversations={conversations} agent={agent} />
				</div>
				<AwayCard
					summary={awaySummary(scoped, { since, me: me.person.id, now })}
					since={since}
					scope={scope}
				/>
				<div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
					<TeamsCard teams={me.teams} />
					<ChatsCard conversations={conversations} agent={agent} />
					<div className="sm:col-span-2 lg:col-span-1">
						<TodayCard counts={todayCounts(scoped, now)} scope={scope} />
					</div>
				</div>
			</div>
		</div>
	);
}

/** Home's outline while it loads. */
function HomeLoading() {
	return (
		<output
			aria-label="Loading"
			className="flex flex-1 flex-col items-center px-4 pt-6 pb-10 sm:px-6 sm:pt-8"
		>
			<div className="flex w-full max-w-[1040px] flex-col gap-4">
				<Skeleton className="h-9 w-64" />
				<Skeleton className="h-12 w-full rounded-full" />
				<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
					<Skeleton className="h-44 rounded-window" />
					<Skeleton className="h-44 rounded-window" />
				</div>
				<Skeleton className="h-28 rounded-window" />
			</div>
		</output>
	);
}
