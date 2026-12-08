import {
	getRouteApi,
	useMatches,
	useNavigate,
	useParams,
	useSearch,
} from "@tanstack/react-router";
import { cn } from "cn";
import {
	type ReactNode,
	type Ref,
	useCallback,
	useEffect,
	useMemo,
	useState,
} from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { AgentSettingsView } from "#/components/agent/agent-edit/agent-edit.tsx";
import { calm } from "#/components/agent/agent-text.tsx";
import {
	appActions,
	browsersUsed,
	type ChatActivity,
	type CodeSnippet,
	useChatActivity,
} from "#/components/agent/chat-activity.tsx";
import { documentHost } from "#/components/agent/document-card.tsx";
import {
	CodeViewer,
	DocumentViewer,
	type Sessions,
	useBrowserSessions,
} from "#/components/agent/panels.tsx";
import {
	ICON_BUTTON,
	NeedsYouWord,
	TeammateThreads,
	Thread,
} from "#/components/agent/teammates/teammate-threads.tsx";
import {
	chatRequests,
	type Mate,
	teammatesOf,
} from "#/components/agent/teammates/threads.ts";
import {
	BrowserPreview,
	BrowserViewer,
} from "#/components/browser/browser-viewer.tsx";
import { agentStanding } from "#/components/home/model.ts";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import { AppLogo } from "#/components/settings/apps-section.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import { isOwn } from "#/lib/agent-profile.ts";
import {
	type Agent,
	api,
	type Conversation,
	type DocumentRef,
	type MemberRequest,
} from "#/lib/api/index.ts";
import {
	type AvatarId,
	type AvatarState,
	avatarFor,
	avatarStateLabel,
} from "#/lib/avatars.ts";
import { stepLabel } from "#/lib/conversation.ts";
import {
	closeTeam,
	frontView,
	openedIds,
	openTeam,
	openView,
	type PanelSearch,
	readPanelSearch,
	setWide,
	tabKey,
	togglePanel,
	type View,
} from "#/lib/panels.ts";
import type { Source } from "#/lib/sources.ts";
import type { NewChatSearch } from "#/routes/_app/agent/index.tsx";

const appRoute = getRouteApi("/_app");

/**
 * The agent's panel beside the chat, kept in the address (lib/panels.ts): open or shut, wide or
 * not. The chat's head toggles it; the shell sizes the page around it.
 */
export function useAgentPanel(): {
	open: boolean;
	wide: boolean;
	toggle: () => void;
	setWide: (wide: boolean) => void;
} {
	const { search, write } = usePanelSearch();
	return {
		open: search.panel === "tools",
		wide: search.panel === "tools" && search.wide === true,
		toggle: () => write(togglePanel(search)),
		setWide: (wide) => write(setWide(search, wide)),
	};
}

/** The panel's state from the address, and a way to change it there. */
function usePanelSearch() {
	const search = useSearch({
		strict: false,
		select: (s) => readPanelSearch(s as Record<string, unknown>),
	});
	const navigate = useNavigate();
	const write = useCallback(
		(next: PanelSearch) =>
			void navigate({ to: ".", search: (prev) => ({ ...prev, ...next }) }),
		[navigate],
	);
	return { search, write };
}

/** A tab of the wide panel: one thing the chat produced, with something to show. */
export type WideTab = {
	key: string;
	label: string;
	kind: View["kind"];
};

/**
 * The wide panel's tabs, only for what the chat has: the agent's settings while they're open (named
 * by `agent`), its browsers (the first is "Browser"), the teammates it asked, each document it read
 * and each piece of code its replies showed.
 */
export function wideTabs(c: {
	agent?: string | null;
	browsers: { id: string; host: string | null }[];
	teammates: number;
	documents: { id: string; title: string }[];
	code: CodeSnippet[];
}): WideTab[] {
	return [
		...(c.agent ? [{ key: "a", label: c.agent, kind: "agent" as const }] : []),
		...c.browsers.map((b, i) => ({
			key: tabKey({ kind: "browser", id: b.id }),
			label: i === 0 ? "Browser" : (b.host ?? "Browser"),
			kind: "browser" as const,
		})),
		...(c.teammates
			? [{ key: "t", label: "Teammates", kind: "team" as const }]
			: []),
		...c.documents.map((d) => ({
			key: tabKey({ kind: "document", id: d.id }),
			label: d.title || "Document",
			kind: "document" as const,
		})),
		...c.code.map((s, i) => ({
			key: tabKey({ kind: "code", id: String(i) }),
			label: s.name,
			kind: "code" as const,
		})),
	];
}

