import { Fragment, useEffect, useState } from "react";
import { inlineRuns, type Run } from "#/lib/linkify.ts";
import { readPref, reduceMotion } from "#/lib/preferences.ts";

/**
 * Your agent's words as plain text: paragraphs at blank lines, `inline code` set as code, web
 * addresses as links that open in a new tab. Never HTML, whatever the message holds.
 */
export function AgentText({
	text,
	caret = false,
}: {
	text: string;
	/** A caret after the last word, while a reply is still writing itself out. */
	caret?: boolean;
}) {
	// A message never changes once shown, so its paragraphs and runs are keyed by position.
	const paragraphs = text.split(/\n{2,}/).map((p, i) => ({
		key: `p${i}`,
		runs: inlineRuns(p).map((run, j) => ({ ...run, key: `r${j}` })),
	}));
	return (
		<div className="flex flex-col gap-3">
			{paragraphs.map((p, i) => (
				<p
					key={p.key}
					className="m-0 whitespace-pre-wrap text-[15px] leading-[1.72]"
				>
					{p.runs.map((run) =>
						run.code ? (
							<code
								key={run.key}
								className="rounded-[5px] bg-hover px-1 py-px font-mono text-[0.88em]"
							>
								<RunText run={run} />
							</code>
						) : (
							<RunText key={run.key} run={run} />
						),
					)}
					{caret && i === paragraphs.length - 1 ? (
						<span className="ml-0.5 inline-block h-[1.1em] w-[2px] animate-pulse rounded-full bg-foreground align-[-0.2em]" />
					) : null}
				</p>
			))}
		</div>
	);
}

/** One run as text, or as a link that opens in a new tab. */
function RunText({ run }: { run: Run }) {
	if (run.kind !== "link") return <Fragment>{run.text}</Fragment>;
	return (
		<a
			href={run.href}
			target="_blank"
			rel="noopener noreferrer nofollow"
			className="break-all text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
		>
			{run.text}
		</a>
	);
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

const calm = () =>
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
