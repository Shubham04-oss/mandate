import {
	createFileRoute,
	type ErrorComponentProps,
	Outlet,
	useRouter,
} from "@tanstack/react-router";
import { AppShell } from "#/components/app/app-shell.tsx";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import {
	isSettingsSection,
	type SettingsSection,
} from "#/components/settings/settings-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import {
	type Agent,
	ApiError,
	api,
	type Conversation,
	type Dm,
	type InboxItem,
	type Room,
} from "#/lib/api/index.ts";
import { type PanelSearch, readPanelSearch } from "#/lib/panels.ts";
import { handoffs } from "#/lib/pending.ts";
import { waitsOnMe } from "#/lib/requests.ts";

type AppSearch = {
	settings?: SettingsSection;
	/** Activity's panel is open over the page (components/app/activity-panel.tsx). */
	activity?: true;
} & PanelSearch;

export const Route = createFileRoute("/_app")({
	// The session cookie belongs to the API host, so only the browser can load this data.
	ssr: false,
	// Settings, and the agent page's side panel, are kept in the address
	validateSearch: (search: Record<string, unknown>): AppSearch => ({
		...(isSettingsSection(search.settings)
			? { settings: search.settings }
			: {}),
		...(search.activity === true || search.activity === "true"
			? { activity: true as const }
			: {}),
		...readPanelSearch(search),
	}),
	// A lost session goes to /sign-in from the API module itself (src/lib/api/index.ts).
	loader: keepOnFailedRefresh(async () => {
		const [
			me,
			pending,
			inbox,
			asking,
			handedOver,
			agents,
			chats,
			needs,
			rooms,
			dms,
		] = await Promise.all([
			api.me(),
			api.approvals.list("pending"),
			// the inbox's badges, for the rail, Home and Needs you; without them no count shows
			api.inbox.count().catch(() => null),
			// teammates' questions for the tray and the count: a failure leaves them out rather than
			// taking the app down
			api.requests.list("inbox").then(
				(r) => r.requests.filter(waitsOnMe),
				() => [],
			),
			// browsers handed to the person, likewise; only these of the pending items wait on them
			api.pending.list().then(
				(r) => handoffs(r.items),
				() => [],
			),
			// the sidebar's agents; without them it still links to "Your agent"
			api.agents().then(
				(r) => r.items,
				(): Agent[] => [],
			),
			// the sidebar's pinned chats, and whether the viewer's agent is working; none on a failure
			api.conversations.list().then(
				(r) => r.items,
				(): Conversation[] => [],
			),
			// what needs the viewer, for the gold on their teams in the sidebar
			api.inbox.list({ tab: "needs_you" }).then(
				(r) => r.items,
				(): InboxItem[] => [],
			),
			// the Team view's rooms and DMs; null while the core doesn't serve them (ORY-236)
			api.rooms.list().then(
				(r) => r.items,
				(): Room[] | null => null,
			),
			api.dms.list().then(
				(r) => r.items,
				(): Dm[] | null => null,
			),
		]);
		return {
			me,
			pending: pending.items,
			inbox,
			asking,
			handoffs: handedOver,
			agents,
			chats,
			needs,
			rooms,
			dms,
		};
	}),
	errorComponent: AppUnavailable,
	pendingComponent: AppLoading,
	component: () => (
		<AppShell>
			<Outlet />
		</AppShell>
	),
});

/** The shell's outline while the loader runs, so the page isn't blank. */
function AppLoading() {
	return (
		<output
			aria-label="Loading"
			className="flex min-h-dvh bg-background text-foreground"
		>
			<div className="surface-sidebar hidden w-[296px] shrink-0 flex-col items-center gap-6 px-3.5 pt-4 split:flex">
				<Skeleton className="h-7 w-full" />
				<Skeleton className="h-12 w-full rounded-full" />
				<Skeleton className="size-[104px] rounded-full" />
				<Skeleton className="h-5 w-24" />
				<Skeleton className="h-5 w-full" />
				<Skeleton className="h-5 w-4/5" />
			</div>
			<div className="surface-main flex flex-1 flex-col gap-4 p-6">
				<Skeleton className="h-7 w-48" />
				<Skeleton className="h-24 w-full max-w-2xl" />
				<Skeleton className="h-24 w-full max-w-2xl" />
			</div>
		</output>
	);
}

function AppUnavailable({ error }: ErrorComponentProps) {
	const router = useRouter();
	// Already on its way to /sign-in: nothing to say meanwhile.
	if (error instanceof ApiError && error.signedOut) return null;
	return (
		<div className="grid min-h-dvh place-items-center bg-background p-6 text-center text-foreground">
			<div className="flex max-w-sm flex-col items-center gap-3">
				<h1 className="m-0 text-balance text-title">
					oryxa can't load right now
				</h1>
				<p className="m-0 text-muted-foreground text-ui">
					{error instanceof ApiError
						? error.message
						: "Something went wrong. Try again."}
				</p>
				<Button onClick={() => router.invalidate()}>Try again</Button>
			</div>
		</div>
	);
}
