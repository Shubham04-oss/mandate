import { useSyncExternalStore } from "react";
import {
	type LocalSource,
	type LocalSources,
	modelOf,
	type SourceKind,
	type TurnResult,
} from "#/lib/local-sources.ts";

/** The reply a local app is writing, as it streams in, before the core stores it. */
export type LiveTurn = {
	conversation: string;
	source: SourceKind;
	text: string;
	running: boolean;
};

// One turn at a time runs on this Mac (the bridge says busy otherwise).
let live: LiveTurn | null = null;
const listeners = new Set<() => void>();
const setLive = (next: LiveTurn | null) => {
	live = next;
	for (const fn of listeners) fn();
};
const subscribe = (fn: () => void) => {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
};

/** The local turn writing into this chat, if any. */
export function useLiveTurn(conversation: string): LiveTurn | null {
	const get = () => (live?.conversation === conversation ? live : null);
	return useSyncExternalStore(subscribe, get, () => null);
}

/** Drops this chat's streamed words once the core's stored reply has taken their place. */
export function clearLiveTurn(conversation: string) {
	if (live?.conversation === conversation) setLive(null);
}

/** Whether a local turn is running in this chat, so Stop goes to the Mac app. */
export const runningIn = (conversation: string) =>
	live?.conversation === conversation && live.running;

/** What a send through Mandate's model says when the person's own app couldn't take it. */
export function fallbackNotice(app: string, code: string): string {
	const why: Record<string, string> = {
		signed_out: "signed out",
		offline: "offline",
		unavailable: "not available",
		local_source_off: "turned off for your team",
	};
	return `Couldn't use ${app} (${why[code] ?? "it didn't start"}), so Mandate's model answered.`;
}

/**
 * Sends one message to the person's own app. Resolves true once the turn has its chat, or false
 * when the words should stay in the box. When the app can't run the turn before it starts, the
 * message goes through Mandate's model instead (`fallback`), and `say` tells the person why.
 */
export function sendLocal(o: {
	bridge: LocalSources;
	source: LocalSource;
	message: string;
	/** The chat to continue; none starts a new one. */
	conversation?: string;
	/** A new chat's agent. */
	agent?: string;
	/** The turn has its chat: open it, or listen to it again. */
	onStarted: (conversation: string) => unknown;
	/** The usual send, resolving false when it failed too. */
	fallback: () => Promise<boolean>;
	say: (text: string) => void;
}): Promise<boolean> {
	return new Promise((resolve) => {
		let answered = false;
		const answer = (ok: boolean) => {
			if (answered) return;
			answered = true;
			resolve(ok);
		};
		let started = false;
		const off = o.bridge.onEvent((e) => {
			if (e.type === "started") {
				const id = e.conversation.id;
				if (typeof id !== "string") return;
				started = true;
				setLive({
					conversation: id,
					source: o.source.kind,
					text: "",
					running: true,
				});
				void Promise.resolve(o.onStarted(id)).finally(() => answer(true));
			} else if (live?.conversation === e.conversation) {
				if (e.type === "text") setLive({ ...live, text: live.text + e.delta });
				else setLive({ ...live, running: false });
			}
		});
		const model = modelOf(o.source)?.id;
		o.bridge
			.runTurn({
				source: o.source.kind,
				message: o.message,
				...(o.conversation ? { conversation: o.conversation } : {}),
				...(o.agent && !o.conversation ? { agent: o.agent } : {}),
				...(model ? { model } : {}),
			})
			.catch(
				(): TurnResult => ({
					ok: false,
					code: "unavailable",
					message: "The Mac app didn't answer.",
				}),
			)
			.then(async (r) => {
				off();
				if (r.ok) {
					if (live?.conversation === r.conversation)
						setLive({ ...live, running: false });
					answer(true);
					return;
				}
				if (live?.running) setLive(null);
				if (r.code === "cancelled") return answer(true);
				if (r.code === "busy") {
					o.say(r.message || "Your AI app is still answering. Try again soon.");
					return answer(false);
				}
				// once the core holds the message, sending it again would say it twice
				if (started) {
					o.say(r.message);
					return answer(true);
				}
				o.say(fallbackNotice(o.source.displayName, r.code));
				answer(await o.fallback());
			});
	});
}

/** Exported for tests: no turn running. */
export const resetLiveTurn = () => setLive(null);
