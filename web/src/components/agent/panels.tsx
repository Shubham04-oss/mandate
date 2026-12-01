import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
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
			aria-label={search.panel === "browser" ? "Browser" : "Apps"}
			className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto border-[var(--border-quiet)] border-l"
		>
			{search.panel === "browser" ? (
				<BrowserPanel search={search} sessions={sessions} reload={reload} />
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
