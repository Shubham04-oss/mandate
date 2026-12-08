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
import { sidebarCollapsed, usePref } from "#/lib/preferences.ts";
import { waitsOnMe } from "#/lib/requests.ts";
import { ifServed } from "#/lib/served.ts";
import { readSideSearch, type SideSearch } from "#/lib/side-panel.ts";

type AppSearch = {
	settings?: SettingsSection;
	/** The app Settings → tools opens on, by slug, from a sidebar app icon. */
	app?: string;
} & SideSearch &
	PanelSearch;

export const Route = createFileRoute("/_app")({
	// The session cookie belongs to the API host, so only the browser can load this data.
	ssr: false,
	// Settings, and the agent page's side panel, are kept in the address
	validateSearch: (search: Record<string, unknown>): AppSearch => ({
		...(isSettingsSection(search.settings)
			? { settings: search.settings }
			: {}),
		...(typeof search.app === "string" && search.app
			? { app: search.app.slice(0, 64) }
			: {}),
		...readSideSearch(search),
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
			ifServed("/v1/rooms", () =>
				api.rooms.list().then((r): Room[] => r.items),
			),
			ifServed("/v1/dms", () => api.dms.list().then((r): Dm[] => r.items)),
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

/**
 * The shell's outline while the loader runs, so the page isn't blank: the sidebar at the width the
 * viewer left it, and on a phone the header's room, so nothing jumps when the shell arrives.
 */
function AppLoading() {
	// ponytail: the server render can't read the pref, so a cold load draws 296px until hydration;
	// a head-script class (as motionScript does) would fix that first frame
	const strip = usePref(sidebarCollapsed);
	return (
		<output
			aria-label="Loading"
			className="flex h-dvh overflow-hidden bg-background text-foreground"
		>
			{strip ? (
				<div className="surface-sidebar hidden w-[76px] flex-none flex-col items-center gap-5 px-2 pt-4 pb-3.5 split:flex">
					<Skeleton className="size-7 rounded-full" />
					<Skeleton className="size-8" />
					<Skeleton className="size-12 rounded-full" />
					<Skeleton className="mt-auto size-7 rounded-full" />
				</div>
			) : (
				<div className="surface-sidebar hidden w-[296px] flex-none flex-col gap-6 px-3.5 pt-4 pb-3.5 split:flex">
					<Skeleton className="h-7 w-28" />
					<Skeleton className="h-12 w-full rounded-[14px]" />
					<div className="flex items-center gap-3 px-1.5 py-1">
						<Skeleton className="size-11 flex-none rounded-full" />
						<div className="flex flex-1 flex-col gap-1.5">
							<Skeleton className="h-4 w-24" />
							<Skeleton className="h-3 w-16" />
						</div>
					</div>
					<Skeleton className="h-8 w-24" />
					<div className="flex flex-col gap-1.5">
						<Skeleton className="h-9 w-full" />
						<Skeleton className="h-9 w-4/5" />
						<Skeleton className="h-9 w-3/5" />
					</div>
					<Skeleton className="mt-auto h-12 w-full" />
				</div>
			)}
			<div className="surface-main flex min-w-0 flex-1 flex-col">
				<div className="h-12 flex-none split:hidden" />
				<div className="flex flex-col gap-4 p-6">
					<Skeleton className="h-7 w-48" />
					<Skeleton className="h-24 w-full max-w-2xl" />
					<Skeleton className="h-24 w-full max-w-2xl" />
				</div>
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
