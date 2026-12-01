import { Link } from "@tanstack/react-router";
import type { Row } from "#/components/app/row-item.tsx";
import type { Conversation, TeamRef } from "#/lib/api/index.ts";
import {
	type Clock,
	clock,
	formatWhen,
	type HomeScope,
	usePref,
} from "#/lib/preferences.ts";
import type { DayCounts } from "./briefing.ts";
import { CardNote, cardLink, HomeCard, Rows } from "./home-card.tsx";

/** What agents did since your last visit, in words; Activity has every row. */
export function AwayCard({
	summary,
	since,
	scope,
}: {
	/** Null when nothing happened since. */
	summary: string | null;
	/** Your last visit, or null on the first. */
	since: string | null;
	scope: HomeScope;
}) {
	const timeFormat = usePref(clock);
	return (
		<HomeCard
			id="away-h"
			title="While you were away"
			more={
				<Link to="/activity" className={cardLink}>
					Activity
				</Link>
			}
		>
			<div className="flex flex-col gap-1 px-2.5 pt-1 pb-3">
				<p className="m-0 text-meta text-muted-foreground">
					{since ? `Since ${formatWhen(since, timeFormat)}` : "Today"}
					{scope === "org" ? " · Whole org" : ""}
				</p>
				<p className="m-0 text-pretty text-read">
					{summary ??
						(since
							? "Nothing new since your last visit."
							: "Nothing yet today.")}
				</p>
			</div>
		</HomeCard>
	);
}

/** The teams you're in; team spaces come in Step B, so each opens Settings → Teams for now. */
export function TeamsCard({ teams }: { teams: TeamRef[] }) {
	return (
		<HomeCard id="teams-h" title="Your teams" count={teams.length}>
			{teams.length === 0 ? (
				<CardNote>You're not in a team yet.</CardNote>
			) : (
				<ul className="m-0 flex list-none flex-col p-0">
					{teams.map((t) => (
						<li key={t.id}>
							<Link
								to="."
								search={(prev) => ({ ...prev, settings: "teams" })}
								className="tap-target relative flex h-10 items-center rounded-row px-3 font-label text-foreground text-ui no-underline transition-[background-color] duration-140 ease-finish hover:bg-state-hover"
							>
								<span className="truncate">{t.name}</span>
							</Link>
						</li>
					))}
				</ul>
			)}
		</HomeCard>
	);
}

const SHOWN_CHATS = 3;

/** A chat as a row: how it stands, and when it last moved. */
export function chatRow(
	c: Conversation,
	agent: string,
	timeFormat: Clock,
): Row {
	const detail = {
		working: "Working",
		waiting: "Waiting for you",
		expired: "Waited for an OK too long",
		failed: "Couldn't start",
		idle: `With ${agent}`,
	}[c.state];
	return {
		id: c.id,
		kind:
			c.state === "failed"
				? "refused"
				: c.state === "working" || c.state === "waiting"
					? c.state
					: "done",
		title: c.title,
		detail,
		when: formatWhen(c.updated_at, timeFormat),
		conversationId: c.id,
	};
}

/** Your pinned chats, or your most recent ones when none is pinned. */
export function ChatsCard({
	conversations,
	agent,
}: {
	conversations: Conversation[] | null;
	agent: string;
}) {
	const timeFormat = usePref(clock);
	const open = (conversations ?? []).filter((c) => !c.archived);
	const pinned = open.filter((c) => c.pinned);
	// the list comes pinned first, then newest first
	const chats = (pinned.length ? pinned : open).slice(0, SHOWN_CHATS);
	return (
		<HomeCard
			id="chats-h"
			title={pinned.length ? "Pinned chats" : "Recent chats"}
			more={
				<Link to="/agent/chats" className={cardLink}>
					All chats
				</Link>
			}
		>
			{conversations === null ? (
				<CardNote alert>
					Your chats didn't load. It tries again in a moment.
				</CardNote>
			) : (
				<Rows
					rows={chats.map((c) => chatRow(c, agent, timeFormat))}
					empty="No chats yet. Ask your agent above."
				/>
			)}
		</HomeCard>
	);
}

/** Today in three numbers, for you or the whole org. */
export function TodayCard({
	counts,
	scope,
}: {
	counts: DayCounts;
	scope: HomeScope;
}) {
	const stats = [
		{ n: counts.actions, one: "action", many: "actions" },
		{ n: counts.asks, one: "ask", many: "asks" },
		{ n: counts.refused, one: "refused", many: "refused" },
	];
	return (
		<HomeCard
			id="today-h"
			title={scope === "org" ? "Today · Whole org" : "Today"}
			more={
				<Link to="/activity" className={cardLink}>
					Activity
				</Link>
			}
		>
			<dl className="m-0 grid grid-cols-3 gap-2 px-2.5 pt-1 pb-3">
				{stats.map((s) => (
					<div key={s.one} className="flex min-w-0 flex-col">
						<dt className="order-2 truncate text-meta text-muted-foreground">
							{s.n === 1 ? s.one : s.many}
						</dt>
						<dd className="order-1 m-0 text-hero tabular-nums">{s.n}</dd>
					</div>
				))}
			</dl>
		</HomeCard>
	);
}
