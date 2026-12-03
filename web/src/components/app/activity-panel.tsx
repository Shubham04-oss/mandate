import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useReducer, useState } from "react";
import { ICON_BUTTON } from "#/components/agent/teammates/teammate-threads.tsx";
import { PanelFrame, Section } from "#/components/agent/tools-panel.tsx";
import { quietLink } from "#/components/app/page.tsx";
import { RowItem } from "#/components/app/row-item.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { feedRow, foldActivity, groupByDay } from "#/lib/activity.ts";
import { type Activity, api } from "#/lib/api/index.ts";
import { clock, usePref } from "#/lib/preferences.ts";

/** Activity in the right panel, kept in the address (`?activity=true`) so Back closes it. */
export function useActivityPanel() {
	const navigate = useNavigate();
	const open = useSearch({ strict: false, select: (s) => !!s.activity });
	const set = (on: boolean) =>
		void navigate({
			to: ".",
			search: (prev) => ({ ...prev, activity: on ? true : undefined }),
			// closing takes its own step back off, so Back doesn't reopen it
			replace: !on,
		});
	return { open, set };
}

/**
 * What your agents did, in the right panel beside any page (ORY-246): it comes to you instead of
 * being a page of its own. The same frame and sections as the agent's tools; it loads when it opens.
 * ponytail: the newest page only, with no filters; a team's own feed is its Activity tab.
 */
export function ActivityPanel({ me }: { me: string }) {
	const { set } = useActivityPanel();
	return (
		<PanelFrame label="Activity" onClose={() => set(false)}>
			<div className="mb-1 flex flex-none items-center gap-2 pl-2">
				<h2 className="m-0 font-medium text-[15px] tracking-[-0.01em]">
					Activity
				</h2>
				<button
					type="button"
					onClick={() => set(false)}
					aria-label="Close Activity"
					title="Close"
					className={`ml-auto ${ICON_BUTTON}`}
				>
					<Icon name="close" size={16} strokeWidth={1.5} />
				</button>
			</div>
			<Feed me={me} />
		</PanelFrame>
	);
}

/** The feed: skeleton rows while it loads, then a section a day, the latest open. */
export function Feed({ me }: { me: string }) {
	const [items, setItems] = useState<Activity[] | null>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, retry] = useReducer((n: number) => n + 1, 0);
	const [shut, setShut] = useState<Record<string, boolean>>({});
	const timeFormat = usePref(clock);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a retry loads it again
	useEffect(() => {
		let live = true;
		setFailed(false);
		api.activity().then(
			(r) => live && setItems(r.items),
			() => live && setFailed(true),
		);
		return () => {
			live = false;
		};
	}, [attempt]);
	if (failed)
		return (
			<div className="flex items-center gap-3 px-2 py-1.5 text-[13px] text-muted-foreground">
				<p role="alert" className="m-0">
					Activity couldn't load.
				</p>
				<button type="button" onClick={retry} className={quietLink}>
					Try again
				</button>
			</div>
		);
	if (!items)
		return (
			<output aria-label="Loading" className="flex flex-col gap-4 px-2 pt-2">
				{[0, 1, 2, 3, 4].map((i) => (
					<span key={i} className="flex items-center gap-3">
						<Skeleton className="size-[18px] rounded-full" />
						<span className="flex flex-1 flex-col gap-1.5">
							<Skeleton className="h-3.5 w-3/4" />
							<Skeleton className="h-3 w-1/3" />
						</span>
					</span>
				))}
			</output>
		);
	const days = groupByDay(foldActivity(items));
	if (!days.length)
		return (
			<p className="m-0 px-2 py-1.5 text-[13px] text-muted-foreground">
				Nothing yet. What your agents do shows up here.
			</p>
		);
	return (
		<>
			{days.map((day, i) => {
				// the latest day opens; older ones wait to be asked for
				const open = !(shut[day.key] ?? i > 0);
				return (
					<Section
						key={day.key}
						title={day.label}
						icon={<Icon name="activity" size={16} strokeWidth={1.5} />}
						open={open}
						onToggle={() => setShut((s) => ({ ...s, [day.key]: open }))}
						dot={
							<span className="text-[12px] text-faint-foreground tabular-nums">
								{day.entries.length}
							</span>
						}
					>
						<ul className="-ml-5 m-0 flex list-none flex-col gap-0.5 p-0">
							{day.entries.map((e) => (
								<li key={e.id}>
									<RowItem row={feedRow(e, me, timeFormat)} />
								</li>
							))}
						</ul>
					</Section>
				);
			})}
		</>
	);
}

/** The sidebar's way into Activity: a small icon, quiet until hovered; lit while it's open. */
export function ActivityButton({ className = "" }: { className?: string }) {
	const { open, set } = useActivityPanel();
	return (
		<button
			type="button"
			onClick={() => set(!open)}
			aria-label="Activity"
			aria-pressed={open}
			title="Activity"
			className={`grid size-[30px] cursor-pointer place-items-center rounded-[9px] g2 border-0 bg-transparent text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 aria-pressed:bg-glass-on aria-pressed:text-foreground ${className}`}
		>
			<Icon name="activity" size={17} strokeWidth={1.5} />
		</button>
	);
}
