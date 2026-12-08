import { useRouter } from "@tanstack/react-router";
import { useEffect, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { AgentText, StreamedText } from "#/components/agent/agent-text.tsx";
import {
	appsUsed,
	codeOf,
	useShareActivity,
} from "#/components/agent/chat-activity.tsx";
import { ChatHeader } from "#/components/agent/chat-header.tsx";
import { Composer } from "#/components/agent/composer.tsx";
import {
	ContinuedFrom,
	ContinueHere,
	takeCarried,
} from "#/components/agent/continue-here.tsx";
import { RunOnPicker } from "#/components/agent/run-on.tsx";
import { TeammateAsk } from "#/components/agent/teammate-ask.tsx";
import { ToolRunLine } from "#/components/agent/tool-run.tsx";
import { useStartConversation } from "#/components/agent/use-start-conversation.ts";
import { Confirmation } from "#/components/ai-elements/confirmation.tsx";
import {
	Conversation as ChatScroll,
	ConversationContent,
	ConversationScrollButton,
} from "#/components/ai-elements/conversation.tsx";
import { Message, MessageContent } from "#/components/ai-elements/message.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { AskCard } from "#/components/rooms/agent-cards.tsx";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	alertVariants,
} from "#/components/ui/alert.tsx";
import { Button } from "#/components/ui/button.tsx";
import { lengthBucket, track } from "#/lib/analytics.ts";
import {
	type Agent,
	ApiError,
	type Approval,
	api,
	type Conversation,
	type MemberRequest,
} from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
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
	chatChangeError,
	continueReason,
	currentAsks,
	emptyView,
	replyEnded,
	seenLive,
	shownState,
	toolTitle,
	turnGoing,
} from "#/lib/conversation.ts";
import { type Listening, listen } from "#/lib/conversation-stream.ts";
import { localSources, pickedSource, sourceName } from "#/lib/local-sources.ts";
import {
	clearLiveTurn,
	runningIn,
	sendLocal,
	useLiveTurn,
} from "#/lib/local-turn.ts";
import { runState } from "#/lib/run-state.ts";
import { sourcesOf } from "#/lib/sources.ts";

/**
 * A conversation with your agent: the words, and what your agent did between them, in one column;
 * an ask for your OK is decided right where it comes up. Everything shown comes from the core's
 * event stream.
 */
