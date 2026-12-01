import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import type { Conversation } from "#/lib/api/index.ts";
import {
	type Line,
	type Step,
	thinkingLabel,
	turnStart,
} from "#/lib/conversation.ts";

/*
 * Small sky doodles your agent draws while it works: a kid's star, a moon, a planet, a cloud, a
 * constellation. Each one sketches itself in (see .doodle in styles.css), holds, and gives way to
 * the next. Every stroke has pathLength 1 so one dash animation fits all of them.
 */
const doodles: ReactNode[] = [
	// a five-point star the way a kid draws one: a single wobbly stroke that overshoots its start
	<Fragment key="star">
		<path
			pathLength={1}
			d="M6.4 20.1Q9.1 11.6 12.2 3.4Q14.6 11.9 17.6 19.9Q10.6 14.6 3.3 9.9Q12.1 9.9 20.8 9.5Q13.2 15.3 5.9 20.6"
		/>
	</Fragment>,
	// a crescent moon and a far star
	<Fragment key="moon">
		<path
			pathLength={1}
			d="M19.5 14.5A8 8 0 1 1 9.5 4.5a6.5 6.5 0 0 0 10 10Z"
		/>
		<path pathLength={1} d="M18 4v2.4M16.8 5.2h2.4" />
	</Fragment>,
	// a ringed planet
	<Fragment key="planet">
		<circle pathLength={1} cx="12" cy="12" r="5" />
		<ellipse
			pathLength={1}
			cx="12"
			cy="12"
			rx="10"
			ry="3.2"
			transform="rotate(-25 12 12)"
		/>
	</Fragment>,
	// a cloud
	<Fragment key="cloud">
		<path
			pathLength={1}
			d="M7.5 18.5h9.5a3.75 3.75 0 0 0 .4-7.48 5.25 5.25 0 0 0-10.13-.9A4.2 4.2 0 0 0 7.5 18.5Z"
		/>
	</Fragment>,
	// a constellation
	<Fragment key="constellation">
		<path pathLength={1} d="M4.5 17.5 9.5 8.5l6 4 4-7.5" />
		<circle pathLength={1} cx="4.5" cy="17.5" r="1.3" />
		<circle pathLength={1} cx="9.5" cy="8.5" r="1.3" />
		<circle pathLength={1} cx="15.5" cy="12.5" r="1.3" />
		<circle pathLength={1} cx="19.5" cy="5" r="1.3" />
	</Fragment>,
];

/** How long each doodle stays; the doodle-life animation in styles.css runs a little longer. */
export const DOODLE_MS = 2400;

/** True when the person or their device asked for calm motion. */
function calm(): boolean {
	return (
		document.documentElement.classList.contains("reduce-motion") ||
		window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

/** The doodle to show after `index`, wrapping round. */
export function nextDoodle(index: number): number {
	return (index + 1) % doodles.length;
}

/** The time now, ticking each second while `on`. */
export function useNow(on: boolean): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!on) return;
		setNow(Date.now());
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [on]);
	return now;
}

/**
 * When the turn under way began (see turnStart), as the chat and Home both count it: a turn first
 * seen once the stream's replay has `settled` began then; one replayed was under way already, so
 * it counts from the chat's update as first seen.
 */
export function useTurnStart(
	c: Pick<Conversation, "created_at" | "updated_at">,
	lines: Line[],
	settled: boolean,
): number {
	const seen = useRef(new Map<string, number>());
	const yours = lines.filter((l) => l.kind === "you");
	const turn = yours.at(-1)?.key;
	if (turn !== undefined && !seen.current.has(turn))
		seen.current.set(turn, settled ? Date.now() : Date.parse(c.updated_at));
	return turnStart(
		c,
		yours.length,
		turn === undefined ? undefined : seen.current.get(turn),
	);
}

/**
 * While your agent works: a doodle sketching itself, and what it's doing in shimmering text; past
 * about 10 s of thinking, how long the turn has run (`since`), counting each second.
 * With calm motion on, the star stays still and the words stay plain.
 */
export function Thinking({
	steps,
	since,
}: {
	steps: Pick<Step, "tool" | "status">[];
	since: number;
}) {
	const now = useNow(true);
	const [index, setIndex] = useState(0);
	useEffect(() => {
		if (calm()) return;
		const t = setInterval(() => setIndex(nextDoodle), DOODLE_MS);
		return () => clearInterval(t);
	}, []);
	return (
		<output className="m-0 flex h-5 items-center gap-2 text-ui">
			<svg
				aria-hidden="true"
				width="16"
				height="16"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth={1.6}
				strokeLinecap="round"
				strokeLinejoin="round"
				className="size-4 flex-none overflow-visible text-sea-text"
			>
				{/* a new key starts the drawing over for each doodle */}
				<g key={index} className="doodle">
					{doodles[index]}
				</g>
			</svg>
			<Shimmer>{thinkingLabel(steps, now - since)}</Shimmer>
		</output>
	);
}
