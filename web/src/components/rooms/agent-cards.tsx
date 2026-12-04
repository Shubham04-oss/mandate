import { Link } from "@tanstack/react-router";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { buttonVariants } from "#/components/ui/button.tsx";
import type { MessageAsk, MessageWork } from "#/lib/api/index.ts";
import { toNeedsYou } from "#/lib/side-panel.ts";

// naked, as the board: one hairline, no fill
const CARD = "mt-2.5 max-w-[440px] rounded-[14px] g2 px-4 py-3.5 shadow-hair";

/**
 * What an agent is working through (ORY-237): its title, the step count, a thin bar and the step
 * under way, with its chat when the viewer may open it.
 */
export function WorkCard({
	work,
	conversation,
}: {
	work: MessageWork;
	conversation?: string | null;
}) {
	const total = Math.max(work.total, 1);
	const done = Math.min(Math.max(work.done, 0), total);
	const finished = done >= total && !work.now;
	return (
		<div className={CARD} data-card="work">
			<p className="m-0 flex items-baseline gap-2.5">
				<span className="min-w-0 flex-1 truncate font-medium text-[13.5px] text-foreground">
					{work.title}
				</span>
				<span className="flex-none text-[12.5px] text-muted-foreground tabular-nums">
					{done} of {total}
				</span>
			</p>
			<div
				role="progressbar"
				aria-label={work.title}
				aria-valuemin={0}
				aria-valuemax={total}
				aria-valuenow={done}
				className="mt-2.5 mb-2 h-[3px] overflow-hidden rounded-[3px] bg-[var(--hair)]"
			>
				<span
					className="block h-full rounded-[3px] bg-foreground"
					style={{ width: `${(done / total) * 100}%` }}
				/>
			</div>
			<div className="flex min-h-[26px] items-center gap-2">
				{finished ? (
					<p className="m-0 flex flex-1 items-center gap-1.5 text-[12.5px] text-muted-foreground">
						<StatusMark mark="done" size={14} />
						Finished
					</p>
				) : (
					<p className="m-0 min-w-0 flex-1 truncate text-[12.5px] text-muted-foreground">
						{work.now ? `Now: ${work.now}` : null}
					</p>
				)}
				{conversation ? <ChatLink conversation={conversation} /> : null}
			</div>
		</div>
	);
}

/**
 * An agent's ask for an OK (ORY-237). It's decided on Needs you, never in a room, so it opens the
 * approval there, and the agent's chat when the viewer may open it. Once answered, a done line.
 */
export function AskCard({
	ask,
	conversation,
}: {
	ask: MessageAsk;
	conversation?: string | null;
}) {
	if (ask.answered)
		return (
			<p
				data-card="ask-done"
				className="m-0 mt-2 flex items-center gap-1.5 text-[12.5px] text-muted-foreground"
			>
				<StatusMark
					mark={ask.answered === "approved" ? "done" : "denied"}
					size={14}
				/>
				{ask.answered === "approved" ? "Approved" : "Denied"}: {ask.title}
			</p>
		);
	return (
		<div className={CARD} data-card="ask">
			<p className="m-0 font-medium text-[13.5px] text-gold-text">
				{ask.title}
			</p>
			{ask.detail ? (
				<p className="m-0 mt-0.5 text-[12.5px] text-muted-foreground">
					{ask.detail}
				</p>
			) : null}
			<div className="mt-3 flex justify-end gap-1.5">
				{conversation ? <ChatLink conversation={conversation} /> : null}
				<Link
					to="."
					search={toNeedsYou({ type: "approvals", open: ask.approval })}
					aria-label={`Open “${ask.title}” on Needs you`}
					className={buttonVariants({ size: "sm" })}
				>
					Open
				</Link>
			</div>
		</div>
	);
}

/** The agent's chat this message came from. */
function ChatLink({ conversation }: { conversation: string }) {
	return (
		<Link
			to="/agent/$conversationId"
			params={{ conversationId: conversation }}
			className={buttonVariants({ variant: "outline", size: "sm" })}
		>
			Open chat
		</Link>
	);
}
