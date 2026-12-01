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

/**
 * The open chat at a glance, in the right sidebar when it's expanded: what the agent did, newest
 * first, the pages it cited, and the apps it used. Small on purpose; the chat has the detail.
 */
export function ActivityView({
	activity,
	appNames,
}: {
	activity: ChatActivity;
	/** Names for app slugs the org has turned on; anything else shows its slug. */
	appNames: Record<string, string>;
}) {
	const steps = useMemo(() => [...activity.steps].reverse(), [activity.steps]);
	const empty =
		steps.length === 0 &&
		activity.sources.length === 0 &&
		activity.apps.length === 0;
	return (
		<section
			aria-label="This chat"
			className="flex min-h-0 flex-col gap-4 overflow-y-auto px-[11px] pt-1 pb-2"
		>
			<span className="font-semibold text-[12px] text-muted-foreground">
				This chat
			</span>
			{empty ? (
				<p className="m-0 text-[12px] text-muted-foreground leading-normal">
					What your agent does here shows up as it works.
				</p>
			) : null}
			{steps.length ? (
				<Group title="Steps" count={activity.steps.length}>
					{steps.map((s) => (
						<li key={s.key} className="flex items-center gap-2">
							<StatusMark
								mark={
									s.status === "completed"
										? "done"
										: s.status === "requested" || s.status === "running"
											? "working"
											: "failed"
								}
								size={13}
								className="flex-none text-muted-foreground"
							/>
							{s.status === "requested" || s.status === "running" ? (
								<Shimmer className="truncate">{stepLabel(s)}</Shimmer>
							) : (
								<span className="truncate">{stepLabel(s)}</span>
							)}
						</li>
					))}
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
								className="flex items-center gap-2 text-soft-foreground no-underline hover:text-foreground"
							>
								<span className="grid size-[13px] flex-none place-items-center rounded-full bg-selected font-semibold text-[8px] uppercase">
									{s.host[0]}
								</span>
								<span className="truncate">{s.title ?? s.host}</span>
							</a>
						</li>
					))}
				</Group>
			) : null}
			{activity.apps.length ? (
				<Group title="Apps used" count={activity.apps.length}>
					{activity.apps.map((slug) => (
						<li key={slug} className="flex items-center gap-2">
							<AppLogo slug={slug} name={appNames[slug] ?? slug} size={16} />
							<span className="truncate">{appNames[slug] ?? slug}</span>
						</li>
					))}
				</Group>
			) : null}
		</section>
	);
}

/** A titled list that shows its first few, and the rest on asking. */
function Group({
	title,
	count,
	children,
}: {
	title: string;
	count: number;
	children: ReactNode[];
}) {
	const [all, setAll] = useState(false);
	const hidden = children.length - SHOWN;
	return (
		<div className="flex flex-col gap-1.5">
			<span className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
				{title}
				<span className="tabular-nums">· {count}</span>
			</span>
			<ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[12px]">
				{all ? children : children.slice(0, SHOWN)}
			</ul>
			{hidden > 0 ? (
				<button
					type="button"
					aria-expanded={all}
					onClick={() => setAll((v) => !v)}
					className="w-fit cursor-pointer border-0 bg-transparent p-0 text-[11.5px] text-muted-foreground hover:text-foreground"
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
			className="flex w-fit cursor-pointer items-center gap-1.5 rounded-full border-0 bg-transparent p-0 text-[12.5px] text-muted-foreground hover:text-foreground"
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
