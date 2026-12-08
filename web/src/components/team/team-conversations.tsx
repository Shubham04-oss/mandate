import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { StateMark } from "#/components/agent/marks.tsx";
import { BusyButton } from "#/components/app/form.tsx";
import { plain } from "#/components/team/look.ts";
import { Block } from "#/components/team/team-people.tsx";
import { LoadFailed, Locked } from "#/components/team/team-space.tsx";
import {
	ApiError,
	api,
	type TeamConversation,
	type TeamDetail,
} from "#/lib/api/index.ts";
import { chatName } from "#/lib/conversation.ts";
import { errorText } from "#/lib/errors.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";

type Loaded = { items: TeamConversation[]; next: string | null };

/** "Priya with Quill", "You": whose chat it is and the bot it speaks to. */
export function chatLine(c: TeamConversation, viewer: string): string {
	const who = c.owner.id === viewer ? "You" : c.owner.name;
	return c.agent ? `${who} with ${c.agent.name}` : who;
}

/**
 * The Conversations tab (ORY-187): chats teammates shared into the team and chats with its bots,
 * newest first. Each opens as any chat does; the core decides who may read it.
 */
export function TeamConversations({
	team,
	viewer,
}: {
	team: TeamDetail;
	/** The signed-in member's id, to say "You" for their own chats. */
	viewer: string;
}) {
	const timeFormat = usePref(clock);
	const [load, setLoad] = useState<Loaded | { error: unknown } | null>(null);
	const [more, setMore] = useState(false);
	const [moreError, setMoreError] = useState<string | null>(null);

	const refresh = useCallback(
		() =>
			api.org.team.conversations(team.id).then(
				(r) => setLoad({ items: r.items, next: r.next }),
				(e: unknown) => setLoad({ error: e }),
			),
		[team.id],
	);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	if (load === null) return <p className={plain}>Loading…</p>;
	if ("error" in load) {
		if (load.error instanceof ApiError && load.error.status === 403)
			return (
				<Locked>
					Only this team's members and org admins can see its conversations.
				</Locked>
			);
		return (
			<LoadFailed
				error={load.error}
				onRetry={() => {
					setLoad(null);
					void refresh();
				}}
			/>
		);
	}

	const showMore = async () => {
		if (more || !load.next) return;
		setMore(true);
		setMoreError(null);
		try {
			const r = await api.org.team.conversations(team.id, {
				cursor: load.next,
			});
			setLoad({ items: [...load.items, ...r.items], next: r.next });
		} catch (e) {
			setMoreError(errorText(e));
		} finally {
			setMore(false);
		}
	};

	return (
		<Block id="team-conversations-h" title="Conversations">
			{load.items.length === 0 ? (
				<p className={plain}>
					Nothing yet. Chats with this team's bots, and chats teammates share
					with the team, show up here.
				</p>
			) : (
				// rows pad themselves, so their text lines up with the heading
				<ul className="-mx-3 my-0 flex list-none flex-col gap-0.5 p-0">
					{load.items.map((c) => (
						<li key={c.id}>
							<Link
								to="/agent/$conversationId"
								params={{ conversationId: c.id }}
								className="flex min-h-13 items-center gap-3 rounded-row px-3 py-2 no-underline outline-none transition-[background-color] duration-140 ease-finish hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring/60"
							>
								<span className="flex min-w-0 flex-1 flex-col gap-0.5">
									<b className="truncate font-label text-foreground text-ui">
										{chatName(c.title)}
									</b>
									<small className="truncate text-meta text-muted-foreground">
										{chatLine(c, viewer)}
									</small>
								</span>
								<StateMark state={c.state} />
								<span className="flex-none text-meta text-muted-foreground tabular-nums">
									{formatWhen(c.updated_at, timeFormat)}
								</span>
							</Link>
						</li>
					))}
				</ul>
			)}
			{load.next ? (
				<BusyButton
					size="sm"
					variant="outline"
					busy={more}
					saving="Loading…"
					onClick={() => void showMore()}
					className="mt-3 self-start"
				>
					Show more
				</BusyButton>
			) : null}
			{moreError ? (
				<p role="alert" className="m-0 mt-2 text-gold-text text-ui">
					{moreError}
				</p>
			) : null}
		</Block>
	);
}
