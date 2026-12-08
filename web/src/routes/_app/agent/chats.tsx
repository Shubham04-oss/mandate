import { createFileRoute, getRouteApi, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ChatList } from "#/components/agent/chat-list.tsx";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { Page, quietLink } from "#/components/app/page.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Input } from "#/components/ui/input.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { type ChatsSearch, readChatsSearch } from "#/lib/conversation.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/agent/chats")({
	head: () => ({ meta: [{ title: `Your chats · ${brand.name}` }] }),
	staticData: { title: "Your chats", headsItself: true },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	// What's searched for, and the archived view, are kept in the address (?q=…&archived=true).
	validateSearch: (search: Record<string, unknown>): ChatsSearch =>
		readChatsSearch(search),
	loaderDeps: ({ search }) => ({ q: search.q, archived: search.archived }),
	loader: keepOnFailedRefresh(
		async ({ deps }: RefreshCtx<object, ChatsSearch>) => ({
			conversations: (
				await api.conversations.list({ q: deps?.q, archived: deps?.archived })
			).items,
		}),
	),
	component: Chats,
});

/** All your chats with your agent, pinned first then by day; the agent page shows only the latest few. */
function Chats() {
	const { conversations } = Route.useLoaderData();
	const { agents } = appRoute.useLoaderData();
	const { q, archived } = Route.useSearch();
	const navigate = Route.useNavigate();
	const [search, setSearch] = useState(q ?? "");
	const loading = Route.useMatch({ select: (m) => !!m.isFetching });
	// from the first key until the list for it is in: the pause, then the load
	const searching = (search.trim() || undefined) !== q || loading;
	// Typing searches after a short pause, so each key doesn't reload the list.
	useEffect(() => {
		const next = search.trim() || undefined;
		if (next === q) return;
		const t = setTimeout(
			() =>
				void navigate({
					search: (prev) => ({ ...prev, q: next }),
					replace: true,
				}),
			300,
		);
		return () => clearTimeout(t);
	}, [search, q, navigate]);

	return (
		<Page
			title={archived ? "Archived chats" : "Your chats"}
			actions={
				<span className="flex items-center gap-5">
					{archived ? (
						<Link
							from={Route.fullPath}
							to="."
							search={(prev) => ({ ...prev, archived: undefined })}
							className={quietLink}
						>
							<Icon name="arrow-left" size={14} strokeWidth={1.8} />
							Your chats
						</Link>
					) : (
						<Link
							from={Route.fullPath}
							to="."
							search={(prev) => ({ ...prev, archived: true })}
							className={quietLink}
						>
							<Icon
								name="archive"
								size={14}
								strokeWidth={1.8}
								aria-hidden="true"
							/>
							Archived
						</Link>
					)}
					<Link to="/agent" className={quietLink}>
						<Icon name="pencil" size={14} strokeWidth={1.8} />
						New chat
					</Link>
				</span>
			}
		>
			<section
				aria-label={archived ? "Archived chats" : "Your chats"}
				aria-busy={searching}
			>
				{/* searching only helps once there's something to search */}
				{conversations.length || q ? (
					<div className="relative mb-4">
						{/* the glass turns into a spinner while the search runs, so the box doesn't move */}
						<Icon
							name={searching ? "spinner" : "search"}
							size={14}
							className={`-translate-y-1/2 pointer-events-none absolute top-1/2 left-3.5 text-muted-foreground ${searching ? "animate-spin motion-reduce:animate-none" : ""}`}
						/>
						<Input
							type="search"
							value={search}
							onChange={(e) => setSearch(e.target.value)}
							placeholder={archived ? "Search archived chats" : "Search chats"}
							aria-label={archived ? "Search archived chats" : "Search chats"}
							maxLength={200}
							className="g2 h-10 rounded-xl pl-10 dark:border-0 dark:bg-[#ffffff08] dark:shadow-[inset_0_0_0_0.5px_#ffffff14]"
						/>
					</div>
				) : null}
				<ChatList
					conversations={conversations}
					agents={agents}
					archived={archived}
					query={q}
				/>
			</section>
		</Page>
	);
}
