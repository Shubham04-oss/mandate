import { getRouteApi, useNavigate, useSearch } from "@tanstack/react-router";
import { type ReactNode, useEffect, useReducer, useRef, useState } from "react";
import { ICON_BUTTON } from "#/components/agent/teammates/teammate-threads.tsx";
import {
	PanelFrame,
	PillTabs,
	Section,
} from "#/components/agent/tools-panel.tsx";
import {
	type ThreadNames,
	threadNames,
	threadRow,
} from "#/components/app/agent-thread-page.tsx";
import { NeedsYouList } from "#/components/app/needs-you-list.tsx";
import { quietLink } from "#/components/app/page.tsx";
import { RowItem } from "#/components/app/row-item.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { feedRow, foldActivity, groupByDay } from "#/lib/activity.ts";
import {
	type Activity,
	type AgentThread,
	api,
	type InboxItem,
} from "#/lib/api/index.ts";
import {
	inboxTab,
	inboxType,
	type NeedsYouTab,
	type NeedsYouType,
} from "#/lib/needs-you.ts";
import { clock, usePref } from "#/lib/preferences.ts";
import { type Side, type SideSearch, toNeedsYou } from "#/lib/side-panel.ts";

const appRoute = getRouteApi("/_app");

/** The side panel from the address: which side is open, and a way to open, switch or close it. */
export function useSidePanel() {
	const navigate = useNavigate();
	const search = useSearch({
		strict: false,
		select: (s) => s as SideSearch,
	});
	const show = (side: Side | null) =>
		void navigate({
			to: ".",
			search: (prev) => ({
				...prev,
				side: side ?? undefined,
				// a link's item belongs to the visit it came with
				type: undefined,
				open: undefined,
			}),
			// closing, or switching sides, takes no step of its own, so Back leaves the panel at once
			replace: side === null || !!search.side,
		});
	return { side: search.side ?? null, search, show };
}

/**
 * What needs you and what your agents did, in the right panel beside any page (ORY-246): they come to
 * you instead of being pages of their own. One frame, one toggle, the panel's own parts.
 */
export function SidePanel({ me }: { me: string }) {
	const { side, show } = useSidePanel();
	const frame = useRef<HTMLElement>(null);
	// the panel mounts as it opens: focus goes into it, to the side it shows
	useEffect(() => {
		frame.current
			?.querySelector<HTMLElement>('[aria-selected="true"]')
			?.focus();
	}, []);
	const close = () => {
		show(null);
		// back to the toggle that opened it, rather than to the top of the page
		requestAnimationFrame(() =>
			document.querySelector<HTMLElement>("[data-side-toggle]")?.focus(),
		);
	};
	return (
		<PanelFrame
			ref={frame}
			label={side === "activity" ? "Activity" : "Needs you"}
			onClose={close}
		>
			<div className="mb-2 flex flex-none items-center gap-2">
				<PillTabs<Side>
					label="Show"
					tabs={[
						{
							key: "needs",
							label: "Needs you",
						},
						{ key: "activity", label: "Activity" },
					]}
					on={side ?? undefined}
					onPick={show}
					fill
				/>
				<button
					type="button"
					onClick={close}
					aria-label="Close the panel"
					title="Close"
					className={ICON_BUTTON}
				>
					<Icon name="close" size={16} strokeWidth={1.5} />
				</button>
			</div>
			{/* a switch of side fades its content in; nothing moves */}
			<div
				key={side}
				className="flex animate-in flex-col gap-1.5 fade-in-0 duration-120 ease-finish"
			>
				{side === "activity" ? <Feed me={me} /> : <NeedsYouPane me={me} />}
			</div>
		</PanelFrame>
	);
}

/**
 * Skeleton rows at the loaded rows' height, so nothing jumps when they come; shown only if loading
 * takes a moment, so a quick load doesn't flash.
 */
function Loading({ rows = 4 }: { rows?: number }) {
	return (
		<output
			aria-label="Loading"
			className="flex animate-in flex-col gap-0.5 fill-mode-backwards fade-in-0 delay-300 duration-120 ease-finish"
		>
			{Array.from({ length: rows }, (_, i) => (
				<span
					// biome-ignore lint/suspicious/noArrayIndexKey: identical placeholders
					key={i}
					className="flex min-h-14 items-center gap-3 px-3 py-2"
				>
					<Skeleton className="size-[26px] flex-none rounded-full" />
					<span className="flex flex-1 flex-col gap-1.5">
						<Skeleton className="h-3.5 w-3/4" />
						<Skeleton className="h-3 w-1/2" />
					</span>
				</span>
			))}
		</output>
	);
}

/** One quiet line where a side didn't load, with a retry. */
function Failed({ what, retry }: { what: string; retry: () => void }) {
	return (
		<div className="flex items-center gap-3 px-2 py-1.5 text-[13px] text-muted-foreground">
			<p role="alert" className="m-0">
				{what} couldn't load.
			</p>
			<button type="button" onClick={retry} className={quietLink}>
				Try again
			</button>
		</div>
	);
}

/**
 * Needs you in the panel: what waits on you, then what waits on others and what settled this week
 * as the panel's own sections, folded until asked for, and only when they hold something.
 */
function NeedsYouPane({ me }: { me: string }) {
	const { inbox } = appRoute.useLoaderData();
	return (
		<InboxTab
			me={me}
			tab="you"
			// below the list only once it's there, so they don't jump down when it loads
			after={
				<>
					{inbox?.fyi ? (
						<LaterSection me={me} tab="fyi" title="Waiting on others" />
					) : null}
					{inbox?.done ? (
						<LaterSection me={me} tab="done" title="Done this week" />
					) : null}
				</>
			}
		/>
	);
}

