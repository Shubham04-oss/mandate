import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useNow, useTurnStart } from "#/components/agent/thinking.tsx";
import { RowItem } from "#/components/app/row-item.tsx";
import type { Conversation } from "#/lib/api/index.ts";
import {
	applyEvent,
	currentAsks,
	elapsed,
	emptyView,
	shownState,
} from "#/lib/conversation.ts";
import { type Listening, listen } from "#/lib/conversation-stream.ts";
import { runLine, runState } from "#/lib/run-state.ts";
import { unwatchedRunning, workingCandidates } from "./briefing.ts";
import { CardNote, cardLink, HomeCard } from "./home-card.tsx";

const running = (state: Conversation["state"]) =>
	state === "working" || state === "waiting";

/**
 * Your chats that are running, with your agent's current step and how long the turn has taken.
 * Each one listens to the chat's own event stream, so it agrees with the chat page; the list only
 * says which chats to listen to. Running chats past those still show, as the list says they stand.
 * `conversations` is null when the list didn't load.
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
	const unwatched = unwatchedRunning(conversations ?? [], candidates);
	// what each chat's stream says, once it has said it
	const [live, setLive] = useState<Record<string, boolean>>({});
	const report = useCallback(
		(id: string, on: boolean) =>
			setLive((prev) => (prev[id] === on ? prev : { ...prev, [id]: on })),
		[],
	);
	const shown =
		candidates.filter((c) => live[c.id] ?? running(c.state)).length +
		unwatched.length;
	return (
		<HomeCard
			id="working-h"
			title="Working now"
			count={shown}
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
			) : shown === 0 ? (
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
				{unwatched.map((c) => (
					<ListedRow key={c.id} conversation={c} agent={agent} />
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

	const start = useTurnStart(c, view.lines, settled);
	const now = useNow(on);
	if (!on) return null;
	const run = runState(state, {
		steps: view.steps,
		asks: currentAsks(view),
	});
	return (
		<li>
			<RowItem
				row={{
					id: c.id,
					kind: run.state,
					title: c.title,
					detail: `${agent} · ${runLine(run)}`,
					when: elapsed(now - start),
					conversationId: c.id,
				}}
			/>
		</li>
	);
}

/**
 * A running chat past the streams Home holds: its state as the list last said, refreshed with it.
 * ponytail: no stream, so no step and no time; the list doesn't say when a later turn began.
 */
function ListedRow({
	conversation: c,
	agent,
}: {
	conversation: Conversation;
	agent: string;
}) {
	const run = runState(c.state);
	return (
		<li>
			<RowItem
				row={{
					id: c.id,
					kind: run.state,
					title: c.title,
					detail: `${agent} · ${runLine(run)}`,
					when: "",
					conversationId: c.id,
				}}
			/>
		</li>
	);
}
