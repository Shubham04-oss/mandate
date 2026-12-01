import { Link } from "@tanstack/react-router";
import { StateMark } from "#/components/agent/marks.tsx";
import type { Conversation } from "#/lib/api/index.ts";
import { chatGroups } from "#/lib/conversation.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";

/** Every chat, grouped by Today, Yesterday and Earlier, newest first. */
export function ChatList({ conversations }: { conversations: Conversation[] }) {
	const timeFormat = usePref(clock);
	const groups = chatGroups(conversations);
	return groups.length === 0 ? (
		<p className="m-0 px-3 pt-2 text-muted-foreground text-ui">
			Nothing yet. What you ask your agent shows up here.
		</p>
	) : (
		groups.map((group) => (
			<div key={group.label} className="flex flex-col">
				<h4 className="m-0 px-3 pt-4 pb-1.5 font-label text-meta text-muted-foreground">
					{group.label}
				</h4>
				<ul className="m-0 flex list-none flex-col p-0">
					{group.chats.map((c) => (
						<li key={c.id}>
							<Link
								to="/agent/$conversationId"
								params={{ conversationId: c.id }}
								className="flex h-9 items-center gap-3 rounded-row px-3 text-foreground text-ui no-underline transition-[background-color] duration-140 ease-finish hover:bg-hover"
							>
								<span className="flex-1 truncate">{c.title}</span>
								<StateMark state={c.state} />
								<span className="text-meta text-muted-foreground tabular-nums">
									{formatWhen(c.updated_at, timeFormat)}
								</span>
							</Link>
						</li>
					))}
				</ul>
			</div>
		))
	);
}