/** A line of the Sources list: a document opens in the viewer; a web page in its browser, else a new tab. */
export type SourceRow = {
	key: string;
	title: string;
	/** Its site, under the title; null when the title already says it. */
	where: string | null;
	view?: View;
	href?: string;
};

const bare = (url: string) => url.replace(/\/$/, "");

// a site under a title that already says it would only repeat it
const under = (title: string, where: string) =>
	where === title ? null : where;

/** The chat's sources: the documents its agent read, then the pages its replies cited. */
export function sourceRows(
	documents: Pick<DocumentRef, "id" | "title" | "url">[],
	cited: Source[],
	browsers: { id: string; host: string | null }[],
): SourceRow[] {
	const read = new Set(documents.flatMap((d) => (d.url ? [bare(d.url)] : [])));
	return [
		...documents.map((d) => {
			const title = d.title || documentHost(d.url) || "A web page";
			return {
				key: `d:${d.id}`,
				title,
				where: under(title, documentHost(d.url) ?? "Read by your agent"),
				view: { kind: "document", id: d.id } as View,
			};
		}),
		...cited
			.filter((s) => !read.has(bare(s.url)))
			.map((s) => {
				const browser = browsers.find((b) => b.host === s.host);
				// an untitled page goes by its address, which already names its site
				const title =
					s.title ?? bare(s.url).replace(/^https?:\/\/(www\.)?/i, "");
				return {
					key: `w:${s.url}`,
					title,
					where: s.title ? under(title, s.host) : null,
					...(browser
						? { view: { kind: "browser", id: browser.id } as View }
						: { href: s.url }),
				};
			}),
	];
}

/** The open chat, from its page's loader; null on any other page. */
function useOpenChat(): Conversation | null {
	return useMatches({
		select: (ms) =>
			(
				ms.find((m) => m.routeId === "/_app/agent/$conversationId")
					?.loaderData as { conversation?: Conversation } | undefined
			)?.conversation ?? null,
	});
}

