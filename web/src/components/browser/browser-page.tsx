import { useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Button } from "#/components/ui/button.tsx";
import { ApiError, api, type BrowserSession } from "#/lib/api/index.ts";
import { timeLeft } from "#/lib/approvals.ts";
import { LiveView } from "./live-view.tsx";

/** How often the page checks whether the agent closed the browser or handed it over. */
const REFRESH_MS = 10_000;

/** Who's at the wheel, as the page's one line. */
export function browserLine(state: BrowserSession["state"]): string {
	switch (state) {
		case "open":
			return "Your agent is driving";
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
}: {
	id: string;
	session: BrowserSession;
}) {
	const router = useRouter();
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
			void router.invalidate();
		}
	}, [id, router]);

	useEffect(() => {
		if (!ended) void connect();
	}, [ended, connect]);

	// the agent may close the browser or hand it over while the page is open
	useEffect(() => {
		if (ended) return;
		const t = setInterval(() => void router.invalidate(), REFRESH_MS);
		return () => clearInterval(t);
	}, [ended, router]);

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
			void router.invalidate();
		}
	};

	return (
		<div className="flex flex-1 flex-col gap-4 p-3 sm:p-5">
			<header className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<StatusMark
					mark={
						ended ? "done" : session.state === "human" ? "needs-you" : "working"
					}
					size={15}
				/>
				<div className="flex min-w-0 flex-1 flex-col">
					<h2 className="m-0 truncate font-semibold text-[15px]">
						{session.host ?? "The agent's browser"}
					</h2>
					<span className="text-[12px] text-muted-foreground">
						{browserLine(session.state)}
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
						Give back to your agent
					</Button>
				) : null}
			</header>

			{ended ? (
				<p className="m-0 text-[13px] text-muted-foreground">
					Your agent closed this browser, or it timed out. Anything it did is in
					the chat it came from.
				</p>
			) : url ? (
				<LiveView url={url} onLost={connect} />
			) : (
				<div className="grid aspect-video w-full place-items-center rounded-[14px] bg-[#0b0b0b] text-[13px] text-muted-foreground shadow-[inset_0_0_0_1px_var(--border-quiet)]">
					{problem ?? "Getting the live view…"}
				</div>
			)}

			{refused ? (
				<p role="alert" className="m-0 text-[12px] text-danger-foreground">
					{refused}
				</p>
			) : null}

			{ended ? null : (
				<p className="m-0 max-w-[620px] text-[12px] text-muted-foreground leading-normal">
					{session.state === "human"
						? "Your agent waits while you're in control. Sign in or finish the step it asked for, then give it back."
						: "Watching doesn't interrupt your agent. Take over if it needs you to sign in or make a call; it pauses until you give it back."}
				</p>
			)}
		</div>
	);
}
