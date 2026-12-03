import { getRouteApi } from "@tanstack/react-router";
import { cn } from "cn";
import { useState } from "react";
import { Icon } from "#/components/icons/icon.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import { useOwnAgentName } from "#/lib/agent-name.ts";
import { ApiError, api, type BrowserSession } from "#/lib/api/index.ts";
import { browserLine } from "./browser-page.tsx";
import { LiveView } from "./live-view.tsx";
import { useLiveView } from "./use-live-view.ts";

const appRoute = getRouteApi("/_app");

/** The live view, or why it isn't there: connecting, dropped, refused, or closed. */
function Screen({
	id,
	session,
	onChange,
	frame,
}: {
	id: string;
	session: BrowserSession;
	onChange: () => void;
	frame: string;
}) {
	const ended = session.state === "closed";
	const view = useLiveView(id, ended, onChange);
	if (ended)
		return (
			<p className="m-0 p-4 text-muted-foreground text-ui">
				Your agent closed this browser, or it timed out.
			</p>
		);
	if (view.url)
		return (
			<LiveView
				url={view.url}
				onLost={view.lost}
				onLive={view.live}
				className={frame}
			/>
		);
	return (
		<div
			role={view.stalled || view.problem ? "alert" : undefined}
			aria-live="polite"
			className={cn(
				"flex flex-col items-center justify-center gap-2 px-4 text-center text-muted-foreground text-ui",
				frame,
			)}
		>
			{view.stalled || view.problem ? (
				<>
					<span>
						{view.problem ??
							"The live view keeps dropping. Your agent carries on."}
					</span>
					<button
						type="button"
						onClick={view.tryAgain}
						className="cursor-pointer rounded-full border-0 bg-transparent px-2.5 py-1 text-foreground text-ui hover:bg-state-hover"
					>
						Try again
					</button>
				</>
			) : (
				<Shimmer>
					{view.dropped
						? "The live view dropped. Reconnecting…"
						: "Getting the live view…"}
				</Shimmer>
			)}
		</div>
	);
}

/**
 * The agent's browser at the panel's full width: the site in the address pill, Take over (or Give
 * back) beside it, and the live view under. The core decides who may drive; this shows its answer.
 */
export function BrowserViewer({
	id,
	session,
	onChange,
}: {
	id: string;
	session: BrowserSession;
	/** Reads the session again, after a takeover or when the live view can't start. */
	onChange: () => void;
}) {
	const agent = useOwnAgentName(appRoute.useLoaderData().me.person.id);
	const [busy, setBusy] = useState(false);
	const [refused, setRefused] = useState<string | null>(null);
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
			onChange();
		}
	};
	const action =
		session.state === "open"
			? { label: "Take over", run: api.browser.takeover }
			: session.state === "human"
				? { label: `Give back to ${agent}`, run: api.browser.release }
				: null;
	return (
		<section
			aria-label={session.host ?? "Your agent's browser"}
			className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-canvas shadow-hair"
		>
			<div className="flex h-9 flex-none items-center gap-2 bg-state-hover px-3 shadow-[inset_0_-0.5px_0_var(--hair)]">
				<span className="mx-1.5 flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-[8px] bg-state-hover px-2.5 text-[12px] text-dim-foreground">
					<Icon name="lock" size={12} strokeWidth={1.5} aria-hidden="true" />
					<span className="truncate">{session.host ?? "about:blank"}</span>
				</span>
				<span className="hidden flex-none text-[12px] text-muted-foreground sm:inline">
					{browserLine(session.state, agent)}
				</span>
				{action ? (
					<button
						type="button"
						disabled={busy}
						onClick={() => act(action.run)}
						className="h-[26px] flex-none cursor-pointer rounded-full border-0 bg-glass-on px-3 font-medium text-[12px] text-foreground transition-[background-color] duration-140 ease-finish hover:bg-state-active disabled:cursor-default disabled:opacity-60"
					>
						{action.label}
					</button>
				) : null}
			</div>
			<Screen
				id={id}
				session={session}
				onChange={onChange}
				frame="min-h-0 flex-1 bg-background"
			/>
			{refused ? (
				<p
					role="alert"
					className="m-0 flex-none px-4 py-2 text-danger-text text-ui"
				>
					{refused}
				</p>
			) : null}
		</section>
	);
}

/** The agent's browser as a small live card in the tools panel; its site on a strip above. */
export function BrowserPreview({
	id,
	session,
	onChange,
}: {
	id: string;
	session: BrowserSession;
	onChange: () => void;
}) {
	return (
		<div className="overflow-hidden rounded-[14px] bg-canvas shadow-hair">
			<div className="flex h-[30px] items-center gap-2 bg-state-hover px-2.5 shadow-[inset_0_-0.5px_0_var(--hair)]">
				<Icon
					name="globe"
					size={12}
					strokeWidth={1.5}
					aria-hidden="true"
					className="flex-none text-muted-foreground"
				/>
				<span className="truncate text-[11px] text-muted-foreground">
					{session.host ?? "Your agent's browser"}
				</span>
			</div>
			<Screen
				id={id}
				session={session}
				onChange={onChange}
				frame="aspect-video w-full bg-background"
			/>
		</div>
	);
}
