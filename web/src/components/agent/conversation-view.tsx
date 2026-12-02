import { Link, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { Fragment, useEffect, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { StreamedText } from "#/components/agent/agent-text.tsx";
import {
	appsUsed,
	SourcesLine,
	useShareActivity,
} from "#/components/agent/chat-activity.tsx";
import { Composer } from "#/components/agent/composer.tsx";
import {
	ContinuedFrom,
	ContinueHere,
} from "#/components/agent/continue-here.tsx";
import { DocumentCard } from "#/components/agent/document-card.tsx";
import { StateMark } from "#/components/agent/marks.tsx";
import { Thinking, useTurnStart } from "#/components/agent/thinking.tsx";
import { TitleField } from "#/components/agent/title-field.tsx";
import { useStartConversation } from "#/components/agent/use-start-conversation.ts";
import {
	Confirmation,
	decidedNote,
} from "#/components/ai-elements/confirmation.tsx";
import {
	Conversation as ChatScroll,
	ConversationContent,
	ConversationScrollButton,
} from "#/components/ai-elements/conversation.tsx";
import { Message, MessageContent } from "#/components/ai-elements/message.tsx";
import { isOpenPart, Tool, ToolRun } from "#/components/ai-elements/tool.tsx";
import { InHeader } from "#/components/app/header-slot.tsx";
import { RunStateBadge } from "#/components/app/run-state-badge.tsx";
import { AgentMark } from "#/components/icons/agent-mark.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	alertVariants,
} from "#/components/ui/alert.tsx";
import { Button, buttonVariants } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { lengthBucket, track } from "#/lib/analytics.ts";
import {
	ApiError,
	type Approval,
	api,
	type Conversation,
} from "#/lib/api/index.ts";
import {
	approvalsById,
	type ChatMessage,
	type ChatPart,
	groupParts,
	replyText,
	toMessages,
} from "#/lib/chat-messages.ts";
import {
	applyEvent,
	approvalState,
	type BrowserLink,
	browserLinks,
	chatChangeError,
	continueReason,
	currentAsks,
	emptyView,
	replyEnded,
	seenLive,
	shownState,
	turnGoing,
} from "#/lib/conversation.ts";
import { type Listening, listen } from "#/lib/conversation-stream.ts";
import {
	activityOpen,
	agentSidebarExpanded,
	toolsExpanded,
	writePref,
} from "#/lib/preferences.ts";
import { type RunStatus, runState } from "#/lib/run-state.ts";
import { sourcesOf } from "#/lib/sources.ts";

/**
 * A conversation with your agent: the words, and what your agent did between them, in one column;
 * an ask for your OK is decided right where it comes up. Everything shown comes from the core's
 * event stream.
 */
export function ConversationView({
	conversation,
	conversations,
	bot = null,
}: {
	conversation: Conversation;
	conversations: Conversation[];
	/** The team bot this chat speaks to, by name; null for your own agent. */
	bot?: string | null;
}) {
	const [view, dispatch] = useReducer(applyEvent, emptyView);
	const [lost, setLost] = useState(false);
	const stream = useRef<Listening | null>(null);
	useEffect(() => {
		const listening = listen(conversation.id, dispatch, { onLost: setLost });
		stream.current = listening;
		// A hidden page holds none of the core's streams; it picks up where it was when shown again.
		const onVisibility = () =>
			document.hidden ? listening.pause() : listening.resume();
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			listening.stop();
			stream.current = null;
		};
	}, [conversation.id]);

	// Failed means the agent never started: the stream can't say so, the list can.
	const failed = conversation.state === "failed";
	const state = failed
		? "failed"
		: shownState(view.state ?? conversation.state, view);
	// Redraw when the next ask runs out, so its Approve and Deny don't outlive it.
	const [, redraw] = useReducer((n: number) => n + 1, 0);
	useEffect(() => {
		const ends = currentAsks(view)
			.filter((a) => approvalState(a) === "pending")
			.map((a) => Date.parse(a.expires_at));
		if (ends.length === 0) return;
		const t = setTimeout(
			redraw,
			Math.max(0, Math.min(...ends) - Date.now()) + 50,
		);
		return () => clearTimeout(t);
	}, [view]);

	// A fresh stream replays the whole chat in one quick burst. Once it goes quiet, whatever
	// arrives next is new, and a new reply writes itself out; replayed ones show whole.
	const settled = useRef(false);
	const live = useRef(new Map<string, boolean>());
	const heard = view.lines.length + view.steps.length > 0;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each new event restarts the quiet
	useEffect(() => {
		// a slow stream must not settle before its replay starts, or the whole history would type out
		if (settled.current || !heard) return;
		const t = setTimeout(() => {
			settled.current = true;
		}, 400);
		return () => clearTimeout(t);
	}, [view]);
	const isLive = (key: string) => seenLive(live.current, key, settled.current);
	const turnBegan = useTurnStart(conversation, view.lines, settled.current);
	// the core's log in the AI SDK's shape, which the chat's elements render
	const messages = toMessages(view);
	const approvals = approvalsById(view.steps);
	// what the agent did here, for the right sidebar's view of this chat
	useShareActivity({
		steps: view.steps.map(({ key, tool, status }) => ({ key, tool, status })),
		sources: sourcesOf(
			messages
				.filter((m) => m.role === "assistant")
				.map(replyText)
				.join("\n"),
		),
		apps: appsUsed(view.steps.map((st) => st.tool)),
	});
	const browser = browserLinks(view.steps);

	const start = useStartConversation();
	const firstAsk =
		view.lines.find((l) => l.kind === "you")?.text ?? conversation.title;
	// The core says so only when a reply is refused; from then on it can only be continued.
	const [ended, setEnded] = useState(false);
	const continues = continueReason(conversation.channel, state, ended);

	const send = async (text: string) => {
		try {
			await api.conversations.send(conversation.id, text);
			track("message_sent", { length: lengthBucket(text), first: false });
			// The stream closed when the last turn ended; this one needs it again.
			stream.current?.resume();
			return true;
		} catch (e) {
			if (replyEnded(e)) setEnded(true);
			else
				toast(
					e instanceof ApiError
						? e.message
						: "Something went wrong. Try again.",
				);
			return false;
		}
	};
	const stop = async () => {
		try {
			await api.conversations.cancel(conversation.id);
			track("conversation_stopped");
			// A stopped wait ends with a `done` the stream must be open to hear.
			stream.current?.resume();
		} catch (e) {
			toast(
				e instanceof ApiError ? e.message : "Something went wrong. Try again.",
			);
		}
	};

	return (
		<div className="flex min-h-0 flex-1 p-2">
			<section
				aria-label={conversation.title}
				className="flex min-h-0 min-w-0 flex-1 flex-col"
			>
				{/* the chat's title and switcher sit in the app's header, so the chat is only the chat */}
				<InHeader>
					<Switcher
						current={conversation}
						conversations={conversations}
						bot={bot}
						status={runState(state, {
							steps: view.steps,
							asks: currentAsks(view),
						})}
					/>
				</InHeader>
				{/* only the messages scroll; the switcher and the composer stay put */}
				<ChatScroll>
					<ConversationContent className="mx-auto max-w-[620px] px-3 pt-8 pb-7 sm:box-content sm:px-7 sm:pt-10">
						{conversation.continued_from ? (
							<ContinuedFrom from={conversation.continued_from} />
						) : null}
						<ChatMessages
							messages={messages}
							going={turnGoing(state)}
							failed={failed}
							isLive={isLive}
							approvals={approvals}
							browser={browser}
						/>
						{state === "working" ? (
							<Thinking steps={view.steps} since={turnBegan} />
						) : null}
						{state === "expired" ? (
							<p className="m-0 text-muted-foreground text-ui">
								No one gave the OK in time. Stop this, then ask again.
							</p>
						) : null}
						{lost ? (
							<output className={alertVariants()}>
								<StatusMark mark="lost" size={18} />
								<AlertTitle>Lost touch with your agent</AlertTitle>
								<AlertDescription>
									It tries again when you send a message or come back to this
									page.
								</AlertDescription>
							</output>
						) : null}
					</ConversationContent>
					<ConversationScrollButton />
				</ChatScroll>
				<div className="relative -mt-6 flex-none bg-linear-to-t from-60% from-canvas to-transparent px-3 pt-6 pb-3.5 sm:px-7">
					<div className="mx-auto max-w-[620px]">
						{failed ? (
							<div className="rim-lift flex flex-wrap items-center gap-3 rounded-window bg-raised py-3 pr-3 pl-[18px]">
								<span className="flex-1 text-soft-foreground text-ui">
									This conversation can't take a reply. Start again with the
									same words as a new one.
								</span>
								<Button onClick={() => start(firstAsk)}>Start again</Button>
							</div>
						) : continues ? (
							<ContinueHere
								conversation={conversation}
								reason={continues}
								onStop={
									turnGoing(state) || state === "expired" ? stop : undefined
								}
							/>
						) : (
							<Composer
								label="Reply to your agent"
								placeholder="Reply to your agent"
								onSend={send}
								working={
									state === "working" ||
									state === "waiting" ||
									state === "expired"
								}
								onStop={stop}
							/>
						)}
					</div>
				</div>
			</section>
		</div>
	);
}

