import { useNavigate, useRouter } from "@tanstack/react-router";
import { useId, useState } from "react";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import {
	type AnswerSource,
	ApiError,
	api,
	type MemberRequest,
} from "#/lib/api/index.ts";
import { held, MAX_ANSWER, nameOf } from "#/lib/requests.ts";

/** Runs one action: what it said goes to `onDone`, and why it failed shows under the form. */
export function useAction(onDone?: (outcome: string) => void) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// `failed` names the action when the core gives no reason
	const run = async (
		act: () => Promise<string>,
		failed = "Something went wrong. Try again.",
	) => {
		setBusy(true);
		setError(null);
		try {
			const outcome = await act();
			onDone?.(outcome);
			// the badge, the tray and the Requests page all need the inbox again
			void router.invalidate();
		} catch (e) {
			// the core says why: settled already, or the answer looked like instructions
			setError(e instanceof ApiError ? e.message : failed);
			// settled elsewhere (another tab, expiry): reload so stale buttons go away
			if (e instanceof ApiError && e.status === 409) void router.invalidate();
		} finally {
			setBusy(false);
		}
	};
	return { busy, error, run };
}

/**
 * A quick answer to a teammate's question, for the tray: a line to write back, or hand it to your
 * agent, or say no. Only the asker sees a quick answer; the Requests page offers the thread too.
 * A draft your agent holds for you shows instead, with what it used.
 */
export function RequestReply({
	request: r,
	onDone,
}: {
	request: MemberRequest;
	/** Told what was said once it holds, e.g. to move focus when this row goes. */
	onDone?: (outcome: string) => void;
}) {
	// a draft held for you is sent, edited, replaced or declined instead
	if (held(r)) return <DraftReview request={r} onDone={onDone} />;
	return <QuickReply request={r} onDone={onDone} />;
}

const notAnswered = "Couldn't send your answer. Try again.";
const linkClass =
	"cursor-pointer border-0 bg-transparent p-0 text-soft-foreground underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground hover:underline disabled:cursor-default";

/** Hand a teammate's question to your agent, or say no: the tray's quiet links, the chat's buttons. */
function RequestActions({
	request: r,
	busy,
	run,
	className,
	dotted = false,
}: {
	request: MemberRequest;
	busy: boolean;
	run: ReturnType<typeof useAction>["run"];
	className: string;
	/** A `·` between the two, as the tray's line of links writes them. */
	dotted?: boolean;
}) {
	const navigate = useNavigate();
	const asker = nameOf(r.from);
	return (
		<>
			<button
				type="button"
				disabled={busy}
				onClick={() =>
					run(async () => {
						const { conversation } = await api.requests.delegate(r.id);
						await navigate({
							to: "/agent/$conversationId",
							params: { conversationId: conversation },
						});
						return "Your agent is drafting an answer.";
					}, "Couldn't hand this to your agent. Try again.")
				}
				className={className}
			>
				Let my agent draft it
			</button>
			{dotted ? <span aria-hidden="true">·</span> : null}
			<button
				type="button"
				disabled={busy}
				onClick={() =>
					run(async () => {
						await api.requests.decline(r.id);
						return `You declined ${asker}'s request.`;
					}, `Couldn't decline ${asker}'s request. Try again.`)
				}
				className={className}
			>
				Decline
			</button>
		</>
	);
}

function QuickReply({
	request: r,
	onDone,
}: {
	request: MemberRequest;
	onDone?: (outcome: string) => void;
}) {
	const asker = nameOf(r.from);
	const [text, setText] = useState("");
	const { busy, error, run } = useAction(onDone);
	const fieldId = useId();
	const trimmed = text.trim();
	const send = () =>
		run(async () => {
			await api.requests.answer(r.id, {
				action: "self",
				text: trimmed,
				audience: "asker",
			});
			return `You answered ${asker}.`;
		}, notAnswered);
	return (
		<div className="flex flex-col gap-2">
			<form
				className="flex gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					if (trimmed && !busy) void send();
				}}
			>
				<label htmlFor={fieldId} className="sr-only">
					Answer {asker}
				</label>
				<Input
					id={fieldId}
					value={text}
					maxLength={MAX_ANSWER}
					onChange={(e) => setText(e.target.value)}
					placeholder={`Reply to ${asker}`}
					className="h-8 flex-1 text-ui max-md:text-[16px]"
				/>
				<Button type="submit" size="sm" disabled={busy || !trimmed}>
					Send
				</Button>
			</form>
			<div className="flex flex-wrap items-center gap-x-1.5 text-meta text-muted-foreground">
				<RequestActions
					request={r}
					busy={busy}
					run={run}
					className={linkClass}
					dotted
				/>
				<span aria-hidden="true">·</span>
				<span>Only {asker} sees it</span>
			</div>
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</div>
	);
}

/** How safe each kind of source is, in the owner's words (core/src/pending/sources.rs `Class`). */
const classWords: Record<AnswerSource["class"], string> = {
	public: "public web",
	shared: "shared in your org",
	private: "private to you",
	unknown: "not known to be safe",
};

/**
 * Your agent's draft, held for you because it used something private to you or not known to be
 * safe (ORY-212): what it says, what it used, and send it, edit it, write your own or decline.
 * The core gives the draft and its sources to the asked member alone.
 */
