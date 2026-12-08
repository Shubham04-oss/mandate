import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";
import { toast } from "sonner";
import { NeedsYouWord } from "#/components/agent/teammates/teammate-threads.tsx";
import { Page, quietLink } from "#/components/app/page.tsx";
import { useAction } from "#/components/app/request-reply.tsx";
import type { Row } from "#/components/app/row-item.tsx";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import {
	type AgentMessage,
	type AgentThread,
	type AgentThreadDetail,
	type AgentThreadState,
	api,
	type DirectoryKind,
	type DirectoryNode,
	type DirectoryResolution,
} from "#/lib/api/index.ts";
import { timeLeft } from "#/lib/approvals.ts";
import { type Clock, clock, formatWhen, usePref } from "#/lib/preferences.ts";

/** The names a thread shows, by id: its agents, the asking member and the answering team. */
export type ThreadNames = Record<string, DirectoryNode>;

/** The core's edit limit for a held reply (core/src/api/agent_threads.rs). */
const MAX_REPLY = 4000;

/**
 * Names for the threads' ids, from the directory, each looked up once. A lookup that fails or
 * finds no one leaves its id out, and the page says "An agent" or "a teammate" instead.
 * ponytail: one lookup per id; a long list of threads would want a batch lookup in the core.
 */
export async function threadNames(
	threads: AgentThread[],
	byId: (kind: DirectoryKind, id: string) => Promise<DirectoryResolution> = api
		.directory.byId,
): Promise<ThreadNames> {
	const wanted = new Map<string, DirectoryKind>();
	for (const t of threads) {
		wanted.set(t.asker.agent, "agent");
		wanted.set(t.asker.member, "member");
		wanted.set(t.target.agent, "agent");
		if (t.target.team) wanted.set(t.target.team, "team");
	}
	const found = await Promise.all(
		[...wanted].map(([id, kind]) =>
			byId(kind, id).then(
				(r) => (r.status === "resolved" ? r.pick : null),
				() => null,
			),
		),
	);
	return Object.fromEntries(
		found.flatMap((n) => (n ? [[n.id, n] as const] : [])),
	);
}

const agentName = (names: ThreadNames, id: string) =>
	names[id]?.name ?? "An agent";

/** The thread in a line: which agent asked which. */
export const threadTitle = (t: AgentThread, names: ThreadNames) =>
	`${agentName(names, t.asker.agent)} asked ${agentName(names, t.target.agent)}`;

/** Whose agent asked, from the viewer's side. */
function askerOwner(t: AgentThread, names: ThreadNames, me: string) {
	if (t.asker.member === me) return "your agent";
	const name = names[t.asker.member]?.name;
	return name ? `${name}'s agent` : "a teammate's agent";
}

/** Whose agent answers: a team's bot, or a person's own agent. */
function targetOwner(t: AgentThread, names: ThreadNames, me: string) {
	if (t.target.team) return `${names[t.target.team]?.name ?? "a team"}'s bot`;
	const owner = names[t.target.agent]?.owner;
	if (owner?.id === me) return "your agent";
	return owner ? `${owner.name}'s agent` : "a teammate's agent";
}

/** Who reviews a held reply, as the page names them. */
function reviewer(t: AgentThread, names: ThreadNames) {
	if (t.may_review) return "you";
	if (t.target.team)
		return `an admin of ${names[t.target.team]?.name ?? "its team"}`;
	return names[t.target.agent]?.owner?.name ?? "its owner";
}

const ended: Record<Exclude<AgentThreadState, "open">, string> = {
	closed: "Ended",
	expired: "Expired",
	cancelled: "Called off",
};

/** Where a thread stands: the time it has left while open, else how it ended. */
export const threadStatus = (t: AgentThread, now = Date.now()) =>
	t.state === "open" ? timeLeft(t.expires_at, now) : ended[t.state];