/** The chat's messages, each with its parts. */
export function ChatMessages({
	messages,
	going,
	failed,
	isLive,
	approvals,
	browser,
}: {
	messages: ChatMessage[];
	/** The current turn is still going. */
	going: boolean;
	failed: boolean;
	isLive: (key: string) => boolean;
	approvals: Map<string, Approval>;
	/** Each browser step's link to its session's page, by the step's key. */
	browser: Map<string, BrowserLink>;
}) {
	return messages.map((m, n) => (
		<Message key={m.id} from={m.role === "user" ? "user" : "assistant"}>
			{groupParts(m.parts).map((g) => {
				// only the last message is the current turn; an earlier turn's open step really died
				const now = going && n === messages.length - 1;
				if ("type" in g) {
					// a step under way is said by the thinking line; one left open when the turn ended shows
					const shown = now ? g.parts.filter((p) => !isOpenPart(p)) : g.parts;
					return (
						// keyed where the run starts, so a new call swaps into the same line
						<Fragment key={`${m.id}:${g.at}`}>
							<ToolRun
								parts={shown}
								unfinished={!now}
								linkFor={(p) => browser.get(p.toolCallId)}
								noteFor={(p) =>
									p.approval && approvals.has(p.approval.id)
										? decidedNote(p)
										: undefined
								}
							/>
							{/* the pages the run's calls read, as cards under its line */}
							{g.documents.map((d) => (
								<DocumentCard key={d.id} document={d} />
							))}
						</Fragment>
					);
				}
				return (
					<MessagePart
						key={`${m.id}:${g.at}`}
						part={g.part}
						from={m.role}
						failed={failed}
						live={isLive(`${m.id}:${g.at}`)}
						going={now}
						approvals={approvals}
						browser={browser}
					/>
				);
			})}
			{/* a finished reply's pages in one short line; the right sidebar lists them */}
			{m.role === "assistant" && !(going && n === messages.length - 1) ? (
				<SourcesLine sources={sourcesOf(replyText(m))} onOpen={showActivity} />
			) : null}
		</Message>
	));
}

