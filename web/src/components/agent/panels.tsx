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
import { closeTab, type PanelSearch } from "#/lib/panels.ts";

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

/** The open panel beside the chat; the right sidebar chose it, the address keeps it. */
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
	return (
		<section
			aria-label={
				search.panel === "browser"
					? "Browser"
					: search.panel === "document"
						? "Document"
						: "Apps"
			}
			className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto border-[var(--border-quiet)] border-l"
		>
			{search.panel === "browser" ? (
				<BrowserPanel search={search} sessions={sessions} reload={reload} />
			) : search.panel === "document" && search.doc ? (
				<DocumentPanel key={search.doc} id={search.doc} />
			) : (
				<AppsPanel onClose={onClose} />
			)}
		</section>
	);
}

function BrowserPanel({
	search,
	sessions,
	reload,
}: {
	search: PanelSearch;
	sessions: Sessions;
	reload: () => void;
}) {
	const tab = search.tab;
	const session = tab ? sessions[tab] : undefined;
	if (!tab)
		return (
			<Empty icon="browser" title="No browser open in this chat yet">
				When your agent opens a page in its browser, or asks you to step in, it
				opens here as a tab.
			</Empty>
		);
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
			key={tab}
			id={tab}
			session={session}
			embedded
			onChange={reload}
		/>
	);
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
			<header className="sticky top-0 z-10 flex flex-wrap items-center gap-x-3 gap-y-2 border-[var(--border-quiet)] border-b bg-canvas px-4 py-3">
				<div className="flex min-w-0 flex-1 flex-col">
					<h2 className="m-0 truncate font-semibold text-[14px]">
						{doc.title || "A web page"}
					</h2>
					<span className="truncate text-[11.5px] text-muted-foreground">
						{documentHost(doc.url) ?? "Read by your agent"}
					</span>
				</div>
				<div className="flex flex-none items-center gap-1.5">
					<Button
						size="sm"
						variant="ghost"
						onClick={() =>
							navigator.clipboard.writeText(doc.text).then(
								() => setCopied(true),
								() => {},
							)
						}
					>
						<Icon name={copied ? "check" : "copy"} size={13} />
						{copied ? "Copied" : "Copy"}
					</Button>
					<Button size="sm" variant="ghost" onClick={download}>
						Download
					</Button>
					{original ? (
						<a
							href={original}
							target="_blank"
							rel="noopener noreferrer nofollow"
							className="flex h-[30px] items-center gap-1 rounded-full px-3 text-[12px] text-soft-foreground no-underline hover:bg-hover hover:text-foreground"
						>
							Open original
							<Icon name="arrow-right" size={12} />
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
 * The browser's tabs, in the header where a browser keeps them: one per open browser, its site
 * and who's driving, chosen with a click and closed with ×. Closing a tab only hides it here.
 */
export function BrowserTabs({
	search,
	sessions,
	onChange,
}: {
	search: PanelSearch;
	sessions: Sessions;
	onChange: (next: PanelSearch) => void;
}) {
	const tabs = search.tabs ?? [];
	return (
		<div
			role="tablist"
			aria-label="Browser tabs"
			className="flex h-full min-w-0 items-end gap-1 overflow-x-auto px-1"
		>
			{tabs.map((id) => {
				const s = sessions[id];
				const front = id === search.tab;
				const name =
					s === "gone"
						? "Not available"
						: s
							? (s.host ?? "Browser")
							: "Loading…";
				return (
					<div
						key={id}
						className={`group flex h-9 max-w-[220px] flex-none items-center gap-1.5 rounded-t-[10px] pr-1 pl-2.5 text-[12.5px] ${front ? "bg-canvas text-foreground" : "text-soft-foreground hover:bg-hover"}`}
					>
						<button
							type="button"
							role="tab"
							aria-selected={front}
							onClick={() => onChange({ ...search, panel: "browser", tab: id })}
							className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-inherit"
						>
							{s && s !== "gone" ? (
								<StatusMark
									mark={
										s.state === "closed"
											? "done"
											: s.state === "human"
												? "needs-you"
												: "working"
									}
									size={12}
									className="flex-none"
								/>
							) : (
								<Icon name="browser" size={13} className="flex-none" />
							)}
							<span className="truncate">{name}</span>
						</button>
						<button
							type="button"
							aria-label={`Close ${name}`}
							onClick={() => onChange(closeTab(search, id))}
							className="grid size-5 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent text-muted-foreground hover:bg-active hover:text-foreground"
						>
							<Icon name="cross-circle" size={13} />
						</button>
					</div>
				);
			})}
		</div>
	);
}
