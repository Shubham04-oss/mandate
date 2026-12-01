import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { AppLogo } from "#/components/settings/apps-section.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import type { ToolStatus } from "#/lib/api/index.ts";
import { stepLabel } from "#/lib/conversation.ts";
import { composioApp } from "#/lib/grants.ts";
import { activityOpen, usePref, writePref } from "#/lib/preferences.ts";
import type { Source } from "#/lib/sources.ts";

/** What the open chat's agent did, for the right sidebar: its steps, the pages it cited, its apps. */
export type ChatActivity = {
	steps: { key: string; tool: string; status: ToolStatus }[];
	sources: Source[];
	/** The Composio apps its calls went to, by slug. */
	apps: string[];
};

/** The app frame keeps the open chat's activity; the chat sends it whenever it changes. */
export const ChatActivityContext = createContext<
	(activity: ChatActivity | null) => void
>(() => {});

/** Sends this chat's activity to the frame, and takes it back when the chat closes. */
export function useShareActivity(activity: ChatActivity) {
	const share = useContext(ChatActivityContext);
	const key = JSON.stringify(activity);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the activity is compared by its key
	useEffect(() => share(activity), [key, share]);
	useEffect(() => () => share(null), [share]);
}

/** The apps a chat's calls went to, each once, from their tool ids (`composio.<app>.<action>`). */
export function appsUsed(tools: string[]): string[] {
	return [
		...new Set(tools.map(composioApp).filter((a): a is string => a !== null)),
	];
}

/** How many of each list show before "N more": the sidebar stays a glance, not a log. */
export const SHOWN = 4;

/** A step's mark on the timeline: a quiet dot once done, a spinner while under way, a cross if not. */
export function stepMark(status: ToolStatus): "dot" | "working" | "failed" {
	if (status === "completed") return "dot";
	if (status === "requested" || status === "running") return "working";
	return "failed";
}

/**
 * The open chat at a glance, tucked behind a quiet "Activity" row in the expanded right sidebar:
 * closed until asked for (the chat's sources line or Settings open it), then a thin timeline of
 * what the agent did, newest first, with the pages it cited and the apps it used on the same line.
 */
export function ActivityView({
	activity,
	appNames,
}: {
	activity: ChatActivity;
	/** Names for app slugs the org has turned on; anything else shows its slug. */
	appNames: Record<string, string>;
}) {
	const open = usePref(activityOpen);
	const steps = useMemo(() => [...activity.steps].reverse(), [activity.steps]);
	const empty =
		steps.length === 0 &&
		activity.sources.length === 0 &&
		activity.apps.length === 0;
	return (
		<section
			aria-label="This chat's activity"
			className="flex min-h-0 flex-col gap-3 overflow-y-auto px-[11px] pt-1 pb-2"
		>
			<button
				type="button"
				aria-expanded={open}
				onClick={() => writePref(activityOpen, !open)}
				className="flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-[12px] text-muted-foreground transition-colors duration-150 ease-finish hover:text-foreground"
			>
				<span className="flex-1">Activity</span>
				{steps.length ? (
					<span className="tabular-nums">{steps.length}</span>
				) : null}
				<Icon
					name="chevron-right"
					size={12}
					className={`transition-transform duration-150 ease-finish ${open ? "rotate-90" : ""}`}
				/>
			</button>
			{!open ? null : empty ? (
				<p className="m-0 text-[12px] text-muted-foreground leading-normal">
					What your agent does here shows up as it works.
				</p>
			) : (
				<>
					{steps.length ? (
						<Group title="Steps" count={steps.length} timeline>
							{steps.map((s) => {
								const mark = stepMark(s.status);
								return (
									<li key={s.key} className={ROW}>
										<span className={NODE}>
											{mark === "dot" ? (
												<span className="size-1.5 rounded-full bg-[var(--border-strong)]" />
											) : (
												<StatusMark
													mark={mark}
													size={14}
													className="text-muted-foreground"
												/>
											)}
										</span>
										{mark === "working" ? (
											<Shimmer className="truncate">{stepLabel(s)}</Shimmer>
										) : (
											<span className="truncate">{stepLabel(s)}</span>
										)}
									</li>
								);
							})}
						</Group>
					) : null}
					{activity.sources.length ? (
						<Group title="Sources" count={activity.sources.length}>
							{activity.sources.map((s) => (
								<li key={s.url}>
									<a
										href={s.url}
										target="_blank"
										rel="noopener noreferrer nofollow"
										title={s.url}
										className={`${ROW} no-underline transition-colors duration-150 ease-finish hover:text-foreground`}
									>
										<span className={NODE}>
											<span className="grid size-3.5 place-items-center rounded-full bg-selected font-semibold text-[8px] text-soft-foreground uppercase shadow-[inset_0_0_0_0.5px_var(--hair)]">
												{s.host[0]}
											</span>
										</span>
										<span className="truncate font-medium text-soft-foreground">
											{s.title ?? s.host}
										</span>
									</a>
								</li>
							))}
						</Group>
					) : null}
					{activity.apps.length ? (
						<Group title="Apps used" count={activity.apps.length}>
							{activity.apps.map((slug) => (
								<li key={slug} className={ROW}>
									<span className={NODE}>
										<AppLogo
											slug={slug}
											name={appNames[slug] ?? slug}
											size={14}
										/>
									</span>
									<span className="truncate font-medium text-soft-foreground">
										{appNames[slug] ?? slug}
									</span>
								</li>
							))}
						</Group>
					) : null}
				</>
			)}
		</section>
	);
}

