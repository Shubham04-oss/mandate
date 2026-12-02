import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useId, useRef, useState } from "react";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Avatar, AvatarFallback } from "#/components/ui/avatar.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import {
	type AnswerAudience,
	ApiError,
	api,
	type MemberRequest,
} from "#/lib/api/index.ts";
import { arrowTab, timeLeft } from "#/lib/approvals.ts";
import {
	clock,
	formatWhen,
	scrollBehavior,
	usePref,
} from "#/lib/preferences.ts";
import {
	held,
	isOpen,
	MAX_ANSWER,
	nameOf,
	needsAnswer,
	ordered,
	type RequestTab,
	requestMark,
	requestStatus,
	shownRequest,
	waitsOnMe,
} from "#/lib/requests.ts";
import { DraftReview } from "./request-reply.tsx";

const tabs: { id: RequestTab; label: string }[] = [
	{ id: "inbox", label: "For you" },
	{ id: "sent", label: "Sent by you" },
];

/**
 * Questions between teammates' agents, as list and detail like Approvals: the ones asked of you,
 * which you answer, hand to your agent or decline, and the ones your agent asked for you.
 */
export function RequestList({
	inbox,
	sent,
	chosen,
}: {
	/** Asked of you, or null when they couldn't be loaded. */
	inbox: MemberRequest[] | null;
	sent: MemberRequest[] | null;
	/** The request a link opened (an email's "Answer"), shown whichever tab it's in. */
	chosen?: string;
}) {
	const startTab: RequestTab =
		chosen && sent?.some((r) => r.id === chosen) ? "sent" : "inbox";
	const [tab, setTab] = useState<RequestTab>(startTab);
	const [picked, setPicked] = useState<string | null>(chosen ?? null);
	const items = tab === "inbox" ? inbox : sent;
	const list = items ? ordered(items) : [];
	const shown = shownRequest(list, picked, chosen);
	const linkMissing = !shown && !!chosen && picked === chosen;
	const openCount = needsAnswer(inbox ?? []);
	const tabsId = useId();
	const tabList = useRef<HTMLDivElement>(null);
	const detail = useRef<HTMLElement>(null);
	const pickTab = (t: RequestTab) => {
		setTab(t);
		setPicked(null);
	};

	return (
		<div className="flex flex-1 flex-col gap-4 p-3 sm:p-5 lg:flex-row lg:items-start">
			<section
				aria-labelledby="requests-h"
				className="flex w-full flex-none flex-col gap-3 lg:sticky lg:top-5 lg:w-[340px]"
			>
				<h2 id="requests-h" className="sr-only">
					Requests
				</h2>
				<div
					ref={tabList}
					role="tablist"
					aria-label="Which requests"
					onKeyDown={(e) => {
						const next = arrowTab(
							tabs.map((t) => t.id),
							tab,
							e.key,
						);
						if (!next) return;
						e.preventDefault();
						pickTab(next);
						tabList.current
							?.querySelector<HTMLElement>(`[data-tab="${next}"]`)
							?.focus();
					}}
					className="inline-flex gap-0.5 self-start rounded-full bg-state-hover p-[3px] shadow-hair"
				>
					{tabs.map((t) => (
						<button
							key={t.id}
							type="button"
							role="tab"
							id={`${tabsId}-${t.id}`}
							data-tab={t.id}
							aria-selected={t.id === tab}
							aria-controls={`${tabsId}-panel`}
							tabIndex={t.id === tab ? 0 : -1}
							onClick={() => pickTab(t.id)}
							className={`flex h-7 cursor-pointer items-center gap-1.5 rounded-full border-0 px-3 font-label text-ui transition-[background-color,color,box-shadow] duration-140 ease-finish ${t.id === tab ? "bg-raised text-foreground shadow-raised" : "bg-transparent text-muted-foreground hover:text-foreground"}`}
						>
							{t.label}
							{t.id === "inbox" && openCount ? (
								<span className="grid h-4 min-w-4 place-items-center rounded-full bg-gold-solid px-1 text-gold-ink text-micro tabular-nums leading-none">
									{openCount}
								</span>
							) : null}
						</button>
					))}
				</div>
				<div
					role="tabpanel"
					id={`${tabsId}-panel`}
					aria-labelledby={`${tabsId}-${tab}`}
				>
					{items === null ? (
						<p className="m-0 px-3 py-4 text-muted-foreground text-ui">
							Requests couldn't be loaded. Try again in a moment.
						</p>
					) : list.length === 0 ? (
						<p className="m-0 px-3 py-4 text-muted-foreground text-ui">
							{tab === "inbox"
								? "No one has asked you anything."
								: "Your agent hasn't asked anyone anything."}
						</p>
					) : (
						<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
							{list.map((r) => (
								<li key={r.id}>
									<RequestRow
										request={r}
										tab={tab}
										on={r.id === shown?.id}
										onPick={() => {
											setPicked(r.id);
											// below lg the detail sits under the whole list, out of sight
											if (!window.matchMedia("(min-width: 64rem)").matches)
												requestAnimationFrame(() =>
													detail.current?.scrollIntoView({
														block: "start",
														behavior: scrollBehavior(),
													}),
												);
										}}
									/>
								</li>
							))}
						</ul>
					)}
				</div>
			</section>
			{shown ? (
				<RequestDetail key={shown.id} ref={detail} request={shown} tab={tab} />
			) : linkMissing ? (
				<output className="block flex-1 p-4 text-muted-foreground text-ui">
					This request isn't available. It may have been removed, or it wasn't
					asked of you or by you.
				</output>
			) : null}
		</div>
	);
}

