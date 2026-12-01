import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { documentHost } from "#/components/agent/document-card.tsx";
import { BrowserPage } from "#/components/browser/browser-page.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { AppLogo } from "#/components/settings/apps-section.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import {
	ApiError,
	api,
	type BrowserSession,
	type DocumentFull,
	type ToolApp,
} from "#/lib/api/index.ts";
import {
	closeAll,
	closeTab,
	frontTab,
	type PanelSearch,
	parseTab,
} from "#/lib/panels.ts";

/** How often open tabs check whether the agent closed or handed over their browser. */
const REFRESH_MS = 10_000;

/** Each open tab's browser session, read again every few seconds; null until the first answer. */
export type Sessions = Record<string, BrowserSession | "gone" | null>;

export function useBrowserSessions(ids: string[]): {
	sessions: Sessions;
	reload: () => void;
} {
	const [sessions, setSessions] = useState<Sessions>({});
	const key = ids.join(",");
	const live = useRef(true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the ids are read through their key
	const reload = useCallback(() => {
		for (const id of ids)
			api.browser.get(id).then(
				(s) => {
					if (live.current) setSessions((all) => ({ ...all, [id]: s }));
				},
				// 404: someone else's, or the link is wrong; anything else is tried again later
				(e) => {
					if (live.current && e instanceof ApiError && e.status === 404)
						setSessions((all) => ({ ...all, [id]: "gone" }));
				},
			);
	}, [key]);
	useEffect(() => {
		live.current = true;
		reload();
		const t = setInterval(reload, REFRESH_MS);
		return () => {
			live.current = false;
			clearInterval(t);
		};
	}, [reload]);
	return { sessions, reload };
}

/** The open panel beside the chat; the right sidebar or a card chose it, the address keeps it. */
export function AgentPanel({
	search,
	sessions,
	reload,
	onClose,
}: {
	search: PanelSearch;
	sessions: Sessions;
	reload: () => void;
	onClose: () => void;
}) {
	const front = frontTab(search);
	return (
		<section
			aria-label={search.panel === "browser" ? "Tabs" : "Apps"}
			className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto border-[var(--border-quiet)] border-l"
		>
			{search.panel !== "browser" ? (
				<AppsPanel onClose={onClose} />
			) : !front ? (
				<Empty icon="browser" title="Nothing open beside the chat">
					Your agent's browser and the pages it reads open here as tabs.
				</Empty>
			) : front.kind === "document" ? (
				<DocumentPanel key={front.id} id={front.id} />
			) : (
				<BrowserPanel id={front.id} sessions={sessions} reload={reload} />
			)}
		</section>
	);
}

function BrowserPanel({
	id,
	sessions,
	reload,
}: {
	id: string;
	sessions: Sessions;
	reload: () => void;
}) {
	const session = sessions[id];
	if (session === "gone")
		return (
			<Empty icon="browser" title="This browser isn't yours to see">
				It was opened for someone else, or the link is wrong. Close its tab
				above.
			</Empty>
		);
	if (!session)
		return (
			<p className="m-0 p-4 text-[13px] text-muted-foreground">
				<Shimmer>Opening the browser…</Shimmer>
			</p>
		);
	return (
		<BrowserPage
			key={id}
			id={id}
			session={session}
			embedded
			onChange={reload}
		/>
	);
}

/**
 * Titles of documents already opened, so their tabs are named without fetching each page again.
 * ponytail: kept for the page's life only; a tab restored from the address names itself once its
 * document loads in front.
 */
const titles = new Map<string, string>();
const titleListeners = new Set<() => void>();
function rememberTitle(id: string, title: string) {
	titles.set(id, title);
	for (const fn of titleListeners) fn();
}
function useTitles() {
	const [, bump] = useState(0);
	useEffect(() => {
		const fn = () => bump((n) => n + 1);
		titleListeners.add(fn);
		return () => {
			titleListeners.delete(fn);
		};
	}, []);
	return titles;
}

/** A file name from a document's title: safe characters only, never empty. */
export function documentFileName(title: string): string {
	const base = title
		.replace(/[^\p{L}\p{N} ._-]+/gu, " ")
		.trim()
		.replace(/\s+/g, " ")
		.slice(0, 80);
	return `${base || "document"}.txt`;
}

/** An address that may open in a new tab: a web page's, never a script or another scheme. */
const webUrl = (url: string | null) =>
	url && /^https?:\/\//i.test(url) ? url : null;

/**
 * A page the agent read, beside the chat: its title and site, Copy, Download and Open original,
 * then its text. The text is a page's, so it shows as plain text only: no markup is read, no link
 * or picture in it loads anything.
 */
function DocumentPanel({ id }: { id: string }) {
	const [doc, setDoc] = useState<DocumentFull | "gone" | "failed" | null>(null);
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		let live = true;
		api.documents.get(id).then(
			(d) => {
				rememberTitle(id, d.title || "A web page");
				if (live) setDoc(d);
			},
			(e) => {
				if (live)
					setDoc(e instanceof ApiError && e.status === 404 ? "gone" : "failed");
			},
		);
		return () => {
			live = false;
		};
	}, [id]);
	useEffect(() => {
		if (!copied) return;
		const t = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(t);
	}, [copied]);
	if (doc === null)
		return (
			<p className="m-0 p-4 text-[13px] text-muted-foreground">
				<Shimmer>Opening the document…</Shimmer>
			</p>
		);
	if (doc === "gone")
		return (
			<Empty icon="browser" title="This document isn't yours to see">
				It was read in someone else's chat, or the link is wrong.
			</Empty>
		);
	if (doc === "failed")
		return (
			<Empty icon="browser" title="The document couldn't be opened">
				Try again in a moment.
			</Empty>
		);
	const original = webUrl(doc.url);
	const download = () => {
		const href = URL.createObjectURL(
			new Blob([doc.text], { type: "text/plain;charset=utf-8" }),
		);
		const a = document.createElement("a");
		a.href = href;
		a.download = documentFileName(doc.title);
		a.click();
		URL.revokeObjectURL(href);
	};
	return (
		<div className="flex min-h-0 flex-col">
			<header className="sticky top-0 z-10 flex items-center gap-3 border-[var(--border-quiet)] border-b bg-canvas px-4 py-2.5">
				<div className="flex min-w-0 flex-1 flex-col">
					<h2 className="m-0 truncate font-semibold text-[13px]">
						{doc.title || "A web page"}
					</h2>
					<span className="truncate text-[12px] text-muted-foreground">
						{documentHost(doc.url) ?? "Read by your agent"}
					</span>
				</div>
				<div className="flex flex-none items-center gap-0.5">
					<ToolbarButton
						label={copied ? "Copied" : "Copy text"}
						icon={copied ? "check" : "copy"}
						onClick={() =>
							navigator.clipboard.writeText(doc.text).then(
								() => setCopied(true),
								() => {},
							)
						}
					/>
					<ToolbarButton
						label="Download as text"
						icon="arrow-right"
						iconClass="rotate-90"
						onClick={download}
					/>
					{original ? (
						<a
							href={original}
							target="_blank"
							rel="noopener noreferrer nofollow"
							aria-label="Open the original page"
							title="Open the original page"
							className="grid size-8 place-items-center rounded-full text-muted-foreground no-underline transition-colors duration-150 hover:bg-hover hover:text-foreground"
						>
							<Icon name="link" size={15} />
						</a>
					) : null}
					<output className="sr-only">
						{copied ? "Copied to clipboard" : ""}
					</output>
				</div>
			</header>
			{/* plain text on purpose: a page's own markup, links and pictures never run here */}
			<div className="whitespace-pre-wrap px-5 py-4 text-[14px] text-foreground leading-[1.7] [overflow-wrap:anywhere]">
				<div className="max-w-[68ch]">{doc.text}</div>
			</div>
		</div>
	);
}