/** Opens the right sidebar, where this chat's sources, steps and apps are listed. */
function showActivity() {
	writePref(toolsExpanded, true);
	writePref(agentSidebarExpanded, false);
	writePref(activityOpen, true);
}

/** One part of a message: words, something your agent did, an ask for your OK, or a failure. */
function MessagePart({
	part,
	from,
	failed,
	live,
	going,
	approvals,
	browser,
}: {
	part: ChatPart;
	from: "user" | "assistant" | "system";
	failed: boolean;
	/** A reply that just arrived, rather than one replayed from before. */
	live: boolean;
	/** The turn is still going, so its open step is said by the thinking line instead. */
	going: boolean;
	approvals: Map<string, Approval>;
	browser: Map<string, BrowserLink>;
}) {
	if (part.type === "text")
		return from === "user" ? (
			<MessageContent from="user">{part.text}</MessageContent>
		) : (
			<StreamedText text={part.text} live={live} />
		);
	if (part.type === "data-error")
		return (
			<Alert variant="destructive">
				<StatusMark mark="error" size={18} />
				<AlertTitle>
					{failed
						? "Your agent couldn't start on this."
						: "Your agent couldn't finish."}
				</AlertTitle>
				<AlertDescription>{part.data.text}</AlertDescription>
			</Alert>
		);
	if (part.type === "data-withheld")
		return (
			<div className={alertVariants()}>
				<StatusMark mark="info" size={18} className="text-muted-foreground" />
				<AlertDescription>
					A message was held back by the safety check.
				</AlertDescription>
			</div>
		);
	if (part.type === "data-document")
		return <DocumentCard document={part.data} />;
	if (part.type !== "dynamic-tool") return null;
	const approval = part.approval ? approvals.get(part.approval.id) : undefined;
	if (approval && part.state === "approval-requested")
		return <Confirmation part={part} approval={approval} />;
	// a step under way is said by the thinking line; one left open when the turn ended still shows
	if (going && isOpenPart(part)) return null;
	return (
		<Tool
			part={part}
			unfinished={!going}
			note={approval ? decidedNote(part) : undefined}
			link={browser.get(part.toolCallId)}
		/>
	);
}

