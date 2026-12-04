import { Link, useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";
import { Page, quietLink } from "#/components/app/page.tsx";
import { CancelDialog, RowAction } from "#/components/app/pending-list.tsx";
import { DraftReview, useAction } from "#/components/app/request-reply.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import type { AnswerAudience, MemberRequest } from "#/lib/api/index.ts";
import { api } from "#/lib/api/index.ts";
import { timeLeft } from "#/lib/approvals.ts";
import { questionRow } from "#/lib/needs-you.ts";
import type { WaitingRow } from "#/lib/pending.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";
import {
	held,
	isOpen,
	MAX_ANSWER,
	nameOf,
	requestStatus,
} from "#/lib/requests.ts";
import { toNeedsYou } from "#/lib/side-panel.ts";

const heading = "m-0 font-label text-meta text-muted-foreground";
const chatLink =
	"w-fit text-soft-foreground text-ui underline underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground";

/**
 * One question in full, on a page of its own (ORY-279): what was asked, the whole answer, and, where
 * it's yours to answer, the long form with who sees it. The side panel's row links here.
 */
export function RequestPage({
	request: r,
	me,
}: {
	/** Null when the core has no such question for the viewer. */
	request: MemberRequest | null;
	me: string;
}) {
	const timeFormat = usePref(clock);
	const [cancelling, setCancelling] = useState<WaitingRow | null>(null);
	const back = (
		<Link
			to="/"
			search={toNeedsYou({ type: "questions" })}
			className={quietLink}
		>
			Back to Needs you
		</Link>
	);
	if (!r)
		return (
			<Page
				title="Question"
				line="This question is gone, or it isn't yours to see."
				actions={back}
			>
				{null}
			</Page>
		);
	const askedMe = r.to.id === me;
	const box = askedMe ? "inbox" : "sent";
	const asker = nameOf(r.from);
	const asked = nameOf(r.to, "your teammate");
	const open = isOpen(r.state);
	// your agent's own open ask can be called off; one asked of you is answered below instead
	const row = !askedMe && open ? questionRow(r, me) : null;
	return (
		<Page
			title={askedMe ? `${asker} asks` : `Your agent asked ${asked}`}
			line={[
				`Through ${nameOf(r.agent, "an agent")}`,
				formatWhen(r.created_at, timeFormat),
				open ? timeLeft(r.expires_at) : requestStatus(r, box),
			].join(" · ")}
			actions={back}
		>
			<article
				aria-label={r.question}
				className="flex min-w-0 flex-col gap-6 rounded-[28px] g2 px-5 py-6 shadow-[inset_0_0_0_0.5px_var(--hair)] sm:px-[30px] sm:pt-7 sm:pb-[26px]"
			>
				<h2 className="m-0 whitespace-pre-wrap font-medium text-[22px] text-foreground leading-[1.25] tracking-[-0.025em] [overflow-wrap:anywhere] dark:text-white">
					{r.question}
				</h2>
				{r.answer ? (
					<section className="flex flex-col gap-1.5">
						<h3 className={heading}>
							Answer ·{" "}
							{r.answer.audience === "thread"
								? "everyone in the thread sees it"
								: `only ${askedMe ? asker : "you"} ${askedMe ? "sees" : "see"} it`}
							{/* `path` is the asked member's alone */}
							{askedMe && r.answer.path === "auto"
								? " · your agent sent it at once: it used nothing private to you"
								: ""}
						</h3>
						<p className="m-0 whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
							{r.answer.text}
						</p>
					</section>
				) : null}
				{askedMe && r.state === "waiting" ? (
					<AnswerForm request={r} />
				) : askedMe && held(r) ? (
					<section className="flex flex-col gap-3 border-border border-t pt-5">
						<p className="m-0 text-body text-soft-foreground">
							Your agent drafted an answer that uses something private to you,
							so it waits for you.
						</p>
						<DraftReview request={r} />
						{r.conversation ? (
							<Link
								to="/agent/$conversationId"
								params={{ conversationId: r.conversation }}
								className={chatLink}
							>
								Open the drafting chat
							</Link>
						) : null}
					</section>
				) : open ? (
					<section className="flex flex-col gap-3 border-border border-t pt-5">
						<p className="m-0 text-body text-soft-foreground">
							{askedMe
								? "Your agent is drafting an answer. If it uses nothing private to you, it goes at once; otherwise it waits here for you."
								: r.state === "working"
									? `${asked} handed it to their agent. An answer that uses nothing private to ${asked} comes straight back; anything else waits for ${asked} first.`
									: `Your agent picks this up again once ${asked} answers, and tells you in the chat it came from.`}
						</p>
						{askedMe && r.conversation ? (
							<Link
								to="/agent/$conversationId"
								params={{ conversationId: r.conversation }}
								className={chatLink}
							>
								Open the draft
							</Link>
						) : null}
						{row ? (
							<div>
								<RowAction row={row} onCancel={setCancelling} />
							</div>
						) : null}
					</section>
				) : !r.answer ? (
					<p className="m-0 text-body text-soft-foreground">
						{requestStatus(r, box)}.
					</p>
				) : null}
			</article>
			<CancelDialog row={cancelling} onClose={() => setCancelling(null)} />
		</Page>
	);
}

/** Answer in your own words, to the asker or the whole thread; hand it to your agent; or say no. */
function AnswerForm({ request: r }: { request: MemberRequest }) {
	const navigate = useNavigate();
	const asker = nameOf(r.from);
	const [text, setText] = useState("");
	const [audience, setAudience] = useState<AnswerAudience>("asker");
	const { busy, error, run } = useAction();
	const fieldId = useId();
	const trimmed = text.trim();
	return (
		<section className="flex flex-col gap-3 border-border border-t pt-5">
			<label htmlFor={fieldId} className={heading}>
				Your answer
			</label>
			<Textarea
				id={fieldId}
				value={text}
				maxLength={MAX_ANSWER}
				onChange={(e) => setText(e.target.value)}
				placeholder={`Write back to ${asker}`}
				className="min-h-24"
			/>
			<fieldset className="m-0 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-0 p-0 text-ui">
				<legend className="sr-only">Who sees the answer</legend>
				{(
					[
						["asker", `Only ${asker}`],
						["thread", "Everyone in the thread it came from"],
					] as const
				).map(([value, label]) => (
					<label
						key={value}
						className="flex cursor-pointer items-center gap-1.5"
					>
						<input
							type="radio"
							name={`${fieldId}-audience`}
							value={value}
							checked={audience === value}
							onChange={() => setAudience(value)}
							className="accent-[var(--text)]"
						/>
						{label}
					</label>
				))}
			</fieldset>
			<div className="flex flex-wrap gap-2">
				<Button
					disabled={busy || !trimmed}
					onClick={() =>
						run(async () => {
							await api.requests.answer(r.id, {
								action: "self",
								text: trimmed,
								audience,
							});
							return `You answered ${asker}.`;
						})
					}
				>
					Send answer
				</Button>
				<Button
					variant="outline"
					disabled={busy}
					onClick={() =>
						run(async () => {
							const { conversation } = await api.requests.delegate(r.id);
							await navigate({
								to: "/agent/$conversationId",
								params: { conversationId: conversation },
							});
							return "Your agent is drafting an answer.";
						})
					}
				>
					Let my agent draft it
				</Button>
				<Button
					variant="ghost"
					disabled={busy}
					onClick={() =>
						run(async () => {
							await api.requests.decline(r.id);
							return `You declined ${asker}'s request.`;
						})
					}
				>
					Decline
				</Button>
			</div>
			<p className="m-0 text-meta text-muted-foreground">
				Your agent drafts in a new chat with your access. An answer that uses
				nothing private to you goes to {asker} at once; anything else waits for
				you here.
			</p>
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</section>
	);
}