/** A thread as a row in Activity: it opens the thread's page. */
export function threadRow(
	t: AgentThread,
	names: ThreadNames,
	timeFormat: Clock = "system",
): Row {
	return {
		id: t.id,
		kind:
			t.state === "open"
				? "running"
				: t.state === "closed"
					? "done"
					: "stopped",
		title: threadTitle(t, names),
		detail: threadStatus(t),
		when: formatWhen(t.created_at, timeFormat),
		threadId: t.id,
	};
}

/**
 * Two agents talking (ORY-270), for either side: who asked, who answers, what they said in order,
 * and, for the answering agent's owner, the held reply to send, edit or decline. The core decides
 * who sees a draft and who reviews it; this page shows what it answers.
 */
export function AgentThreadPage({
	thread: t,
	names,
	me,
}: {
	/** Null when the core has no such thread for the viewer. */
	thread: AgentThreadDetail | null;
	names: ThreadNames;
	me: string;
}) {
	const timeFormat = usePref(clock);
	const back = (
		<Link to="/" search={{ side: "activity" }} className={quietLink}>
			Back to Activity
		</Link>
	);
	if (!t)
		return (
			<Page
				title="Agent conversation"
				line="This conversation is gone, or it isn't yours to see."
				actions={back}
			>
				{null}
			</Page>
		);
	const sideName = (side: AgentMessage["side"]) =>
		agentName(names, side === "asker" ? t.asker.agent : t.target.agent);
	const messages = [...t.messages].sort((a, b) => a.seq - b.seq);
	const startedBy =
		t.root.id !== t.asker.member
			? t.root.id === me
				? "you"
				: (t.root.name ?? "a teammate")
			: null;
	return (
		<Page
			title={threadTitle(t, names)}
			line={`${formatWhen(t.created_at, timeFormat)} · ${threadStatus(t)}`}
			actions={back}
		>
			<article
				aria-label={threadTitle(t, names)}
				className="rim flex min-w-0 flex-col gap-6 rounded-card px-5 py-6 sm:px-7"
			>
				<dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-ui">
					<dt className="font-label text-muted-foreground">Asking</dt>
					<dd className="m-0 min-w-0 [overflow-wrap:anywhere]">
						{agentName(names, t.asker.agent)}, {askerOwner(t, names, me)}
					</dd>
					<dt className="font-label text-muted-foreground">Answering</dt>
					<dd className="m-0 min-w-0 [overflow-wrap:anywhere]">
						{agentName(names, t.target.agent)}, {targetOwner(t, names, me)}
					</dd>
					{startedBy ? (
						<>
							<dt className="font-label text-muted-foreground">Started by</dt>
							<dd className="m-0 min-w-0 [overflow-wrap:anywhere]">
								{startedBy}
							</dd>
						</>
					) : null}
				</dl>
				{messages.length ? (
					<ol className="m-0 flex list-none flex-col gap-5 border-border border-t p-0 pt-5">
						{messages.map((m) => (
							<Message
								key={m.id}
								thread={t}
								message={m}
								from={sideName(m.side)}
								reviewer={reviewer(t, names)}
								timeFormat={timeFormat}
							/>
						))}
					</ol>
				) : (
					<p className="m-0 border-border border-t pt-5 text-body text-soft-foreground">
						Nothing's been said yet.
					</p>
				)}
			</article>
		</Page>
	);
}