/**
 * One line of the activity, after the design system's ActivityTimeline: 24px tall, 12.5px, in the
 * muted ink; names of pages and apps are the soft ink at 500, and nothing moves on hover.
 */
const ROW =
	"flex h-6 min-w-0 items-center gap-2.5 text-[12.5px] text-muted-foreground";
/** The 16px slot a row's mark sits in, so the connectors centre under it. */
const NODE = "grid size-4 flex-none place-items-center";

/**
 * A titled list that shows its first few, and the rest on asking. As a timeline, each row joins
 * the next with a connector 1px wide and 8px tall, in the line colour, centred under the marks:
 * barely there, never dotted, coloured or thicker.
 */
export function Group({
	title,
	count,
	timeline = false,
	children,
}: {
	title: string;
	count: number;
	timeline?: boolean;
	children: ReactNode[];
}) {
	const [all, setAll] = useState(false);
	const hidden = children.length - SHOWN;
	const shown = all ? children : children.slice(0, SHOWN);
	return (
		<div className="flex flex-col gap-1">
			<span className="flex items-center gap-1.5 pl-[26px] text-[11px] text-muted-foreground">
				{title}
				<span className="tabular-nums">· {count}</span>
			</span>
			<ul className="m-0 flex list-none flex-col p-0">
				{timeline
					? shown.flatMap((row, i) =>
							i === 0
								? [row]
								: [
										<li
											// biome-ignore lint/suspicious/noArrayIndexKey: a join sits between two rows by place
											key={`join-${i}`}
											aria-hidden="true"
											className="ml-[7.5px] h-2 w-px bg-[var(--border-quiet)]"
										/>,
										row,
									],
						)
					: shown}
			</ul>
			{hidden > 0 ? (
				<button
					type="button"
					aria-expanded={all}
					onClick={() => setAll((v) => !v)}
					className="w-fit cursor-pointer border-0 bg-transparent p-0 pl-[26px] text-[11px] text-muted-foreground transition-colors duration-150 ease-finish hover:text-foreground"
				>
					{all ? "Show less" : `${hidden} more`}
				</button>
			) : null}
		</div>
	);
}

/** The chat's short sources line: clicking it shows the full list in the right sidebar. */
export function SourcesLine({
	sources,
	onOpen,
}: {
	sources: Source[];
	onOpen: () => void;
}) {
	if (sources.length === 0) return null;
	return (
		<button
			type="button"
			onClick={onOpen}
			className="flex w-fit cursor-pointer items-center gap-1.5 rounded-full border-0 bg-transparent p-0 text-[12.5px] text-muted-foreground transition-colors duration-150 ease-finish hover:text-foreground"
		>
			<span className="flex -space-x-1.5" aria-hidden="true">
				{sources.slice(0, 3).map((s) => (
					<span
						key={s.url}
						className="grid size-5 place-items-center rounded-full bg-selected font-semibold text-[10px] text-soft-foreground uppercase shadow-[0_0_0_1.5px_var(--canvas)]"
					>
						{s.host[0]}
					</span>
				))}
			</span>
			Used {sources.length} {sources.length === 1 ? "source" : "sources"}
			<Icon name="chevron-right" size={12} />
		</button>
	);
}