export function ConversationView({
	conversation,
	bot = null,
	agent = null,
	asks = [],
	agents = [],
}: {
	conversation: Conversation;
	/** The team bot this chat speaks to, by name; null for your own agent. */
	bot?: string | null;
	/** The agent this chat speaks to, for its name and character in the head. */
	agent?: Pick<Agent, "id" | "name" | "avatar"> | null;
	/** Teammates' questions waiting on you that belong in this chat (see asksInChat). */
	asks?: MemberRequest[];
	/** The agents you can see, for an asking teammate's agent's character. */
	agents?: Pick<Agent, "id" | "avatar">[];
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
	// the core's log in the AI SDK's shape, which the chat's elements render
	const messages = toMessages(view);
	const approvals = approvalsById(view.steps);
	// what the agent did here, for the right sidebar's view of this chat
	const replies = messages
		.filter((m) => m.role === "assistant")
		.map(replyText)
		.join("\n");
	useShareActivity({
		steps: view.steps.map(({ key, tool, status, session }) => ({
			key,
			tool,
			status,
			session,
		})),
		sources: sourcesOf(replies),
		code: codeOf(replies),
		apps: appsUsed(view.steps.map((st) => st.tool)),
	});
	const status = runState(state, {
		steps: view.steps,
		asks: currentAsks(view),
	});

	// A local app's reply as it streams in, until the core's stored reply takes its place.
	const turn = useLiveTurn(conversation.id);
	const answered = view.lines.at(-1)?.kind !== "you";
	useEffect(() => {
		if (turn && !turn.running && answered) clearLiveTurn(conversation.id);
	}, [turn, answered, conversation.id]);
	const streaming = turn?.text && !answered ? turn : null;

	const start = useStartConversation();
	const router = useRouter();
	const firstAsk =
		view.lines.find((l) => l.kind === "you")?.text ?? conversation.title;
	// The core says so only when a reply is refused; from then on it can only be continued.
	const [ended, setEnded] = useState(false);
	// The reply an ended chat refused, kept for the chat that continues it.
	const [unsent, setUnsent] = useState<string>();
	// Words carried here from the ended chat this one continues.
	const [carried] = useState(() => takeCarried(conversation.id));
	const continues = continueReason(conversation.channel, state, ended);

	const send = async (text: string) => {
		const picked = pickedSource();
		if (!picked) return sendToCore(text);
		return sendLocal({
			...picked,
			message: text,
			conversation: conversation.id,
			onStarted: () => {
				track("message_sent", { length: lengthBucket(text), first: false });
				stream.current?.resume();
			},
			fallback: () => sendToCore(text),
			say: (t) => toast(t),
		});
	};
	const sendToCore = async (text: string) => {
		try {
			await api.conversations.send(conversation.id, text);
			track("message_sent", { length: lengthBucket(text), first: false });
			// The stream closed when the last turn ended; this one needs it again.
			stream.current?.resume();
			return true;
		} catch (e) {
			if (replyEnded(e)) {
				setUnsent(text);
				setEnded(true);
			} else
				toast(
					e instanceof ApiError
						? e.message
						: "Something went wrong. Try again.",
				);
			return false;
		}
	};
	const stop = async () => {
		// a turn on the person's own app stops on the Mac
		if (runningIn(conversation.id)) {
			await localSources()?.cancel();
			return;
		}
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
		<div className="flex min-h-0 flex-1">
			<section
				aria-label={conversation.title}
				className="flex min-h-0 min-w-0 flex-1 flex-col"
			>
				<header className="flex h-[84px] flex-none items-center justify-center px-5">
					<ChatHeader
						name={agent?.name ?? bot ?? "Your agent"}
						character={avatarFor(
							agent ?? { id: conversation.agent?.id ?? conversation.id },
						)}
						status={status}
						title={conversation.title}
						onRename={async (title) => {
							try {
								await api.conversations.update(conversation.id, { title });
								// the sidebar's recent chats and this head read the new name
								await router.invalidate();
							} catch (e) {
								toast(chatChangeError(e));
							}
						}}
					/>
				</header>
				{/* only the messages scroll; the head and the composer stay put */}
				<ChatScroll>
					<ConversationContent className="mx-auto box-content max-w-[680px] px-4 pt-4 pb-6 sm:px-10">
						{conversation.continued_from ? (
							<ContinuedFrom from={conversation.continued_from} />
						) : null}
						<ChatMessages
							messages={messages}
							failed={failed}
							isLive={isLive}
							approvals={approvals}
						/>
						{streaming ? (
							<Message from="assistant">
								<LocalReply
									app={sourceName(`local_${streaming.source}`)}
									text={streaming.text}
									caret={streaming.running}
								/>
							</Message>
						) : null}
						{asks.map((r) => (
							<TeammateAsk key={r.id} request={r} agents={agents} />
						))}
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
				<div className="relative flex-none px-4 pt-2 pb-6 sm:px-10">
					<div className="mx-auto max-w-[680px]">
						{failed ? (
							<div className="flex flex-wrap items-center gap-3 rounded-[22px] g2 surface-card py-3 pr-3 pl-5 [&_[data-slot=button]]:h-[38px] [&_[data-slot=button]]:rounded-[16px]">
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
								unsent={unsent}
								onStop={
									turnGoing(state) || state === "expired" ? stop : undefined
								}
							/>
						) : (
							<Composer
								label={`Reply to ${agent?.name ?? bot ?? "your agent"}`}
								placeholder={`Reply to ${agent?.name ?? bot ?? "your agent"}`}
								onSend={send}
								initial={carried}
								working={
									state === "working" ||
									state === "waiting" ||
									state === "expired"
								}
								onStop={stop}
								before={<RunOnPicker />}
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
	failed,
	isLive,
	approvals,
	decideHere = true,
}: {
	messages: ChatMessage[];
	failed: boolean;
	isLive: (key: string) => boolean;
	approvals: Map<string, Approval>;
	/** False beside a room or DM: an ask for your OK opens on Needs you instead. */
	decideHere?: boolean;
}) {
	return messages.map((m) => (
		<Message key={m.id} from={m.role === "user" ? "user" : "assistant"}>
			{groupParts(m.parts).map((g) => {
				// what the agent did between its words: one quiet line, opening in place
				if ("type" in g) return <ToolRunLine key={`${m.id}:${g.at}`} run={g} />;
				return (
					<MessagePart
						key={`${m.id}:${g.at}`}
						part={g.part}
						from={m.role}
						failed={failed}
						live={isLive(`${m.id}:${g.at}`)}
						approvals={approvals}
						decideHere={decideHere}
					/>
				);
			})}
		</Message>
	));
}

/** One part of a message: words, something your agent did, an ask for your OK, or a failure. */
function MessagePart({
	part,
	from,
	failed,
	live,
	approvals,
	decideHere,
}: {
	part: ChatPart;
	from: "user" | "assistant" | "system";
	failed: boolean;
	/** A reply that just arrived, rather than one replayed from before. */
	live: boolean;
	approvals: Map<string, Approval>;
	decideHere: boolean;
}) {
	if (part.type === "text") {
		if (from === "user")
			return <MessageContent from="user">{part.text}</MessageContent>;
		const app = sourceName(
			part.providerMetadata?.mandate?.source as string | undefined,
		);
		if (!app) return <StreamedText text={part.text} live={live} />;
		// its words already streamed in from the Mac app, so they show whole
		return <LocalReply app={app} text={part.text} />;
	}
	if (part.type === "data-notice")
		return (
			<p className="m-0 text-muted-foreground text-ui">{part.data.text}</p>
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
	if (part.type !== "dynamic-tool") return null;
	// an ask for your OK stays in the chat; every other step lives in the panel, as the artboard
	const approval = part.approval ? approvals.get(part.approval.id) : undefined;
	if (approval && part.state === "approval-requested")
		return decideHere ? (
			<Confirmation part={part} approval={approval} />
		) : (
			<AskCard
				ask={{
					approval: approval.id,
					title: toolTitle(approval.tool),
					detail: "Needs your OK",
					answered: null,
				}}
			/>
		);
	return null;
}

/** A reply from one of the person's own AI apps, its name in a small muted line above it. */
function LocalReply({
	app,
	text,
	caret = false,
}: {
	app?: string;
	text: string;
	caret?: boolean;
}) {
	return (
		<div className="flex flex-col gap-1">
			<span className="text-meta text-muted-foreground">{app}</span>
			<AgentText text={text} caret={caret} />
		</div>
	);
}
