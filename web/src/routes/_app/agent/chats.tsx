import { createFileRoute, getRouteApi, Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ChatList } from "#/components/agent/chat-list.tsx";
import {
	keepOnFailedRefresh,
	type RefreshCtx,
} from "#/components/app/keep-on-refresh.ts";
import { Icon } from "#/components/icons/icon.tsx";
import { Input } from "#/components/ui/input.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { type ChatsSearch, readChatsSearch } from "#/lib/conversation.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/agent/chats")({
	head: () => ({ meta: [{ title: `Your chats · ${brand.name}` }] }),
	staticData: { title: "Your chats" },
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

const headerLink =
	"tap-target relative flex items-center gap-1.5 text-muted-foreground text-ui no-underline transition-[color] duration-120 ease-finish hover:text-foreground";

/** All your chats with your agent, pinned first then by day; the agent page shows only the latest few. */
function Chats() {
	const { conversations } = Route.useLoaderData();
	const { agents } = appRoute.useLoaderData();
	const { q, archived } = Route.useSearch();
	const navigate = Route.useNavigate();
	const [search, setSearch] = useState(q ?? "");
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
		<div className="flex flex-1 flex-col items-center px-4 pt-8 pb-12">
			<section
				aria-labelledby="chats-h"
				className="flex w-full max-w-[640px] flex-col"
			>
				<div className="flex items-center gap-2 px-3">
					<h2 id="chats-h" className="m-0 text-title">
						{archived ? "Archived chats" : "Your chats"}
					</h2>
					<span className="text-meta text-muted-foreground tabular-nums">
						{conversations.length || null}
					</span>
					<span className="ml-auto flex items-center gap-4">
						{archived ? (
							<Link
								from={Route.fullPath}
								to="."
								search={(prev) => ({ ...prev, archived: undefined })}
								className={headerLink}
							>
								<Icon name="arrow-left" size={14} strokeWidth={1.8} />
								Your chats
							</Link>
						) : (
							<Link
								from={Route.fullPath}
								to="."
								search={(prev) => ({ ...prev, archived: true })}
								className={headerLink}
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
						<Link to="/agent" className={headerLink}>
							<Icon name="pencil" size={14} strokeWidth={1.8} />
							New chat
						</Link>
					</span>
				</div>
				<div className="relative mt-4">
					<Icon
						name="search"
						size={14}
						className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3.5 text-muted-foreground"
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
				<ChatList
					conversations={conversations}
					agents={agents}
					archived={archived}
					query={q}
				/>
			</section>
		</div>
	);
}
