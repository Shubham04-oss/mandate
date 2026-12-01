import { getRouteApi, Link, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import { useOwnAgentName } from "#/lib/agent-name.ts";
import { ApiError, api, type BrowserSession } from "#/lib/api/index.ts";
import { timeLeft } from "#/lib/approvals.ts";
import { LiveView } from "./live-view.tsx";

/** How often the page checks whether the agent closed the browser or handed it over. */
const REFRESH_MS = 10_000;

const appRoute = getRouteApi("/_app");

/**
 * How long to wait before reconnecting after `failures` drops in a row, or null to stop and let the
 * person try again: each attempt mints a new live view address, so a stream that can't connect
 * mustn't loop.
 */
export function retryDelay(failures: number): number | null {
	return failures >= 1 && failures <= 3 ? 1000 * 2 ** (failures - 1) : null;
}

/** Who's at the wheel, as the page's one line; `agent` is the viewer's agent's name. */
export function browserLine(
	state: BrowserSession["state"],
	agent: string,
): string {
	switch (state) {
		case "open":
			return `${agent} is driving`;
		case "human":
			return "You're in control";
		case "closed":
			return "This browser has closed";
	}
}

/**
 * The agent's browser, live: watch it work, take over for a login or a judgment call, and give it
 * back. The core decides who may do which; the page shows what it answers.
 */
export function BrowserPage({
	id,
	session,
	embedded = false,
	onChange,
}: {
	id: string;
	session: BrowserSession;
	/** Beside the chat, under its tab in the header: the site's name is on the tab already. */
	embedded?: boolean;
	/** Reads the session again; by default the page's own loader does. */
	onChange?: () => void;
}) {
	const router = useRouter();
	// the browser is always the viewer's own agent's: only its opener drives it
	const agent = useOwnAgentName(appRoute.useLoaderData().me.person.id);
	const refresh = useCallback(
		() => (onChange ? onChange() : void router.invalidate()),
		[onChange, router],
	);
	const [url, setUrl] = useState<string | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	// what Take over or Give back answered, apart from why the live view is missing
	const [refused, setRefused] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const ended = session.state === "closed";

	// A live view address lasts 5 minutes and is used once to connect; a drop asks for a new one.
	const connect = useCallback(async () => {
		setUrl(null);
		try {
			const live = await api.browser.live(id);
			setUrl(live.url);
			setProblem(null);
		} catch (e) {
			setProblem(
				e instanceof ApiError
					? e.message
					: "The live view couldn't start. Try again in a moment.",
			);
			refresh();
		}
	}, [id, refresh]);

	useEffect(() => {
		if (!ended) void connect();
	}, [ended, connect]);

	// a drop reconnects after a growing pause, and stops after a few so a broken stream can't loop
	const failures = useRef(0);
	const [stalled, setStalled] = useState(false);
	const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(retry.current), []);
	const lost = useCallback(() => {
		failures.current += 1;
		const wait = retryDelay(failures.current);
		setUrl(null);
		if (wait === null) {
			setStalled(true);
			return;
		}
		retry.current = setTimeout(() => void connect(), wait);
	}, [connect]);
	const tryAgain = () => {
		failures.current = 0;
		setStalled(false);
		setProblem(null);
		void connect();
	};

	// the agent may close the browser or hand it over while the page is open
	useEffect(() => {
		if (ended) return;
		const t = setInterval(refresh, REFRESH_MS);
		return () => clearInterval(t);
	}, [ended, refresh]);

	const act = async (change: (id: string) => Promise<void>) => {
		setBusy(true);
		setRefused(null);
		try {
			await change(id);
		} catch (e) {
			setRefused(
				e instanceof ApiError ? e.message : "Something went wrong. Try again.",
			);
		} finally {
			setBusy(false);
			refresh();
		}
	};

	return (
		<div
			className={`flex flex-1 flex-col gap-4 ${embedded ? "p-3" : "p-3 sm:p-5"}`}
		>
			{embedded ? null : (
				// the core's handoff link opens this page on its own; the chat is a step back
				<Link
					to="/agent"
					className="flex w-fit items-center gap-1 text-soft-foreground text-ui no-underline transition-[color] duration-120 ease-finish hover:text-foreground"
				>
					<Icon name="arrow-left" size={14} />
					Back to your agent
				</Link>
			)}
			<header className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<StatusMark
					mark={
						ended ? "done" : session.state === "human" ? "needs-you" : "working"
					}
					size={18}
				/>
				<div className="flex min-w-0 flex-1 flex-col">
					<h2
						className={
							embedded ? "sr-only" : "m-0 truncate font-semibold text-read"
						}
					>
						{session.host ?? "The agent's browser"}
					</h2>
					<span className="text-meta text-muted-foreground tabular-nums">
						{session.state === "open" ? (
							<Shimmer>{browserLine(session.state, agent)}</Shimmer>
						) : (
							browserLine(session.state, agent)
						)}
						{ended
							? null
							: ` · closes in ${timeLeft(session.expires_at).replace(" left", "")}`}
					</span>
				</div>
				{session.state === "open" ? (
					<Button disabled={busy} onClick={() => act(api.browser.takeover)}>
						Take over
					</Button>
				) : session.state === "human" ? (
					<Button disabled={busy} onClick={() => act(api.browser.release)}>
						Give back to {agent}
					</Button>
				) : null}
			</header>

			{ended ? (
				<p className="m-0 text-muted-foreground text-ui">
					Your agent closed this browser, or it timed out. Anything it did is in
					the chat it came from.
				</p>
			) : url ? (
				<LiveView
					url={url}
					onLost={lost}
					onLive={() => {
						failures.current = 0;
					}}
				/>
			) : (
				<div
					role={stalled || problem ? "alert" : undefined}
					aria-live="polite"
					className="flex aspect-video w-full flex-col items-center justify-center gap-3 rounded-section bg-background px-4 text-center text-muted-foreground text-ui shadow-ring"
				>
					<span>
						{stalled
							? "The live view keeps dropping. Your agent carries on; try again in a moment."
							: (problem ?? (
									<Shimmer>
										{failures.current
											? "The live view dropped. Reconnecting…"
											: "Getting the live view…"}
									</Shimmer>
								))}
					</span>
					{stalled || problem ? (
						<Button size="sm" onClick={tryAgain}>
							Try again
						</Button>
					) : null}
				</div>
			)}

			{refused ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{refused}
				</p>
			) : null}

			{ended ? null : (
				<p className="m-0 max-w-[620px] text-meta text-muted-foreground">
					{session.state === "human"
						? "Your agent waits while you're in control. Sign in or finish the step it asked for, then give it back."
						: "Watching doesn't interrupt your agent. Take over if it needs you to sign in or make a call; it pauses until you give it back."}
				</p>
			)}
		</div>
	);
}
