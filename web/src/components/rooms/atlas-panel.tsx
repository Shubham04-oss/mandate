import { Link } from "@tanstack/react-router";
import { useEffect, useReducer, useRef, useState } from "react";
import { toast } from "sonner";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { Composer } from "#/components/agent/composer.tsx";
import { ChatMessages } from "#/components/agent/conversation-view.tsx";
import {
	Conversation as ChatScroll,
	ConversationContent,
} from "#/components/ai-elements/conversation.tsx";
import { botState } from "#/components/app/sidebar/team-model.ts";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { lengthBucket, track } from "#/lib/analytics.ts";
import {
	type Agent,
	ApiError,
	api,
	type Conversation,
} from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
import { approvalsById, toMessages } from "#/lib/chat-messages.ts";
import {
	applyEvent,
	emptyView,
	seenLive,
	shownState,
} from "#/lib/conversation.ts";
import { type Listening, listen } from "#/lib/conversation-stream.ts";
import { threadChat, usePref, writePref } from "#/lib/preferences.ts";
import { askAbout, panelStarters, withoutAbout } from "#/lib/rooms.ts";

const iconButton =
	"grid size-[30px] flex-none cursor-pointer place-items-center rounded-[9px] g2 border-0 bg-transparent text-muted-foreground no-underline outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60";

// the core's reason when it gave one, else what failed
const failure = (e: unknown, fallback: string) =>
	toast(e instanceof ApiError ? e.message : fallback);
const notSent = "Couldn't send your message. Try again.";

/**
 * Atlas beside a room or a DM (ORY-238): a chat with the viewer's agent about it, kept per thread so
 * it is there when they come back. A room also shows its team's bots until the chat starts.
 * ponytail: "Atlas suggests" comes with ORY-239, and "Shown to you" once the core has data for it.
 */
export function AtlasPanel({
	agent,
	about,
	kind,
	thread,
	viewer,
	bots,
	onClose,
}: {
	/** The viewer's own agent; null when they have none yet. */
	agent: Agent | null;
	/** `#room` or the person's name. */
	about: string;
	kind: "room" | "dm";
	/** The room's or DM's id, which the chat beside it is kept under. */
	thread: string;
	viewer: string;
	bots: Agent[];
	onClose: () => void;
}) {
	const name = agent?.name ?? "Your agent";
	const pref = threadChat(viewer, thread);
	const chatId = usePref(pref);
	const [chat, setChat] = useState<Conversation | null>(null);

	// the chat kept for this thread, once; one that is gone starts the panel afresh
	useEffect(() => {
		if (!chatId) return setChat(null);
		let live = true;
		api.conversations.get(chatId).then(
			(c) => live && setChat(c),
			(e) => {
				if (live && e instanceof ApiError && e.code === "not_found")
					writePref(pref, "");
			},
		);
		return () => {
			live = false;
		};
	}, [chatId, pref]);

	const start = async (text: string) => {
		try {
			const c = await api.conversations.start(askAbout(text, about));
			track("message_sent", { length: lengthBucket(text), first: true });
			setChat(c);
			writePref(pref, c.id);
			return true;
		} catch (e) {
			failure(e, notSent);
			return false;
		}
	};

	const shown = chat && chat.id === chatId ? chat : null;
	return (
		<aside
			aria-label={name}
			className="surface-panel flex min-h-0 w-[360px] flex-none flex-col"
		>
			<div className="flex h-[76px] flex-none items-center gap-3 pr-3 pl-5 shadow-[inset_0_-0.5px_0_var(--hair)]">
				<AgentAvatar
					character={agent ? avatarFor(agent) : "planet-pal"}
					size={44}
					className="drop-shadow-character"
				/>
				<div className="min-w-0 flex-1">
					<p className="m-0 truncate font-semibold text-[15px] text-foreground tracking-[-0.01em]">
						{name}
					</p>
					<p className="m-0 truncate text-[12.5px] text-muted-foreground">
						Watching {about}
					</p>
				</div>
				{shown ? (
					<>
						<button
							type="button"
							onClick={() => writePref(pref, "")}
							aria-label={`New chat with ${name}`}
							title="New chat"
							className={iconButton}
						>
							<Icon name="plus" size={16} strokeWidth={1.5} />
						</button>
						<Link
							to="/agent/$conversationId"
							params={{ conversationId: shown.id }}
							aria-label="Open the full chat"
							title="Open the full chat"
							className={iconButton}
						>
							<Icon name="maximize" size={15} strokeWidth={1.5} />
						</Link>
					</>
				) : null}
				<button
					type="button"
					onClick={onClose}
					aria-label={`Close ${name}`}
					className={iconButton}
				>
					<Icon name="close" size={16} strokeWidth={1.5} />
				</button>
			</div>
			{shown ? (
				<SideChat
					key={shown.id}
					conversation={shown}
					name={name}
					about={about}
				/>
			) : (
				<>
					<div className="flex min-h-0 flex-1 flex-col gap-[22px] overflow-y-auto px-4 pt-[18px] pb-3 [scrollbar-width:none]">
						{kind === "room" && bots.length ? <Bots bots={bots} /> : null}
						<div className="mt-auto flex flex-col gap-1.5">
							<p className="m-0 px-1 pb-1 text-[12.5px] text-muted-foreground">
								Ask {name} about {about}
							</p>
							{panelStarters(kind, about).map((s) => (
								<button
									key={s}
									type="button"
									onClick={() => void start(s)}
									className="cursor-pointer rounded-[10px] g2 border-0 bg-transparent px-3 py-2 text-left text-[13.5px] text-soft-foreground shadow-hair outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
								>
									{s}
								</button>
							))}
						</div>
					</div>
					<div className="flex-none px-4 pt-1 pb-4">
						<Composer
							label={`Ask ${name} about ${about}`}
							placeholder={`Ask ${name} about ${about}`}
							onSend={start}
						/>
					</div>
				</>
			)}
		</aside>
	);
}