function Initial({ name }: { name: string }) {
	return (
		<Avatar className="size-9">
			<AvatarFallback className="font-label text-meta">
				{name[0] ?? "?"}
			</AvatarFallback>
		</Avatar>
	);
}

/** One request in the list: the question, who asked whom, and where it stands. */
function RequestRow({
	request: r,
	tab,
	on,
	onPick,
}: {
	request: MemberRequest;
	tab: RequestTab;
	on: boolean;
	onPick: () => void;
}) {
	const who = tab === "inbox" ? nameOf(r.from) : `To ${nameOf(r.to)}`;
	return (
		<button
			type="button"
			aria-current={on ? "true" : undefined}
			onClick={onPick}
			className={`flex min-h-13 w-full cursor-pointer items-center gap-3 rounded-row border-0 px-3 py-2 text-left transition-[background-color] duration-140 ease-finish ${on ? "bg-raised shadow-raised" : "bg-transparent hover:bg-hover"}`}
		>
			<StatusMark mark={requestMark(r, tab)} size={18} className="flex-none" />
			<span className="flex min-w-0 flex-1 flex-col gap-0.5">
				<span className="truncate font-label text-foreground text-ui">
					{r.question}
				</span>
				<span className="truncate text-meta text-muted-foreground">
					{who} · {requestStatus(r, tab)}
				</span>
			</span>
			{isOpen(r.state) ? (
				<span className="flex-none text-meta text-muted-foreground tabular-nums">
					{timeLeft(r.expires_at)}
				</span>
			) : null}
		</button>
	);
}