export function DraftReview({
	request: r,
	onDone,
}: {
	request: MemberRequest;
	onDone?: (outcome: string) => void;
}) {
	const asker = nameOf(r.from);
	const draft = r.draft?.text ?? "";
	// your own words go to whoever the draft was for, as a send or an edit does
	const audience = r.draft?.audience ?? "asker";
	const [mode, setMode] = useState<"review" | "edit" | "self">("review");
	const [text, setText] = useState("");
	const { busy, error, run } = useAction(onDone);
	const fieldId = useId();
	const trimmed = text.trim();
	const sent = `You answered ${asker}.`;
	const write = (next: "edit" | "self") => {
		setMode(next);
		setText(next === "edit" ? draft : "");
	};
	return (
		<div className="flex flex-col gap-3">
			<section className="flex flex-col gap-1.5">
				<h4 className="m-0 font-label text-meta text-muted-foreground">
					Your agent's draft
				</h4>
				<p className="m-0 whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
					{draft}
				</p>
			</section>
			<section className="flex flex-col gap-1">
				<h4 className="m-0 font-label text-meta text-muted-foreground">
					What it used
				</h4>
				{r.sources?.length ? (
					<ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-meta text-soft-foreground">
						{r.sources.map((s) => (
							<li key={`${s.tool}:${s.effect}`}>
								{s.tool} · {classWords[s.class]}
							</li>
						))}
					</ul>
				) : (
					<p className="m-0 text-meta text-soft-foreground">
						It used no tools.
					</p>
				)}
			</section>
			{mode === "review" ? (
				<div className="flex flex-wrap items-center gap-2">
					<Button
						size="sm"
						disabled={busy}
						onClick={() =>
							run(async () => {
								await api.requests.answer(r.id, { action: "send" });
								return sent;
							}, "Couldn't send the draft. Try again.")
						}
					>
						Send as is
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => write("edit")}
					>
						Edit
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => write("self")}
					>
						Write my own
					</Button>
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						onClick={() =>
							run(async () => {
								await api.requests.answer(r.id, { action: "decline" });
								return `You declined ${asker}'s request.`;
							}, `Couldn't decline ${asker}'s request. Try again.`)
						}
					>
						Decline
					</Button>
				</div>
			) : (
				<form
					className="flex flex-col gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (!trimmed || busy) return;
						void run(async () => {
							await api.requests.answer(
								r.id,
								mode === "edit"
									? { action: "edit", text: trimmed }
									: { action: "self", text: trimmed, audience },
							);
							return sent;
						}, notAnswered);
					}}
				>
					<label
						htmlFor={fieldId}
						className="font-label text-meta text-muted-foreground"
					>
						{mode === "edit" ? "Edit the draft" : "Your answer"}
					</label>
					<Textarea
						id={fieldId}
						value={text}
						maxLength={MAX_ANSWER}
						onChange={(e) => setText(e.target.value)}
						placeholder={`Write back to ${asker}`}
						className="min-h-24"
					/>
					<div className="flex flex-wrap items-center gap-2">
						<Button type="submit" size="sm" disabled={busy || !trimmed}>
							Send
						</Button>
						<button
							type="button"
							disabled={busy}
							onClick={() => setMode("review")}
							className={`${linkClass} text-meta`}
						>
							Back to the draft
						</button>
					</div>
				</form>
			)}
			<p className="m-0 text-meta text-muted-foreground">
				{audience === "thread"
					? "Everyone in the thread it came from sees it."
					: `Only ${asker} sees it.`}
			</p>
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</div>
	);
}

/**
 * A teammate's question answered right in the chat (ORY-234): write back, hand it to your agent,
 * or decline. A draft your agent holds for you shows as in the tray.
 */
export function ChatAskReply({
	request: r,
	onDone,
	primary,
	secondary,
}: {
	request: MemberRequest;
	onDone?: (outcome: string) => void;
	/** The chat's glass look for the main button, and the hairline for the other. */
	primary: string;
	secondary: string;
}) {
	const asker = nameOf(r.from);
	const [writing, setWriting] = useState(false);
	const [text, setText] = useState("");
	const { busy, error, run } = useAction(onDone);
	const fieldId = useId();
	const trimmed = text.trim();
	if (held(r)) return <DraftReview request={r} onDone={onDone} />;
	const button =
		"h-8 cursor-pointer rounded-[10px] border-0 px-3.5 font-medium text-[13px] transition-[background-color,color] duration-120 ease-finish disabled:cursor-default disabled:opacity-60";
	return (
		<div className="flex flex-col gap-2">
			{writing ? (
				<form
					className="flex flex-col gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (!trimmed || busy) return;
						void run(async () => {
							await api.requests.answer(r.id, {
								action: "self",
								text: trimmed,
								audience: "asker",
							});
							return `You answered ${asker}.`;
						}, notAnswered);
					}}
				>
					<label htmlFor={fieldId} className="sr-only">
						Answer {asker}
					</label>
					<Textarea
						id={fieldId}
						value={text}
						autoFocus
						maxLength={MAX_ANSWER}
						onChange={(e) => setText(e.target.value)}
						placeholder={`Reply to ${asker}`}
						className="min-h-16 text-[14px]"
					/>
					<div className="flex flex-wrap items-center gap-2">
						<button
							type="submit"
							disabled={busy || !trimmed}
							className={`${button} ${primary}`}
						>
							Send
						</button>
						<button
							type="button"
							disabled={busy}
							onClick={() => setWriting(false)}
							className={`${button} ${secondary}`}
						>
							Cancel
						</button>
						<span className="text-meta text-muted-foreground">
							Only {asker} sees it
						</span>
					</div>
				</form>
			) : (
				<div className="flex flex-wrap items-center gap-2">
					<button
						type="button"
						disabled={busy}
						onClick={() => setWriting(true)}
						className={`${button} ${primary}`}
					>
						Reply
					</button>
					<RequestActions
						request={r}
						busy={busy}
						run={run}
						className={`${button} ${secondary}`}
					/>
				</div>
			)}
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</div>
	);
}