/**
 * The conversation's title opens the others, and Rename, which edits the title in place; the
 * pencil starts a new one.
 */
export function Switcher({
	current,
	conversations,
	bot = null,
	status,
}: {
	current: Conversation;
	conversations: Conversation[];
	/** The team bot this chat speaks to, named before the title; null for your own agent. */
	bot?: string | null;
	/** How this chat's run stands, in the words Home and Activity use. */
	status?: RunStatus;
}) {
	const router = useRouter();
	const [renaming, setRenaming] = useState(false);
	// the new title while it saves, so the old one doesn't come back until the page reloads
	const [saving, setSaving] = useState<string | null>(null);
	const field = useRef<HTMLInputElement>(null);
	const rename = async (title: string | null) => {
		setRenaming(false);
		if (!title) return;
		setSaving(title);
		try {
			await api.conversations.update(current.id, { title });
			await router.invalidate();
		} catch (e) {
			// only the owner may rename it; anyone else keeps the title it had
			toast(chatChangeError(e));
		} finally {
			setSaving(null);
		}
	};
	return (
		<div className="flex h-9 min-w-0 items-center gap-1">
			{renaming ? (
				<TitleField
					inputRef={field}
					title={current.title}
					label="Chat title"
					onDone={(t) => void rename(t)}
					className="w-[420px] min-w-0 shrink font-label text-body"
				/>
			) : (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							// shrinks, so a long title truncates instead of pushing the pencil off a phone
							<Button
								variant="ghost"
								className="h-8 min-w-0 max-w-[min(420px,100%)] shrink gap-1.5 rounded-item px-2.5 font-label text-body text-foreground hover:bg-hover"
							/>
						}
					>
						<AgentMark size={18} />
						{/* a phone has room for one name: the bot's; the title is in this menu */}
						{bot ? (
							<span className="min-w-0 truncate sm:max-w-[50%] sm:shrink-0 sm:text-muted-foreground">
								{bot}
								<span className="max-sm:hidden"> ·</span>
							</span>
						) : null}
						<span className={cn("truncate", bot && "max-sm:hidden")}>
							{saving ?? current.title}
						</span>
						<Icon
							name="chevron-right"
							size={14}
							className="rotate-90 text-muted-foreground"
						/>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="center"
						className="w-80"
						// Rename puts a field where the title was; focus goes there, not back to the title
						finalFocus={() => field.current ?? true}
					>
						<DropdownMenuItem onClick={() => setRenaming(true)}>
							<Icon name="pencil" size={14} strokeWidth={1.8} />
							Rename
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						{conversations.map((c) => (
							<DropdownMenuItem
								key={c.id}
								render={
									<Link
										to="/agent/$conversationId"
										params={{ conversationId: c.id }}
									/>
								}
								className={
									c.id === current.id
										? "bg-state-selected text-foreground"
										: undefined
								}
							>
								<span className="flex-1 truncate">{c.title}</span>
								<StateMark state={c.state} />
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>
			)}
			{status ? <RunStateBadge status={status} className="px-1" /> : null}
			{current.started_by ? (
				<span className="truncate text-meta text-muted-foreground">
					{current.started_by === "trigger"
						? "Started by a trigger"
						: "Started by a schedule"}
				</span>
			) : null}
			{/* A link, not a button: it goes somewhere. */}
			<Link
				to="/agent"
				aria-label="New conversation"
				className={cn(
					buttonVariants({ variant: "ghost", size: "icon" }),
					"size-8 rounded-full text-muted-foreground hover:bg-hover hover:text-foreground",
				)}
			>
				<Icon name="pencil" size={18} strokeWidth={1.8} />
			</Link>
		</div>
	);
}