/** The chosen request in full, and what the person can do about it from their side. */
function RequestDetail({
	ref,
	request: r,
	tab,
}: {
	ref?: React.Ref<HTMLElement>;
	request: MemberRequest;
	tab: RequestTab;
}) {
	const timeFormat = usePref(clock);
	const asker = nameOf(r.from);
	const asked = nameOf(r.to, "your teammate");
	const open = isOpen(r.state);
	const heading = "m-0 font-label text-meta text-muted-foreground";
	return (
		<article
			ref={ref}
			aria-label={`Request from ${asker}`}
			className="rim flex min-w-0 flex-1 flex-col gap-6 rounded-window bg-raised p-5 sm:p-7"
		>
			<header className="flex flex-col gap-4">
				<div className="flex items-center gap-3">
					<Initial name={tab === "inbox" ? asker : asked} />
					<div className="flex min-w-0 flex-1 flex-col">
						<span className="truncate font-label text-foreground text-ui">
							{tab === "inbox" ? asker : `You asked ${asked}`}
						</span>
						<span className="truncate text-meta text-muted-foreground tabular-nums">
							Through {nameOf(r.agent, "an agent")} ·{" "}
							{formatWhen(r.created_at, timeFormat)}
						</span>
					</div>
					<span
						className={`inline-flex h-[22px] flex-none items-center gap-1 rounded-full px-2 font-label text-meta tabular-nums leading-none ${open && tab === "inbox" && waitsOnMe(r) ? "bg-gold-soft text-foreground shadow-ring-gold" : "bg-state-selected text-soft-foreground shadow-hair"}`}
					>
						{open ? timeLeft(r.expires_at) : requestStatus(r, tab)}
					</span>
				</div>
				<h3
					tabIndex={-1}
					className="m-0 whitespace-pre-wrap text-title [overflow-wrap:anywhere]"
				>
					{r.question}
				</h3>
			</header>

			{r.answer ? (
				<section className="flex flex-col gap-1.5">
					<h4 className={heading}>
						Answer ·{" "}
						{r.answer.audience === "thread"
							? "everyone in the thread sees it"
							: `only ${tab === "inbox" ? asker : "you"} ${tab === "inbox" ? "sees" : "see"} it`}
						{/* `path` is the asked member's alone */}
						{tab === "inbox" && r.answer.path === "auto"
							? " · your agent sent it at once: it used nothing private to you"
							: ""}
					</h4>
					<p className="m-0 whitespace-pre-wrap text-body [overflow-wrap:anywhere]">
						{r.answer.text}
					</p>
				</section>
			) : null}

			{tab === "inbox" && r.state === "waiting" ? (
				<AnswerForm request={r} />
			) : tab === "inbox" && held(r) ? (
				<section className="flex flex-col gap-3 border-border border-t pt-5">
					<p className="m-0 text-body text-soft-foreground">
						Your agent drafted an answer that uses something private to you, so
						it waits for you.
					</p>
					<DraftReview request={r} />
					{r.conversation ? (
						<Link
							to="/agent/$conversationId"
							params={{ conversationId: r.conversation }}
							className="w-fit text-soft-foreground text-ui underline underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground"
						>
							Open the drafting chat
						</Link>
					) : null}
				</section>
			) : r.state === "working" ? (
				<section className="flex flex-col gap-2 border-border border-t pt-5">
					<p className="m-0 text-body text-soft-foreground">
						{tab === "inbox"
							? "Your agent is drafting an answer. If it uses nothing private to you, it goes at once; otherwise it waits here for you."
							: `${asked} handed it to their agent. An answer that uses nothing private to ${asked} comes straight back; anything else waits for ${asked} first.`}
					</p>
					{tab === "inbox" && r.conversation ? (
						<Link
							to="/agent/$conversationId"
							params={{ conversationId: r.conversation }}
							className="w-fit text-soft-foreground text-ui underline underline-offset-2 transition-[color] duration-120 ease-finish hover:text-foreground"
						>
							Open the draft
						</Link>
					) : null}
					{tab === "sent" ? <CancelButton request={r} /> : null}
				</section>
			) : tab === "sent" && open ? (
				<section className="flex flex-col gap-3 border-border border-t pt-5">
					<p className="m-0 text-body text-soft-foreground">
						Your agent picks this up again once {asked} answers, and tells you
						in the chat it came from.
					</p>
					<CancelButton request={r} />
				</section>
			) : null}
		</article>
	);
}

/** Answer in your own words, hand it to your agent, or say no. */
function AnswerForm({ request: r }: { request: MemberRequest }) {
	const router = useRouter();
	const navigate = useNavigate();
	const asker = nameOf(r.from);
	const [text, setText] = useState("");
	const [audience, setAudience] = useState<AnswerAudience>("asker");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const fieldId = useId();
	const run = async (act: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await act();
			void router.invalidate();
		} catch (e) {
			// the core says why: settled already, or the answer looked like instructions
			setError(
				e instanceof ApiError ? e.message : "Something went wrong. Try again.",
			);
		} finally {
			setBusy(false);
		}
	};
	const trimmed = text.trim();
	return (
		<section className="flex flex-col gap-3 border-border border-t pt-5">
			<label
				htmlFor={fieldId}
				className="font-label text-meta text-muted-foreground"
			>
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
						run(() =>
							api.requests.answer(r.id, {
								action: "self",
								text: trimmed,
								audience,
							}),
						)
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
						})
					}
				>
					Let my agent draft it
				</Button>
				<Button
					variant="ghost"
					disabled={busy}
					onClick={() => run(() => api.requests.decline(r.id))}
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

function CancelButton({ request: r }: { request: MemberRequest }) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	return (
		<>
			<Button
				variant="outline"
				className="w-fit"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					setError(null);
					try {
						await api.pending.cancel(r.id);
						void router.invalidate();
					} catch (e) {
						setError(
							e instanceof ApiError
								? e.message
								: "Something went wrong. Try again.",
						);
					} finally {
						setBusy(false);
					}
				}}
			>
				Cancel request
			</Button>
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</>
	);
}
