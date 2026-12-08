import { Link, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { useEffect, useId, useReducer, useState } from "react";
import { toast } from "sonner";
import { quietLink } from "#/components/app/page.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import {
	type AgentReplyAction,
	type AgentThreadDetail,
	ApiError,
	api,
	type InboxItem,
} from "#/lib/api/index.ts";
import { errorText } from "#/lib/errors.ts";
import { sourceOf, threadOf } from "#/lib/needs-you.ts";

// the core's longest message between agents (core/src/pending/threads.rs MAX_TEXT_CHARS)
const MAX_TEXT = 4000;
const heading = "m-0 font-label text-meta text-muted-foreground";

/** Runs one action: busy while it goes, the core's reason when it refuses, a reload once it holds. */
function useRun(onDone: (outcome: string) => void) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = async (
		act: () => Promise<string>,
		own: Parameters<typeof errorText>[1] = {},
	) => {
		setBusy(true);
		setError(null);
		try {
			onDone(await act());
			void router.invalidate();
		} catch (e) {
			setError(errorText(e, own));
			// settled elsewhere: reload so the stale buttons go
			if (e instanceof ApiError && e.status === 409) void router.invalidate();
		} finally {
			setBusy(false);
		}
	};
	return { busy, error, run };
}

function Failure({ error }: { error: string | null }) {
	return error ? (
		<p role="alert" className="m-0 text-danger-text text-ui">
			{error}
		</p>
	) : null;
}

/**
 * Right after the person approves an ask: offer to stop asking for it (ORY-210). The core files it
 * as a suggestion for an org admin; nothing is allowed until one confirms it.
 */
export function AlwaysAllowOffer({ approval }: { approval: string }) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [sent, setSent] = useState(false);
	const [error, setError] = useState<string | null>(null);
	if (sent)
		return (
			<output className="text-meta text-muted-foreground">
				An admin will decide.
			</output>
		);
	return (
		<>
			<span aria-hidden="true" className="text-meta text-muted-foreground">
				·
			</span>
			<button
				type="button"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					setError(null);
					try {
						await api.approvals.suggestStanding(approval);
						setSent(true);
						toast("Asked an admin to always allow it.");
						// an admin's own suggestion lands in their Needs you
						void router.invalidate();
					} catch (e) {
						setError(errorText(e));
					} finally {
						setBusy(false);
					}
				}}
				className={cn(quietLink, "text-meta disabled:cursor-default")}
			>
				Always allow this?
			</button>
			{error ? (
				<span role="alert" className="text-danger-text text-meta">
					{error}
				</span>
			) : null}
		</>
	);
}

/**
 * A suggestion to always allow a tool (ORY-210), in plain words: what would stop asking, for how
 * long, and how often it was approved. An admin confirms or declines it; whoever suggested it waits.
 */
export function StandingChoice({
	item,
	onDone,
}: {
	item: InboxItem;
	onDone: (outcome: string) => void;
}) {
	const { busy, error, run } = useRun(onDone);
	const s = item.suggestion;
	if (!s) return null;
	const agent = item.agent?.name ?? "The agent";
	const id = sourceOf(item);
	const { approved, asked, days } = s.evidence;
	const evidence = `Approved ${approved} of ${asked} times in the last ${days} days.`;
	if (item.tab === "done")
		return (
			<>
				<p className="m-0 text-body text-soft-foreground">
					{item.resolution?.how === "confirmed"
						? `${agent} no longer asks for this. You can end it any time in Settings.`
						: `${agent} still asks each time.`}
				</p>
				{item.resolution?.how === "confirmed" ? (
					<Link
						to="/"
						search={{ settings: "tools" }}
						className={`${quietLink} self-start`}
					>
						Open Settings
					</Link>
				) : null}
			</>
		);
	if (item.tab !== "needs_you")
		return (
			<>
				<p className="m-0 text-body text-soft-foreground">
					An admin decides this. Until then, {agent} asks each time.
				</p>
				<p className="m-0 text-meta text-muted-foreground">{evidence}</p>
			</>
		);
	return (
		<>
			<p className="m-0 text-body">
				{agent} would stop asking before it does this, for the next{" "}
				{s.grant.days} days.
			</p>
			<p className="m-0 text-meta text-muted-foreground">{evidence}</p>
			<section className="flex flex-col gap-2">
				<h4 className={heading}>What each choice does</h4>
				<dl className="m-0 grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-body">
					<dt className="font-label">Always allow</dt>
					<dd className="m-0 text-soft-foreground">
						{agent} goes ahead without asking. You can end it any time in
						Settings.
					</dd>
					<dt className="font-label">Not now</dt>
					<dd className="m-0 text-soft-foreground">
						Nothing changes. {agent} keeps asking each time.
					</dd>
				</dl>
			</section>
			<div className="flex flex-wrap gap-2">
				<Button
					disabled={busy}
					onClick={() =>
						run(
							async () => {
								await api.standing.confirm(id);
								return `Always allowed. ${agent} won't ask again for ${s.grant.days} days.`;
							},
							{ forbidden: "Only admins can decide this." },
						)
					}
				>
					Always allow
				</Button>
				<Button
					variant="outline"
					disabled={busy}
					onClick={() =>
						run(
							async () => {
								await api.standing.decline(id);
								return `Not now. ${agent} keeps asking each time.`;
							},
							{ forbidden: "Only admins can decide this." },
						)
					}
				>
					Not now
				</Button>
			</div>
			<Failure error={error} />
		</>
	);
}