/** The chat itself, from the core's stream: the words, and asks for an OK that open on Needs you. */
function SideChat({
	conversation,
	name,
	about,
}: {
	conversation: Conversation;
	name: string;
	about: string;
}) {
	const [view, dispatch] = useReducer(applyEvent, emptyView);
	const stream = useRef<Listening | null>(null);
	useEffect(() => {
		const listening = listen(conversation.id, dispatch);
		stream.current = listening;
		return () => {
			listening.stop();
			stream.current = null;
		};
	}, [conversation.id]);

	// replayed replies show whole; only ones that arrive after the replay write themselves out
	const settled = useRef(false);
	const live = useRef(new Map<string, boolean>());
	const heard = view.lines.length + view.steps.length > 0;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each new event restarts the quiet
	useEffect(() => {
		if (settled.current || !heard) return;
		const t = setTimeout(() => {
			settled.current = true;
		}, 400);
		return () => clearTimeout(t);
	}, [view]);

	const failed = conversation.state === "failed";
	const state = failed
		? "failed"
		: shownState(view.state ?? conversation.state, view);
	const send = async (text: string) => {
		try {
			await api.conversations.send(conversation.id, text);
			track("message_sent", { length: lengthBucket(text), first: false });
			stream.current?.resume();
			return true;
		} catch (e) {
			failure(e, notSent);
			return false;
		}
	};
	const stop = async () => {
		try {
			await api.conversations.cancel(conversation.id);
			stream.current?.resume();
		} catch (e) {
			failure(e, "Couldn't stop it. Try again.");
		}
	};

	return (
		<>
			<ChatScroll>
				<ConversationContent className="px-4 pt-4 pb-4 text-[14px]">
					<ChatMessages
						messages={toMessages(view).map((m) =>
							m.role === "user"
								? {
										...m,
										parts: m.parts.map((p) =>
											p.type === "text"
												? { ...p, text: withoutAbout(p.text, about) }
												: p,
										),
									}
								: m,
						)}
						failed={failed}
						isLive={(key) => seenLive(live.current, key, settled.current)}
						approvals={approvalsById(view.steps)}
						decideHere={false}
					/>
				</ConversationContent>
			</ChatScroll>
			<div className="flex-none px-4 pt-1 pb-4">
				<Composer
					label={`Reply to ${name}`}
					placeholder={`Reply to ${name}`}
					onSend={send}
					working={
						state === "working" || state === "waiting" || state === "expired"
					}
					onStop={stop}
				/>
			</div>
		</>
	);
}

/** The team's bots as the core knows them: Idle or Paused. */
function Bots({ bots }: { bots: Agent[] }) {
	const on = bots.filter((b) => botState(b) === "Idle").length;
	return (
		<section aria-label="Team bots right now" className="flex flex-col gap-2">
			<h2 className="m-0 flex h-6 items-center gap-2 px-1 font-medium text-[12.5px] text-muted-foreground">
				Team bots right now
				<span className="font-normal text-faint-foreground">{on} on</span>
			</h2>
			<ul className="m-0 flex list-none flex-col p-0">
				{bots.map((b) => {
					const state = botState(b);
					return (
						<li key={b.id} className="flex items-center gap-3 px-1.5 py-2">
							<AgentAvatar
								character={avatarFor(b)}
								size={32}
								className={`drop-shadow-character ${state === "Paused" ? "opacity-45 grayscale" : ""}`}
							/>
							<span className="min-w-0 flex-1">
								<span className="block truncate font-medium text-[13.5px] text-foreground">
									{b.name}
								</span>
								<span className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
									<StatusMark
										mark={state === "Paused" ? "stopped" : "idle"}
										size={12}
									/>
									{state}
								</span>
							</span>
						</li>
					);
				})}
			</ul>
		</section>
	);
}
