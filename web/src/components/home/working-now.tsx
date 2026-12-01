import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { RowItem } from "#/components/app/row-item.tsx";
import type { Conversation } from "#/lib/api/index.ts";
import { applyEvent, emptyView, shownState } from "#/lib/conversation.ts";
import { type Listening, listen } from "#/lib/conversation-stream.ts";
import {
	elapsed,
	stepWords,
	turnStart,
	workingCandidates,
} from "./briefing.ts";
import { CardNote, cardLink, HomeCard } from "./home-card.tsx";

const running = (state: Conversation["state"]) =>
	state === "working" || state === "waiting";

/**
 * Your chats that are running, with your agent's current step and how long the turn has taken.
 * Each one listens to the chat's own event stream, so it agrees with the chat page; the list only
 * says which chats to listen to. `conversations` is null when the list didn't load.
 */
export function WorkingNow({
	conversations,
	agent,
}: {
	conversations: Conversation[] | null;
	/** Your agent's name: web chats are always with your own. */
	agent: string;
}) {
	const candidates = workingCandidates(conversations ?? []);
	// what each chat's stream says, once it has said it
	const [live, setLive] = useState<Record<string, boolean>>({});
	const report = useCallback(
		(id: string, on: boolean) =>
			setLive((prev) => (prev[id] === on ? prev : { ...prev, [id]: on })),
		[],
	);
	const shown = candidates.filter((c) => live[c.id] ?? running(c.state));
	return (
		<HomeCard
			id="working-h"
			title="Working now"
			count={shown.length}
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
			) : shown.length === 0 ? (
				<CardNote>
					Nothing is running. Ask your agent, and it shows here.
				</CardNote>
			) : null}
			{/* every watched chat stays mounted, so its stream stays open while it's quiet */}
			<ul className="m-0 flex list-none flex-col p-0 empty:hidden">
				{candidates.map((c) => (
					<WorkingRow
						key={c.id}
						conversation={c}
						agent={agent}
						onLive={report}
					/>
				))}
			</ul>
		</HomeCard>
	);
}

// The stream replays the whole chat in one burst; until it goes quiet, the list's state stands.
const SETTLE_MS = 400;

function WorkingRow({
	conversation: c,
	agent,
	onLive,
}: {
	conversation: Conversation;
	agent: string;
	onLive: (id: string, on: boolean) => void;
}) {
	const [view, dispatch] = useReducer(applyEvent, emptyView);
	const listening = useRef<Listening | null>(null);
	useEffect(() => {
		const l = listen(c.id, dispatch);
		listening.current = l;
		// a hidden page holds none of the core's streams, as the chat page does
		const onVisibility = () => (document.hidden ? l.pause() : l.resume());
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			l.stop();
			listening.current = null;
		};
	}, [c.id]);
	// The list saw it move: reopen a stream that closed when its last turn ended.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a newer update is the cue
	useEffect(() => {
		listening.current?.resume();
	}, [c.updated_at]);

	const [settled, setSettled] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: each new event restarts the quiet
	useEffect(() => {
		if (settled) return;
		const t = setTimeout(() => setSettled(true), SETTLE_MS);
		return () => clearTimeout(t);
	}, [view, settled]);

	const state =
		c.state === "failed"
			? "failed"
			: shownState((settled && view.state) || c.state, view);
	const on = running(state);
	useEffect(() => onLive(c.id, on), [c.id, on, onLive]);

	// When a turn began: the first one seen was under way when Home opened, a later one starts now.
	const yours = view.lines.filter((l) => l.kind === "you");
	const turn = yours.at(-1)?.key ?? "";
	const seen = useRef<{ turn: string; at: number } | null>(null);
	if (settled && seen.current?.turn !== turn)
		seen.current = {
			turn,
			at: seen.current === null ? Date.parse(c.updated_at) : Date.now(),
		};
	const now = useNow(on);
	if (!on) return null;
	const start = turnStart(c, yours.length, seen.current?.at);
	return (
		<li>
			<RowItem
				row={{
					id: c.id,
					kind: state,
					title: c.title,
					detail: `${agent} · ${stepWords(state, view.steps)}`,
					when: elapsed(now - start),
					conversationId: c.id,
				}}
			/>
		</li>
	);
}

/** The time now, ticking each second while `on`. */
function useNow(on: boolean): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!on) return;
		setNow(Date.now());
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [on]);
	return now;
}