/**
 * Your agent's reply to another agent, held for you (ORY-232): what was asked and for whom, the
 * draft, the threads that fed it, and send it, edit it or decline it. The core shows the draft to
 * its reviewer alone.
 */
export function AgentReplyReview({
	item,
	onDone,
}: {
	item: InboxItem;
	onDone: (outcome: string) => void;
}) {
	const thread = threadOf(item.link);
	const message = sourceOf(item);
	const [got, setGot] = useState<{
		thread: AgentThreadDetail | null;
		failed: boolean;
	} | null>(null);
	const [attempt, retry] = useReducer((n: number) => n + 1, 0);
	const [editing, setEditing] = useState(false);
	const [text, setText] = useState("");
	const { busy, error, run } = useRun(onDone);
	const fieldId = useId();
	// biome-ignore lint/correctness/useExhaustiveDependencies: a retry reads it again
	useEffect(() => {
		if (!thread) return;
		let live = true;
		setGot(null);
		api.agentThreads.get(thread).then(
			(t) => live && setGot({ thread: t, failed: false }),
			(e) =>
				live &&
				setGot({
					thread: null,
					failed: !(e instanceof ApiError && e.status === 404),
				}),
		);
		return () => {
			live = false;
		};
	}, [thread, attempt]);
	if (!thread || (got && !got.thread && !got.failed))
		return (
			<p className="m-0 text-body text-soft-foreground">
				This conversation between agents is gone.
			</p>
		);
	if (!got)
		return <p className="m-0 text-body text-muted-foreground">Loading…</p>;
	const t = got.thread;
	if (!t)
		return (
			<div className="flex flex-wrap items-center gap-2">
				<p role="alert" className="m-0 text-body text-soft-foreground">
					This reply couldn't be loaded.
				</p>
				<Button size="xs" variant="outline" onClick={retry}>
					Try again
				</Button>
			</div>
		);
	const at = t.messages.findIndex((m) => m.id === message);
	const reply = t.messages[at];
	// the asking side's last words before the reply: what it answers
	const question = t.messages
		.slice(0, at < 0 ? undefined : at)
		.filter((m) => m.side === "asker" && m.text)
		.at(-1)?.text;
	const who = t.root.name ?? "a teammate";
	const fed = t.fed_by ?? [];
	const review = (action: AgentReplyAction, said: string) =>
		run(async () => {
			await api.agentThreads.review(t.id, message, action);
			return said;
		});
	const trimmed = text.trim();
	return (
		<>
			<section className="flex flex-col gap-1.5">
				<h4 className={heading}>Asked for {who}</h4>
				<p className="m-0 whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
					{question ?? "The question isn't shown."}
				</p>
			</section>
			{!t.may_review ? (
				<p className="m-0 text-body text-soft-foreground">
					Only the agent's owner can review this reply.
				</p>
			) : reply?.state !== "held" || t.state !== "open" ? (
				<p className="m-0 text-body text-soft-foreground">
					This reply was already dealt with.
				</p>
			) : (
				<>
					<section className="flex flex-col gap-1.5">
						<h4 className={heading}>Your agent's draft</h4>
						<p className="m-0 whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
							{reply.draft ?? ""}
						</p>
					</section>
					<section className="flex flex-col gap-1">
						<h4 className={heading}>What it drew on</h4>
						<p className="m-0 text-meta text-soft-foreground">
							{fed.length
								? `Answers from ${new Intl.ListFormat(undefined).format(fed.map((f) => f.owner))}.`
								: "It asked no one else."}
						</p>
					</section>
					{editing ? (
						<form
							className="flex flex-col gap-2"
							onSubmit={(e) => {
								e.preventDefault();
								if (trimmed && !busy)
									void review(
										{ action: "edit", text: trimmed },
										"You sent your edited reply.",
									);
							}}
						>
							<label htmlFor={fieldId} className={heading}>
								Edit the reply
							</label>
							<Textarea
								id={fieldId}
								value={text}
								autoFocus
								maxLength={MAX_TEXT}
								onChange={(e) => setText(e.target.value)}
								className="min-h-24"
							/>
							<div className="flex flex-wrap items-center gap-2">
								<Button type="submit" size="sm" disabled={busy || !trimmed}>
									Send
								</Button>
								<button
									type="button"
									disabled={busy}
									onClick={() => setEditing(false)}
									className={cn(quietLink, "text-meta")}
								>
									Back to the draft
								</button>
							</div>
						</form>
					) : (
						<div className="flex flex-wrap items-center gap-2">
							<Button
								size="sm"
								disabled={busy}
								onClick={() =>
									review({ action: "send" }, "You sent the reply.")
								}
							>
								Send
							</Button>
							<Button
								size="sm"
								variant="outline"
								disabled={busy}
								onClick={() => {
									setText(reply.draft ?? "");
									setEditing(true);
								}}
							>
								Edit
							</Button>
							<Button
								size="sm"
								variant="ghost"
								disabled={busy}
								onClick={() =>
									review({ action: "decline" }, "You declined the reply.")
								}
							>
								Decline
							</Button>
						</div>
					)}
				</>
			)}
			<Failure error={error} />
		</>
	);
}