/** One message: its words once sent, or where a reply that hasn't gone stands. */
function Message({
	thread: t,
	message: m,
	from,
	reviewer,
	timeFormat,
}: {
	thread: AgentThreadDetail;
	message: AgentMessage;
	from: string;
	reviewer: string;
	timeFormat: Clock;
}) {
	// the core gives a draft to its reviewer alone; an ended thread takes no decision
	const review =
		m.state === "held" && t.may_review && t.state === "open" && m.draft != null;
	return (
		<li className="flex min-w-0 flex-col gap-1.5">
			<p className="m-0 flex min-w-0 flex-wrap items-baseline gap-x-2 text-ui">
				<span
					className={
						review ? "font-label text-gold-text" : "font-label text-foreground"
					}
				>
					{from}
					{review ? <span className="sr-only">, needs you</span> : null}
				</span>
				<span className="flex-none text-meta text-muted-foreground tabular-nums">
					{formatWhen(m.created_at, timeFormat)}
				</span>
				{review ? <NeedsYouWord /> : null}
			</p>
			{review ? (
				<HeldReply thread={t} message={m} />
			) : m.text != null ? (
				<>
					<p className="m-0 whitespace-pre-wrap text-body text-pretty [overflow-wrap:anywhere]">
						{m.text}
					</p>
					{m.path === "send" || m.path === "edit" ? (
						<p className="m-0 text-meta text-muted-foreground">
							{m.path === "edit"
								? "Edited before it was sent"
								: "Sent after review"}
						</p>
					) : null}
				</>
			) : (
				<p className="m-0 text-body text-soft-foreground">
					{m.state === "held"
						? `This reply waits for ${reviewer} to review it.`
						: m.state === "declined"
							? "This reply was declined, so it wasn't sent."
							: "This reply wasn't sent."}
				</p>
			)}
		</li>
	);
}

const linkClass =
	"cursor-pointer border-0 bg-transparent p-0 text-meta text-soft-foreground underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground hover:underline disabled:cursor-default";

/** The held reply for its owner: send it as it is, edit it first, or decline it (asked once more). */
function HeldReply({
	thread: t,
	message: m,
}: {
	thread: AgentThreadDetail;
	message: AgentMessage;
}) {
	const draft = m.draft ?? "";
	const [editing, setEditing] = useState(false);
	const [text, setText] = useState(draft);
	const [confirming, setConfirming] = useState(false);
	const { busy, error, run } = useAction((outcome) => toast(outcome));
	const fieldId = useId();
	const trimmed = text.trim();
	const send = () =>
		run(async () => {
			await api.agentThreads.review(t.id, m.id, { action: "send" });
			return "Reply sent";
		}, "Couldn't send the reply. Try again.");
	return (
		<div className="flex flex-col gap-3">
			{editing ? (
				<form
					className="flex flex-col gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (!trimmed || busy) return;
						void run(async () => {
							await api.agentThreads.review(t.id, m.id, {
								action: "edit",
								text: trimmed,
							});
							return "Reply sent";
						}, "Couldn't send the reply. Try again.");
					}}
				>
					<label
						htmlFor={fieldId}
						className="font-label text-meta text-muted-foreground"
					>
						Edit the reply
					</label>
					<Textarea
						id={fieldId}
						value={text}
						autoFocus
						maxLength={MAX_REPLY}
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
							onClick={() => {
								setEditing(false);
								setText(draft);
							}}
							className={linkClass}
						>
							Back to the draft
						</button>
					</div>
				</form>
			) : (
				<>
					<p className="m-0 whitespace-pre-wrap text-body text-pretty [overflow-wrap:anywhere]">
						{draft}
					</p>
					<p className="m-0 text-meta text-muted-foreground">
						It used something private to you, so it waits for you. Only you see
						this draft.
					</p>
					<div className="flex flex-wrap items-center gap-2">
						<Button size="sm" disabled={busy} onClick={() => void send()}>
							Send as is
						</Button>
						<Button
							size="sm"
							variant="outline"
							disabled={busy}
							onClick={() => setEditing(true)}
						>
							Edit
						</Button>
						<Button
							size="sm"
							variant="ghost"
							disabled={busy}
							onClick={() => setConfirming(true)}
						>
							Decline
						</Button>
					</div>
				</>
			)}
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
			<AlertDialog open={confirming} onOpenChange={setConfirming}>
				<AlertDialogContent className="w-[400px]">
					<AlertDialogHeader>
						<AlertDialogTitle>Decline this reply?</AlertDialogTitle>
						<AlertDialogDescription>
							The other agent is told you declined, and never sees the draft.
							This can't be undone.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Keep it</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={busy}
							onClick={() => {
								setConfirming(false);
								void run(async () => {
									await api.agentThreads.review(t.id, m.id, {
										action: "decline",
									});
									return "Reply declined";
								}, "Couldn't decline the reply. Try again.");
							}}
						>
							Decline reply
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}