/** A quiet icon button for a panel's toolbar; its words show on hover and to screen readers. */
function ToolbarButton({
	label,
	icon,
	iconClass,
	onClick,
}: {
	label: string;
	icon: "copy" | "check" | "arrow-right";
	iconClass?: string;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			aria-label={label}
			title={label}
			onClick={onClick}
			className="grid size-8 cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground"
		>
			<Icon name={icon} size={15} className={iconClass} />
		</button>
	);
}

/**
 * The apps your organization turned on, and yours to connect, at a glance; adding more apps and
 * their rules stay in Settings → Tools.
 */
function AppsPanel({ onClose }: { onClose: () => void }) {
	const navigate = useNavigate();
	const [apps, setApps] = useState<ToolApp[] | "off" | "failed" | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	useEffect(() => {
		api.tools.apps().then(
			(p) => setApps(p.enabled),
			// 503 `unavailable`: Composio isn't set up on the core
			(e) =>
				setApps(e instanceof ApiError && e.status === 503 ? "off" : "failed"),
		);
	}, []);
	const settings = () => {
		onClose();
		void navigate({ to: ".", search: (s) => ({ ...s, settings: "tools" }) });
	};
	// Composio's page; it sends the browser back to Settings → Tools, which confirms the link
	const connect = async (slug: string) => {
		setBusy(slug);
		setProblem(null);
		try {
			const { redirect_url } = await api.tools.connect(slug);
			window.location.assign(redirect_url);
		} catch (e) {
			setBusy(null);
			setProblem(
				e instanceof ApiError
					? e.message
					: "That didn't go through. Try again.",
			);
		}
	};
	return (
		<div className="flex flex-col gap-4 p-4">
			<header className="flex items-center gap-2">
				{/* the header above already names the panel */}
				<h2 className="sr-only">Apps</h2>
				<span className="flex-1 text-[12.5px] text-muted-foreground">
					What your agent can use for you
				</span>
				<Button size="sm" variant="outline" onClick={settings}>
					<Icon name="settings" size={14} />
					Manage apps
				</Button>
			</header>
			{apps === null ? (
				<p className="m-0 text-[13px] text-muted-foreground">Loading…</p>
			) : apps === "off" ? (
				<p className="m-0 text-[13px] text-muted-foreground">
					Apps aren't set up on this workspace yet.
				</p>
			) : apps === "failed" ? (
				<p className="m-0 text-[13px] text-muted-foreground">
					Apps couldn't be loaded. Try again in a moment.
				</p>
			) : apps.length === 0 ? (
				<Empty icon="link" title="No apps yet">
					Turn on Gmail, Slack, GitHub and others in Settings → Tools, and your
					agent can use them with your access.
				</Empty>
			) : (
				<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
					{apps.map((app) => {
						const connected = app.state?.connected;
						// a shared app is connected once, by an admin, for everyone
						const yours = app.state?.mode === "member";
						return (
							<li
								key={app.slug}
								className="flex items-center gap-3 rounded-row px-2 py-2 hover:bg-hover"
							>
								<AppLogo slug={app.slug} name={app.name} size={32} />
								<span className="flex min-w-0 flex-1 flex-col">
									<span className="truncate font-semibold text-[13px]">
										{app.name}
									</span>
									<span className="truncate text-[11.5px] text-muted-foreground">
										{connected
											? "Connected"
											: yours
												? "Connect it to let your agent use it"
												: "An admin connects it for everyone"}
									</span>
								</span>
								{connected ? (
									<StatusMark mark="done" label="Connected" size={15} />
								) : yours ? (
									<Button
										size="sm"
										disabled={busy !== null}
										onClick={() => connect(app.slug)}
									>
										Connect
									</Button>
								) : null}
							</li>
						);
					})}
				</ul>
			)}
			{problem ? (
				<p role="alert" className="m-0 text-[12px] text-danger-foreground">
					{problem}
				</p>
			) : null}
			<button
				type="button"
				onClick={settings}
				className="flex w-fit cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-[12.5px] text-soft-foreground hover:text-foreground"
			>
				Connect more apps
				<Icon name="chevron-right" size={13} />
			</button>
		</div>
	);
}

