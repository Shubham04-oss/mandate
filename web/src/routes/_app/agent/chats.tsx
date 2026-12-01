import { createFileRoute, Link } from "@tanstack/react-router";
import { ChatList } from "#/components/agent/chat-list.tsx";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { Icon } from "#/components/icons/icon.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

export const Route = createFileRoute("/_app/agent/chats")({
	head: () => ({ meta: [{ title: `Your chats · ${brand.name}` }] }),
	staticData: { title: "Your chats" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(async () => ({
		conversations: (await api.conversations.list()).items,
	})),
	component: Chats,
});

/** All your chats with your agent, by day; the agent page shows only the latest few. */
function Chats() {
	const { conversations } = Route.useLoaderData();
	return (
		<div className="flex flex-1 flex-col items-center px-4 pt-8 pb-12">
			<section
				aria-labelledby="chats-h"
				className="flex w-full max-w-[640px] flex-col"
			>
				<div className="flex items-center gap-2 px-3">
					<h2 id="chats-h" className="m-0 text-title">
						Your chats
					</h2>
					<span className="text-meta text-muted-foreground tabular-nums">
						{conversations.length || null}
					</span>
					<Link
						to="/agent"
						className="tap-target relative ml-auto flex items-center gap-1.5 text-muted-foreground text-ui no-underline transition-[color] duration-120 ease-finish hover:text-foreground"
					>
						<Icon name="pencil" size={14} strokeWidth={1.8} />
						New chat
					</Link>
				</div>
				<ChatList conversations={conversations} />
			</section>
		</div>
	);
}
