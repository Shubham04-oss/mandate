import { Link } from "@tanstack/react-router";
import type { Today } from "#/lib/api/index.ts";
import { clock, formatTime, usePref } from "#/lib/preferences.ts";

/**
 * Today's meetings from the person's own calendar, one small card each, in a row that scrolls
 * sideways on a phone. Nothing when the calendar isn't connected, didn't load, or the day is free.
 * ponytail: no attendees: the core's Today reads none (core/src/today.rs `Event`).
 */
export function TodayStrip({ today, now }: { today: Today | null; now: Date }) {
	const timeFormat = usePref(clock);
	if (today?.calendar !== "connected" || !today.events.length) return null;
	return (
		<section aria-label="Today's meetings" className="mt-6">
			<ul className="-mx-4 m-0 flex list-none snap-x scroll-px-4 gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:scroll-px-0 sm:px-0">
				{today.events.map((e) => {
					const over = Date.parse(e.end) <= now.getTime();
					return (
						<li
							key={e.id}
							className="flex w-[200px] flex-none snap-start flex-col gap-1 rounded-2xl px-3.5 py-3 g2 shadow-[inset_0_0_0_0.5px_var(--hair)]"
						>
							<span className="text-meta text-muted-foreground tabular-nums">
								{e.all_day
									? "All day"
									: `${formatTime(e.start, timeFormat)} – ${formatTime(e.end, timeFormat)}`}
							</span>
							<span
								title={e.title ?? undefined}
								className={`truncate text-ui ${over ? "text-muted-foreground" : "text-foreground"}`}
							>
								{e.title ?? "Title hidden"}
							</span>
							{e.preps.map((p) => (
								<Link
									key={p.conversation}
									to="/agent/$conversationId"
									params={{ conversationId: p.conversation }}
									title={p.note}
									className="truncate text-meta text-muted-foreground no-underline outline-none transition-[color] duration-140 ease-finish hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
								>
									Notes from {p.agent_name}
								</Link>
							))}
						</li>
					);
				})}
			</ul>
		</section>
	);
}