function Empty({
	icon,
	title,
	children,
}: {
	icon: "browser" | "link";
	title: string;
	children: React.ReactNode;
}) {
	return (
		<div className="grid flex-1 place-items-center p-6 text-center">
			<div className="flex max-w-xs flex-col items-center gap-2">
				<span className="grid size-10 place-items-center rounded-full bg-raised text-muted-foreground">
					<Icon name={icon} size={18} />
				</span>
				<h3 className="m-0 font-semibold text-[14px]">{title}</h3>
				<p className="m-0 text-[12.5px] text-muted-foreground leading-normal">
					{children}
				</p>
			</div>
		</div>
	);
}

/**
 * The tabs beside the chat, in the header where a browser keeps them: the agent's browsers and the
 * pages it read, each chosen with a click and closed with ×, and one × at the end that closes them
 * all. Closing a tab only takes it off the strip; nothing the agent has is stopped.
 */
export function PanelTabs({
	search,
	sessions,
	onChange,
}: {
	search: PanelSearch;
	sessions: Sessions;
	onChange: (next: PanelSearch) => void;
}) {
	const named = useTitles();
	const keys = search.tabs ?? [];
	return (
		<div className="flex h-full min-w-0 flex-1 items-end gap-1">
			<div
				role="tablist"
				aria-label="Tabs beside the chat"
				className="flex h-full min-w-0 items-end gap-1 overflow-x-auto px-1"
			>
				{keys.map((key) => {
					const tab = parseTab(key);
					if (!tab) return null;
					const front = key === search.tab;
					const s = tab.kind === "browser" ? sessions[tab.id] : undefined;
					const name =
						tab.kind === "document"
							? (named.get(tab.id) ?? "Document")
							: s === "gone"
								? "Not available"
								: s
									? (s.host ?? "Browser")
									: "Browser";
					return (
						<div
							key={key}
							className={`flex h-9 w-[180px] min-w-[120px] flex-shrink items-center gap-2 rounded-t-[10px] pr-1 pl-3 text-[13px] transition-colors duration-150 ${front ? "bg-canvas text-foreground" : "text-muted-foreground hover:bg-hover hover:text-soft-foreground"}`}
						>
							<button
								type="button"
								role="tab"
								aria-selected={front}
								title={name}
								onClick={() =>
									onChange({ ...search, panel: "browser", tab: key })
								}
								className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-inherit"
							>
								{tab.kind === "browser" &&
								s &&
								s !== "gone" &&
								s.state !== "closed" ? (
									<StatusMark
										mark={s.state === "human" ? "needs-you" : "working"}
										size={13}
										className="flex-none"
									/>
								) : (
									<Icon
										name={tab.kind === "document" ? "copy" : "browser"}
										size={14}
										className="flex-none"
									/>
								)}
								<span className="truncate">{name}</span>
							</button>
							<button
								type="button"
								aria-label={`Close ${name}`}
								title="Close tab"
								onClick={() => onChange(closeTab(search, key))}
								className="grid size-6 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted-foreground transition-colors duration-150 hover:bg-active hover:text-foreground"
							>
								<Icon name="close" size={13} />
							</button>
						</div>
					);
				})}
			</div>
			<button
				type="button"
				aria-label="Close all tabs"
				title="Close all tabs"
				onClick={() => onChange(closeAll(search))}
				className="mb-1.5 grid size-7 flex-none cursor-pointer place-items-center self-end rounded-full border-0 bg-transparent text-muted-foreground transition-colors duration-150 hover:bg-hover hover:text-foreground"
			>
				<Icon name="close" size={14} />
			</button>
		</div>
	);
}
