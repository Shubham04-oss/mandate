import { useEffect, useState } from "react";
import { MessageResponse } from "#/components/ai-elements/message.tsx";
import { readPref, reduceMotion } from "#/lib/preferences.ts";

/** Your agent's words, set as Markdown (see MessageResponse for what is and isn't rendered). */
export function AgentText({
	text,
	caret = false,
}: {
	text: string;
	/** A caret after the last word, while a reply is still writing itself out. */
	caret?: boolean;
}) {
	return <MessageResponse caret={caret}>{text}</MessageResponse>;
}

/** How long a reply takes to write itself out, whatever its length. */
const STREAM_MS = 1_400;

/** How much of a reply shows `ms` into writing it out: a little more each frame, whole words. */
export function streamedLength(text: string, ms: number): number {
	if (ms >= STREAM_MS) return text.length;
	const n = Math.ceil((text.length * Math.max(0, ms)) / STREAM_MS);
	if (n === 0) return 0;
	// end on a word, so a half-drawn word never flickers
	const space = text.indexOf(" ", n);
	return space < 0 ? text.length : space;
}

/** Whether motion is calmed, by the app's setting or the system's. */
export const calm = () =>
	readPref(reduceMotion) ||
	window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A reply that just arrived writes itself out word by word with a caret, rather than landing all at
 * once; one read from history, or with calm motion on, shows whole. Screen readers get it whole.
 * ponytail: the core sends a reply in one piece, so this paces what has already arrived.
 */
export function StreamedText({
	text,
	live,
	onGrow,
}: {
	text: string;
	live: boolean;
	/** Called as it grows, so the chat can keep its end in view. */
	onGrow?: () => void;
}) {
	const [shown, setShown] = useState(() => (live ? 0 : text.length));
	useEffect(() => {
		if (!live || calm()) {
			setShown(text.length);
			return;
		}
		const start = performance.now();
		let frame = requestAnimationFrame(function tick(now) {
			const n = streamedLength(text, now - start);
			setShown(n);
			onGrow?.();
			if (n < text.length) frame = requestAnimationFrame(tick);
		});
		return () => cancelAnimationFrame(frame);
	}, [live, text, onGrow]);
	if (shown >= text.length) return <AgentText text={text} />;
	return (
		<div className="relative">
			<span className="sr-only">{text}</span>
			<div aria-hidden="true">
				<AgentText text={text.slice(0, shown)} caret />
			</div>
		</div>
	);
}