/** A folded section of Needs you, loading its tab only once it's opened. */
function LaterSection({
	me,
	tab,
	title,
}: {
	me: string;
	tab: NeedsYouTab;
	title: string;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Section
			title={title}
			icon={
				<Icon
					name={tab === "done" ? "check" : "clock"}
					size={16}
					strokeWidth={1.5}
				/>
			}
			open={open}
			onToggle={() => setOpen((o) => !o)}
		>
			{/* level with the list above: the section indents its content, its rows don't */}
			<div className="-ml-7">
				<InboxTab me={me} tab={tab} />
			</div>
		</Section>
	);
}

/**
 * One tab of the inbox, loaded here, as a list that opens an item in its own row. A link's type and
 * item apply to what waits on you. It loads again whenever the app frame does (after a decision or
 * an answer), as the page did.
 */
function InboxTab({
	me,
	tab,
	after,
}: {
	me: string;
	tab: NeedsYouTab;
	/** Shown below once the tab has loaded, or failed to. */
	after?: ReactNode;
}) {
	const { pending, inbox } = appRoute.useLoaderData();
	const { search } = useSidePanel();
	const navigate = useNavigate();
	const [page, setPage] = useState<{
		items: InboxItem[];
		next: string | null;
	} | null>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, retry] = useReducer((n: number) => n + 1, 0);
	const type = tab === "you" ? search.type : undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: the frame's reload, or a retry, loads it again
	useEffect(() => {
		let live = true;
		setFailed(false);
		api.inbox
			.list({
				tab: inboxTab[tab],
				...(type ? { type: inboxType[type] } : {}),
			})
			.then(
				(r) => live && setPage({ items: r.items, next: r.next }),
				() => live && setFailed(true),
			);
		return () => {
			live = false;
		};
	}, [tab, type, inbox, pending, attempt]);
	if (failed)
		return (
			<>
				<Failed what="Needs you" retry={retry} />
				{after}
			</>
		);
	if (!page) return <Loading rows={Math.min(inbox?.[inboxTab[tab]] ?? 4, 6)} />;
	return (
		<>
			<NeedsYouList
				items={page.items}
				next={page.next}
				counts={inbox}
				approvals={pending}
				me={me}
				tab={tab}
				type={type}
				open={tab === "you" ? search.open : undefined}
				narrow
				onView={(v) => {
					if (v.type !== type)
						void navigate({
							to: ".",
							search: toNeedsYou({ type: v.type as NeedsYouType | undefined }),
							replace: true,
						});
				}}
			/>
			{after}
		</>
	);
}

/** The agents' conversations with each other, with their names; none where they don't load. */
async function loadThreads(): Promise<{
	items: AgentThread[];
	names: ThreadNames;
} | null> {
	const { items } = await api.agentThreads.list();
	return items.length ? { items, names: await threadNames(items) } : null;
}

/**
 * Activity: skeleton rows while it loads, then the agents' conversations with each other, then a
 * section a day, the latest open.
 */
export function Feed({ me }: { me: string }) {
	const [items, setItems] = useState<Activity[] | null>(null);
	const [threads, setThreads] =
		useState<Awaited<ReturnType<typeof loadThreads>>>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, retry] = useReducer((n: number) => n + 1, 0);
	const [shut, setShut] = useState<Record<string, boolean>>({});
	const timeFormat = usePref(clock);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a retry loads it again
	useEffect(() => {
		let live = true;
		setFailed(false);
		Promise.all([
			api.activity(),
			// the conversations are an extra: a failure, or the switch being off, leaves them out
			loadThreads().catch(() => null),
		]).then(
			([r, t]) => {
				if (!live) return;
				setItems(r.items);
				setThreads(t);
			},
			() => live && setFailed(true),
		);
		return () => {
			live = false;
		};
	}, [attempt]);
	if (failed) return <Failed what="Activity" retry={retry} />;
	if (!items) return <Loading />;
	const days = groupByDay(foldActivity(items));
	if (!days.length && !threads)
		return (
			<p className="m-0 px-2 py-1.5 text-[13px] text-muted-foreground">
				Nothing yet. What your agents do shows up here.
			</p>
		);
	const threadsOpen = !(shut.threads ?? false);
	return (
		<>
			{threads ? (
				<Section
					title="Agent conversations"
					icon={<Icon name="chat" size={16} strokeWidth={1.5} />}
					open={threadsOpen}
					onToggle={() => setShut((s) => ({ ...s, threads: threadsOpen }))}
				>
					<ul className="-ml-5 m-0 flex list-none flex-col gap-0.5 p-0">
						{threads.items.map((t) => (
							<li key={t.id}>
								<RowItem row={threadRow(t, threads.names, timeFormat)} />
							</li>
						))}
					</ul>
				</Section>
			) : null}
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

/**
 * The sidebar's one way into the panel: Needs you when something waits (its gold needs-you mark), else
 * Activity; lit while the panel is open, and closing it again.
 */
export function SidePanelButton({
	waiting,
	className = "",
}: {
	waiting: boolean;
	className?: string;
}) {
	const { side, show } = useSidePanel();
	return (
		<button
			type="button"
			onClick={() => show(side ? null : waiting ? "needs" : "activity")}
			aria-label={
				waiting
					? "Needs you and Activity, something needs you"
					: "Needs you and Activity"
			}
			aria-pressed={!!side}
			title="Needs you and Activity"
			// the panel gives focus back here when it closes
			data-side-toggle=""
			className={`grid size-8 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted-foreground outline-none transition-[background-color,color] duration-140 ease-finish hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 aria-pressed:bg-selected aria-pressed:text-foreground ${className}`}
		>
			{waiting ? (
				<StatusMark mark="needs-you" size={18} />
			) : (
				<Icon name="clock" size={18} strokeWidth={1.5} />
			)}
		</button>
	);
}