/** The documents the chat's agent read, asked for again as its steps move on. */
function useChatDocuments(chat: string | undefined, steps: number) {
	const [docs, setDocs] = useState<DocumentRef[]>([]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new step may have read a page
	useEffect(() => {
		if (!chat) return setDocs([]);
		let live = true;
		api.documents.list(chat).then(
			// the core lists the newest first; the panel numbers them as they were read
			(r) => {
				if (live) setDocs([...r.documents].reverse());
			},
			() => {},
		);
		return () => {
			live = false;
		};
	}, [chat, steps]);
	return docs;
}

/** How often the teammate threads look for answers while the panel is open. */
const ASKED_MS = 20_000;

/** The questions this chat's agent asked teammates, once it has asked any. */
function useAsked(chat: Conversation | null, asks: boolean, steps: number) {
	const [sent, setSent] = useState<MemberRequest[]>([]);
	const [tick, setTick] = useState(0);
	const reload = useCallback(() => setTick((n) => n + 1), []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new step or a sent reply reads again
	useEffect(() => {
		if (!chat || !asks) return setSent([]);
		let live = true;
		const read = () =>
			api.requests.list("sent").then(
				(r) => {
					if (live)
						setSent(
							chatRequests(r.requests, {
								agent: chat.agent?.id ?? null,
								since: chat.created_at,
							}),
						);
				},
				() => {},
			);
		void read();
		const t = setInterval(read, ASKED_MS);
		return () => {
			live = false;
			clearInterval(t);
		};
	}, [chat?.id, asks, steps, tick]);
	return { sent, reload };
}

/**
 * Whose settings the panel shows: the open chat's agent, else the one a new chat is `with`, else the
 * viewer's own. Null when there's none to show.
 */
export function panelAgentId(
	chat: Pick<Conversation, "agent"> | null,
	withId: string | undefined,
	agents: Agent[],
	viewer: string,
): string | null {
	const pick = chat ? chat.agent?.id : withId;
	return pick ?? agents.find((a) => isOwn(a, viewer))?.id ?? null;
}

/** The agent this panel is about, as its row at the top shows it. */
export type PanelAgent = {
	id: string;
	/** The agent from the app's list; null for one the viewer can't use. */
	agent: Agent | null;
	/** Its name from the chat, for one not in the app's list. */
	name: string | null;
	state: AvatarState;
	/** How it stands in words, as the sidebar says it (agentStanding). */
	label: string;
};

/** The panel's name for its agent: from the app's list, else the chat's. */
export const panelAgentName = (about: PanelAgent) =>
	about.agent?.name ?? about.name ?? "Agent";

/**
 * The top of the panel: the agent's character, name and state, and a settings button that widens
 * the panel onto its settings.
 */
export function AgentRow({
	about,
	onSettings,
}: {
	about: PanelAgent;
	onSettings: () => void;
}) {
	const name = panelAgentName(about);
	return (
		<div className="flex h-11 flex-none items-center gap-2.5 px-2">
			<AgentAvatar
				character={avatarFor(about.agent ?? { id: about.id })}
				state={about.state}
				size={28}
			/>
			<span className="flex min-w-0 flex-1 items-baseline gap-2">
				<span className="truncate font-medium text-[14px] text-foreground">
					{name}
				</span>
				<span className="flex-none text-[12px] text-muted-foreground">
					{about.label}
				</span>
			</span>
			<button
				type="button"
				onClick={onSettings}
				aria-label={`${name} settings`}
				title="Settings"
				className={ICON_BUTTON}
			>
				<Icon name="settings" size={16} strokeWidth={1.5} />
			</button>
		</div>
	);
}

type SectionId = "browser" | "apps" | "team" | "sources" | "steps";

/** A titled part of the panel that opens and shuts, with its content indented under its title. */
export function Section({
	title,
	icon,
	open,
	onToggle,
	dot,
	action,
	children,
}: {
	title: string;
	icon: ReactNode;
	open: boolean;
	onToggle: () => void;
	dot?: ReactNode;
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div>
			<div className="flex items-center gap-0.5">
				<button
					type="button"
					onClick={onToggle}
					aria-expanded={open}
					className="flex h-9 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-[10px] g2 border-0 bg-transparent px-2 text-left font-medium text-[14px] text-foreground transition-[background-color] duration-140 ease-finish hover:bg-state-hover"
				>
					<span aria-hidden="true" className="flex-none text-muted-foreground">
						{icon}
					</span>
					{title}
					{dot}
					<Icon
						name="chevron-right"
						size={14}
						strokeWidth={1.5}
						aria-hidden="true"
						className={cn(
							"ml-auto flex-none text-muted-foreground transition-transform duration-160 ease-finish",
							open && "rotate-90",
						)}
					/>
				</button>
				{action}
			</div>
			{open ? (
				<div className="animate-in fade-in-0 slide-in-from-top-1 pt-1 pb-2.5 pl-7 duration-120 ease-finish">
					{children}
				</div>
			) : null}
		</div>
	);
}

/** What an empty section says: one quiet line. */
function Quiet({ children }: { children: ReactNode }) {
	return (
		<p className="m-0 px-2 py-1.5 text-[13px] text-muted-foreground">
			{children}
		</p>
	);
}

/** How many steps show before "Show all": the panel stays a glance. */
const STEPS_SHOWN = 6;

/**
 * Takes the chat to a step's place (its run line or its ask carries `data-steps`), flashes it and
 * moves focus there, so a keyboard or screen reader lands where the step is.
 * ponytail: finds the chat by a DOM attribute, since the panel and the chat share no ref.
 */
export function showStep(key: string) {
	const at = document.querySelector<HTMLElement>(`[data-steps~="${key}"]`);
	if (!at) return;
	at.scrollIntoView({ block: "center", behavior: calm() ? "auto" : "smooth" });
	const target = at.hasAttribute("tabindex")
		? at
		: at.querySelector<HTMLElement>("button, [tabindex]");
	target?.focus({ preventScroll: true });
	at.dataset.flash = "";
	setTimeout(() => delete at.dataset.flash, 900);
}

/**
 * The steps as a timeline: a dot each, a line joining them, the latest bright. With `onPick`, each
 * step is a button (the panel's, to find it in the chat).
 */
export function Steps({
	steps,
	onPick,
}: {
	steps: ChatActivity["steps"];
	onPick?: (key: string) => void;
}) {
	const [all, setAll] = useState(false);
	const shown = all ? steps : steps.slice(-STEPS_SHOWN);
	const hidden = steps.length - shown.length;
	return (
		<>
			{hidden > 0 ? (
				<button
					type="button"
					onClick={() => setAll(true)}
					className="mb-1 ml-2 cursor-pointer border-0 bg-transparent p-0 text-[12px] text-muted-foreground tabular-nums hover:text-foreground"
				>
					Show {hidden} earlier
				</button>
			) : null}
			<ol className="m-0 list-none pt-1 pr-0 pb-0 pl-2">
				{shown.map((s, i) => {
					const last = i === shown.length - 1;
					const going = s.status === "requested" || s.status === "running";
					const label = going ? (
						<Shimmer>{stepLabel(s)}</Shimmer>
					) : (
						stepLabel(s)
					);
					return (
						<li
							key={s.key}
							className={cn(
								"relative pb-3 pl-5 text-[13px] leading-[1.45]",
								last ? "text-foreground" : "text-dim-foreground",
							)}
						>
							<span
								aria-hidden="true"
								className={cn(
									"absolute top-1.5 left-0 size-[7px] rounded-full",
									last ? "bg-foreground" : "bg-border-strong",
								)}
							/>
							{last ? null : (
								<span
									aria-hidden="true"
									className="-bottom-1.5 absolute top-4 left-[3px] border-branch border-l"
								/>
							)}
							{onPick ? (
								<button
									type="button"
									onClick={() => onPick(s.key)}
									className="-mx-1 -my-0.5 cursor-pointer rounded-[6px] border-0 bg-transparent px-1 py-0.5 text-left text-inherit outline-none transition-[color] duration-140 ease-finish hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
								>
									{label}
								</button>
							) : (
								label
							)}
						</li>
					);
				})}
			</ol>
		</>
	);
}

/** An app's name from its slug when the org's list doesn't have it: `google_drive` is "Google drive". */
const slugName = (slug: string) => {
	const words = slug.replaceAll("_", " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Names for the apps' slugs, from the org's apps, asked for once there are apps to name. */
function useAppNames(any: boolean) {
	const [names, setNames] = useState<Record<string, string>>({});
	useEffect(() => {
		if (!any) return;
		api.tools.apps().then(
			(p) =>
				setNames(Object.fromEntries(p.enabled.map((a) => [a.slug, a.name]))),
			() => {},
		);
	}, [any]);
	return names;
}

const PILL =
	"flex h-[34px] flex-none cursor-pointer items-center gap-2 whitespace-nowrap rounded-full g2 border-0 px-3 font-semibold text-[13px] transition-[background-color,color] duration-140 ease-finish";

const TAB_ICON = {
	agent: "settings",
	browser: "globe",
	team: "users",
	document: "file",
	code: "code",
} as const satisfies Record<string, IconName>;

/**
 * The agent's tools beside the chat (ORY-234). At its normal width: the chat's browser, the apps
 * it used, the teammates it asked, its sources and its steps, each a section that opens and shuts.
 * Wide: a viewer with a tab for each thing the chat produced. It reads the open chat's activity
 * itself; the shell places it and gives it its width.
 */
export function ToolsPanel({
	wide,
	onWide,
	onClose,
}: {
	wide: boolean;
	onWide: (open: boolean) => void;
	onClose: () => void;
}) {
	const activity = useChatActivity();
	const chat = useOpenChat();
	const chatId = useParams({ strict: false, select: (p) => p.conversationId });
	const { agents, asking, me, pending, chats } = appRoute.useLoaderData();
	const { search, write } = usePanelSearch();
	const steps = activity?.steps ?? [];
	const withId = useSearch({
		strict: false,
		select: (s) => (s as NewChatSearch).with,
	});
	const aboutId = panelAgentId(chat, withId, agents, me.person.id);
	const aboutAgent = agents.find((a) => a.id === aboutId) ?? null;
	// in the sidebar's own words, so the two never disagree about the same moment
	const standing = aboutAgent
		? agentStanding(aboutAgent, { viewer: me.person.id, pending, chats })
		: { state: "idle" as const, label: avatarStateLabel.idle };
	const about: PanelAgent | null = aboutId
		? {
				id: aboutId,
				agent: aboutAgent,
				name: chat?.agent?.id === aboutId ? chat.agent.name : null,
				...standing,
			}
		: null;

	const ours: AvatarId = avatarFor(
		agents.find((a) => a.id === chat?.agent?.id) ?? {
			id: chat?.agent?.id ?? chatId ?? "agent",
		},
	);
	const documents = useChatDocuments(chatId, steps.length);
	const asked = useAsked(
		chat,
		steps.some((s) => s.tool === "ask_member"),
		steps.length,
	);
	const mates: Mate[] = useMemo(
		() => teammatesOf(asked.sent, asking),
		[asked.sent, asking],
	);
	const browserIds = [
		...new Set([...browsersUsed(steps), ...openedIds(search, "browser")]),
	];
	const { sessions, reload } = useBrowserSessions(browserIds);
	const browsers = seen(browserIds, sessions);
	// documents opened from a chat card before the list names them still get their tab
	const docs = [
		...documents,
		...openedIds(search, "document")
			.filter((id) => !documents.some((d) => d.id === id))
			.map((id) => ({ id, title: "Document", url: null })),
	];
	const code = activity?.code ?? [];
	const tabs = wideTabs({
		// the agent's settings have a tab only while they're open
		agent: about && search.view === "a" ? panelAgentName(about) : null,
		browsers,
		teammates: mates.length,
		documents: docs,
		code,
	});
	const needsYou = mates.some((m) => m.waiting);
	const view = (v: View) => write(openView(search, v));
	const team = (
		<TeammateThreads
			mates={mates}
			current={search.mate}
			ours={ours}
			agents={agents}
			wide={wide}
			onPick={(mate) => write({ ...search, mate })}
			onBack={() => write(closeTeam(search))}
			onExpand={() => write(openView(search, { kind: "team" }))}
			onSent={asked.reload}
		/>
	);
	const settings = about ? (
		<AgentSettingsView
			key={about.id}
			id={about.id}
			name={panelAgentName(about)}
			state={about.state}
			me={me}
			onDone={() => onWide(false)}
		/>
	) : null;

	let body: ReactNode;
	if (wide) {
		const front =
			tabs.find((t) => t.key === search.view) ??
			(tabs[0] as WideTab | undefined);
		body = (
			<>
				<div className="mb-2 flex flex-none items-center gap-2">
					<PillTabs
						label="Open views"
						tabs={tabs.map((t) => ({
							key: t.key,
							label: t.label,
							icon: TAB_ICON[t.kind],
						}))}
						on={front?.key}
						onPick={(key) => write({ ...search, view: key })}
					/>
					<button
						type="button"
						onClick={() => onWide(false)}
						aria-label="Collapse"
						title="Collapse"
						className={ICON_BUTTON}
					>
						<Icon name="minimize" size={16} strokeWidth={1.5} />
					</button>
				</div>
				<div className="flex min-h-0 flex-1 flex-col">
					<Viewer
						tab={front ?? null}
						sessions={sessions}
						reload={reload}
						code={code}
						team={team}
						settings={settings}
					/>
				</div>
			</>
		);
	} else if (search.view === "t") {
		body = team;
	} else {
		body = (
			<NormalSections
				about={about}
				activity={activity}
				browsers={browsers}
				sessions={sessions}
				reload={reload}
				mates={mates}
				ours={ours}
				agents={agents}
				needsYou={needsYou}
				sources={sourceRows(docs, activity?.sources ?? [], browsers)}
				onView={view}
				onTeam={() => write(openTeam(search))}
				onSettings={() => view({ kind: "agent" })}
			/>
		);
	}

	return (
		<PanelFrame
			label={`${chat?.agent?.name ?? "Your agent"} tools`}
			onClose={onClose}
		>
			{body}
		</PanelFrame>
	);
}

/**
 * The right panel's pill tabs: the wide viewer's open views, and the side panel's Needs you and
 * Activity. A tab may carry a count.
 */
export function PillTabs<K extends string>({
	label,
	tabs,
	on,
	onPick,
	fill = false,
}: {
	label: string;
	tabs: { key: K; label: string; icon?: IconName; count?: ReactNode }[];
	on: K | undefined;
	onPick: (key: K) => void;
	/** A fixed set (the side panel's toggle): the pills share the row evenly, leaving no gap. */
	fill?: boolean;
}) {
	return (
		<div
			role="tablist"
			aria-label={label}
			className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto rounded-full g2 bg-state-hover p-[3px]"
		>
			{tabs.map((t) => {
				const selected = t.key === on;
				return (
					<button
						key={t.key}
						type="button"
						role="tab"
						aria-selected={selected}
						onClick={() => onPick(t.key)}
						className={cn(
							PILL,
							fill && "flex-1 justify-center",
							selected
								? "bg-glass-on text-foreground"
								: "bg-transparent text-muted-foreground hover:bg-state-hover",
						)}
					>
						{t.icon ? <Icon name={t.icon} size={16} strokeWidth={1.5} /> : null}
						<span className="max-w-[180px] truncate">{t.label}</span>
						{t.count}
					</button>
				);
			})}
		</div>
	);
}

/** The right panel's frame, for the agent's tools and for Activity: its edge, its scroll, Escape. */
export function PanelFrame({
	ref,
	label,
	onClose,
	children,
}: {
	ref?: Ref<HTMLElement>;
	label: string;
	onClose: () => void;
	children: ReactNode;
}) {
	return (
		<aside
			ref={ref}
			aria-label={label}
			onKeyDown={(e) => {
				if (e.key === "Escape") onClose();
			}}
			className="surface-panel box-border flex h-full min-h-0 w-full flex-col gap-1.5 overflow-y-auto px-3.5 py-5"
		>
			{children}
		</aside>
	);
}

/** The browsers that are the viewer's to see, with their site once known. */
function seen(
	ids: string[],
	sessions: Sessions,
): { id: string; host: string | null }[] {
	return ids.flatMap((id) => {
		const s = sessions[id];
		return s === "gone" ? [] : [{ id, host: s?.host ?? null }];
	});
}

/** The wide panel's viewer for the tab in front. */
function Viewer({
	tab,
	sessions,
	reload,
	code,
	team,
	settings,
}: {
	tab: WideTab | null;
	sessions: Sessions;
	reload: () => void;
	code: CodeSnippet[];
	team: ReactNode;
	settings: ReactNode;
}) {
	const v = tab ? frontView({ view: tab.key }) : null;
	if (!v)
		return (
			<Quiet>
				What your agent opens, reads and writes in this chat shows up here.
			</Quiet>
		);
	if (v.kind === "team") return team;
	if (v.kind === "agent") return settings;
	if (v.kind === "document") return <DocumentViewer key={v.id} id={v.id} />;
	if (v.kind === "code") {
		const snippet = code[Number(v.id)];
		return snippet ? <CodeViewer snippet={snippet} /> : null;
	}
	const s = sessions[v.id];
	if (!s || s === "gone")
		return (
			<Quiet>
				<Shimmer>Opening the browser…</Shimmer>
			</Quiet>
		);
	return <BrowserViewer key={v.id} id={v.id} session={s} onChange={reload} />;
}

/**
 * The panel at its normal width: the agent's row, then five sections that say so in a quiet line
 * when empty.
 */
/** Who the panel's empty lines speak of: a team bot by its name, your own agent as "Your agent". */
export const panelSubject = (about: PanelAgent | null) =>
	about?.agent?.kind === "team" ? about.agent.name : "Your agent";

function NormalSections({
	about,
	activity,
	browsers,
	sessions,
	reload,
	mates,
	ours,
	agents,
	needsYou,
	sources,
	onView,
	onTeam,
	onSettings,
}: {
	about: PanelAgent | null;
	activity: ChatActivity | null;
	browsers: { id: string; host: string | null }[];
	sessions: Sessions;
	reload: () => void;
	mates: Mate[];
	ours: AvatarId;
	agents: { id: string; avatar?: string | null }[];
	needsYou: boolean;
	sources: SourceRow[];
	onView: (v: View) => void;
	onTeam: () => void;
	onSettings: () => void;
}) {
	const who = panelSubject(about);
	const [open, setOpen] = useState<Record<SectionId, boolean>>({
		browser: true,
		apps: true,
		team: true,
		sources: true,
		steps: true,
	});
	const toggle = (id: SectionId) => () =>
		setOpen((o) => ({ ...o, [id]: !o[id] }));
	const steps = activity?.steps ?? [];
	const apps = appActions(steps);
	const names = useAppNames(apps.length > 0);
	const latest = browsers.at(-1);
	const session = latest ? sessions[latest.id] : undefined;
	const icon = { size: 18, strokeWidth: 1.5 };
	return (
		<>
			{about ? <AgentRow about={about} onSettings={onSettings} /> : null}
			<Section
				title="Browser"
				icon={<Icon name="globe" {...icon} />}
				open={open.browser}
				onToggle={toggle("browser")}
				action={
					latest ? (
						<button
							type="button"
							onClick={() => onView({ kind: "browser", id: latest.id })}
							aria-label="Expand the browser"
							title="Expand the browser"
							className={ICON_BUTTON}
						>
							<Icon name="maximize" size={16} strokeWidth={1.5} />
						</button>
					) : null
				}
			>
				{latest && session && session !== "gone" ? (
					<BrowserPreview id={latest.id} session={session} onChange={reload} />
				) : latest ? (
					<Quiet>
						<Shimmer>Opening the browser…</Shimmer>
					</Quiet>
				) : (
					<Quiet>{who} hasn't opened a browser in this chat.</Quiet>
				)}
			</Section>
			<Section
				title="Connected apps"
				icon={<Icon name="apps" {...icon} />}
				open={open.apps}
				onToggle={toggle("apps")}
			>
				{apps.length ? (
					<ul className="m-0 list-none p-0">
						{apps.map((a) => (
							<li
								key={a.slug}
								className="flex items-center gap-3 rounded-[10px] p-2"
							>
								<span className="grid w-5 flex-none place-items-center">
									<AppLogo
										slug={a.slug}
										name={names[a.slug] ?? slugName(a.slug)}
										size={20}
									/>
								</span>
								<span className="flex min-w-0 flex-col leading-[1.35]">
									<span className="truncate font-medium text-[13px] text-foreground">
										{names[a.slug] ?? slugName(a.slug)}
									</span>
									<span className="truncate text-[12px] text-muted-foreground tabular-nums">
										{a.calls > 1 ? `${a.did} · ${a.calls} calls` : a.did}
									</span>
								</span>
							</li>
						))}
					</ul>
				) : (
					<Quiet>No apps used in this chat yet.</Quiet>
				)}
			</Section>
			<Section
				title="Teammates"
				icon={<Icon name="users" {...icon} />}
				open={open.team}
				onToggle={toggle("team")}
				dot={needsYou ? <NeedsYouWord /> : null}
				action={
					mates.length ? (
						<button
							type="button"
							onClick={onTeam}
							aria-label="Open teammate chats"
							title="Open as chat"
							className={ICON_BUTTON}
						>
							<Icon name="chat" size={16} strokeWidth={1.5} />
						</button>
					) : null
				}
			>
				{mates.length ? (
					<div className="-ml-2 flex flex-col">
						{mates.map((m) => (
							<div key={m.id} className="p-2">
								<Thread
									mate={{ ...m, lines: m.lines.slice(-4) }}
									ours={ours}
									agents={agents}
									compact
								/>
							</div>
						))}
					</div>
				) : (
					<Quiet>{who} hasn't asked a teammate anything here.</Quiet>
				)}
			</Section>
			<Section
				title="Sources"
				icon={<Icon name="list" {...icon} />}
				open={open.sources}
				onToggle={toggle("sources")}
			>
				{sources.length ? (
					<ol className="m-0 list-none p-0">
						{sources.map((s, i) => {
							const inner = (
								<>
									<span className="w-3.5 flex-none text-[12px] text-faint-foreground tabular-nums">
										{i + 1}
									</span>
									<span className="flex min-w-0 flex-col leading-[1.35]">
										<span className="truncate text-[13px] text-soft-foreground">
											{s.title}
										</span>
										{s.where ? (
											<span className="truncate text-[12px] text-muted-foreground">
												{s.where}
											</span>
										) : null}
									</span>
								</>
							);
							const row =
								"flex w-full items-baseline gap-2.5 rounded-[10px] px-2 py-[7px] text-left no-underline transition-[background-color] duration-140 ease-finish hover:bg-state-hover";
							return (
								<li key={s.key}>
									{s.view ? (
										<button
											type="button"
											onClick={() => s.view && onView(s.view)}
											className={cn(
												row,
												"cursor-pointer border-0 bg-transparent",
											)}
										>
											{inner}
										</button>
									) : (
										<a
											href={s.href}
											target="_blank"
											rel="noopener noreferrer nofollow"
											className={row}
										>
											{inner}
										</a>
									)}
								</li>
							);
						})}
					</ol>
				) : (
					<Quiet>Pages your agent reads or cites show up here.</Quiet>
				)}
			</Section>
			<Section
				title="Steps"
				icon={<Icon name="route" {...icon} />}
				open={open.steps}
				onToggle={toggle("steps")}
			>
				{steps.length ? (
					<Steps steps={steps} onPick={showStep} />
				) : (
					<Quiet>What your agent does here shows up as it works.</Quiet>
				)}
			</Section>
		</>
	);
}
