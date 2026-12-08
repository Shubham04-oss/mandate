import { Link, useRouter } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { watchFreshness } from "#/components/app/live-refresh.ts";
import {
	currentTeam,
	roomSubtitle,
	teamBots,
} from "#/components/app/sidebar/team-model.ts";
import { PersonAvatar } from "#/components/auth/parts.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import {
	type Agent,
	ApiError,
	api,
	type Dm,
	type Me,
	type Message,
	type MessagePage,
	type Room,
	type TeamMember,
} from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
import {
	clock,
	formatTime,
	readPref,
	roomPanelOpen,
	sidebarTeam,
	usePref,
	writePref,
} from "#/lib/preferences.ts";
import { threadItems } from "#/lib/rooms.ts";
import { AskCard, WorkCard } from "./agent-cards.tsx";
import { AtlasPanel } from "./atlas-panel.tsx";

/** What a room or DM page shows, as its loader found it. */
export type ThreadTarget =
	| { kind: "room"; room: Room; members: TeamMember[] | null }
	| { kind: "dm"; dm: Dm };

export type ThreadData =
	/** The core doesn't serve rooms yet. */
	| { state: "unavailable" }
	/** Not one of the viewer's rooms or DMs. */
	| { state: "missing" }
	| { state: "ready"; target: ThreadTarget; page: MessagePage };

const ids = (t: ThreadTarget) =>
	t.kind === "room"
		? { id: t.room.id, unread: t.room.unread, api: api.rooms }
		: { id: t.dm.id, unread: t.dm.unread, api: api.dms };

/** How often an open thread checks for new messages while it is in view. */
const POLL_MS = 5_000;

/**
 * A room or a DM (ORY-238): its header, the thread, the composer, and Atlas beside it. Marks the
 * thread read when it opens and when new messages arrive while it is open.
 */
export function ThreadPage({
	target,
	page,
	me,
	agents,
}: {
	target: ThreadTarget;
	page: MessagePage;
	me: Me;
	agents: Agent[];
}) {
	const router = useRouter();
	const { id, unread, api: endpoint } = ids(target);
	const panel = usePref(roomPanelOpen);
	const own =
		agents.find((a) => a.kind === "personal" && a.owner?.id === me.person.id) ??
		null;
	const about =
		target.kind === "room" ? `#${target.room.name}` : target.dm.with.name;
	// a DM has no team of its own: the bots of the team the sidebar shows
	const teamId =
		target.kind === "room"
			? target.room.team?.id
			: currentTeam(me.teams, readPref(sidebarTeam(me.person.id)))?.id;
	const bots = teamId ? teamBots(agents, teamId) : [];
	const last = page.items.at(-1)?.id;
	const unreadNow = useRef(unread);
	unreadNow.current = unread;

	// biome-ignore lint/correctness/useExhaustiveDependencies: re-marks only when the thread or its newest message changes
	useEffect(() => {
		let live = true;
		endpoint.read(id).then(
			() => {
				// the sidebar's badge clears with the next load
				if (live && unreadNow.current > 0) void router.invalidate();
			},
			() => {},
		);
		return () => {
			live = false;
		};
	}, [id, last]);

	// the sidebar's Team view follows to the room's team
	const roomTeam = target.kind === "room" ? target.room.team?.id : undefined;
	useEffect(() => {
		if (roomTeam && me.teams.some((t) => t.id === roomTeam))
			writePref(sidebarTeam(me.person.id), roomTeam);
	}, [roomTeam, me]);

	useEffect(
		() =>
			watchFreshness(() => void router.invalidate(), document, window, {
				every: POLL_MS,
			}),
		[router],
	);

	const send = async (text: string) => {
		try {
			await endpoint.send(id, text);
			await router.invalidate();
			return true;
		} catch (e) {
			toast(
				e instanceof ApiError
					? e.message
					: "Couldn't send your message. Try again.",
			);
			return false;
		}
	};

	return (
		<div className="flex min-h-0 min-w-0 flex-1">
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
				<ThreadHeader
					target={target}
					bots={bots.length}
					atlas={own}
					panel={panel}
					onPanel={() => writePref(roomPanelOpen, !panel)}
				/>
				<div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto [scrollbar-width:none]">
					<Thread
						messages={page.items}
						agents={agents}
						me={me}
						target={target}
					/>
				</div>
				<ThreadComposer
					key={id}
					placeholder={`Message ${about}`}
					label={`Message ${about}`}
					onSend={send}
				/>
			</div>
			{panel ? (
				<div className="hidden min-h-0 split:flex">
					<AtlasPanel
						agent={own}
						about={about}
						kind={target.kind}
						thread={id}
						viewer={me.person.id}
						bots={bots}
						onClose={() => writePref(roomPanelOpen, false)}
					/>
				</div>
			) : null}
		</div>
	);
}

/** `#` and the room's name with who is in it, or the person's picture and name. */
function ThreadHeader({
	target,
	bots,
	atlas,
	panel,
	onPanel,
}: {
	target: ThreadTarget;
	bots: number;
	atlas: Agent | null;
	panel: boolean;
	onPanel: () => void;
}) {
	const name = atlas?.name ?? "Your agent";
	return (
		<header className="flex h-[76px] flex-none items-center gap-3.5 pr-7 pl-8 shadow-[inset_0_-0.5px_0_var(--hair)] max-split:px-4">
			{target.kind === "room" ? (
				<span className="grid size-9 flex-none place-items-center rounded-[11px] g2 bg-state-hover text-soft-foreground shadow-hair">
					<Icon name="hash" size={18} strokeWidth={1.5} />
				</span>
			) : (
				<PersonAvatar
					person={{ ...target.dm.with, email: target.dm.with.email ?? null }}
					className="size-9 flex-none"
				/>
			)}
			<div className="min-w-0 flex-1">
				<h1 className="m-0 truncate font-semibold text-[17px] text-foreground tracking-[-0.02em]">
					{target.kind === "room" ? target.room.name : target.dm.with.name}
				</h1>
				<p className="m-0 mt-0.5 truncate text-[13px] text-muted-foreground">
					{target.kind === "room"
						? target.members
							? roomSubtitle(target.members.length, bots)
							: target.room.team
								? target.room.team.name
								: "Everyone in the org"
						: "Direct message"}
				</p>
			</div>
			{target.kind === "room" && target.members?.length ? (
				<span aria-hidden="true" className="mr-2.5 hidden pr-[7px] split:flex">
					{target.members.slice(0, 4).map((m) => (
						<PersonAvatar
							key={m.id}
							person={m}
							className="-mr-[7px] size-[26px] text-[11px] ring-2 ring-background"
						/>
					))}
				</span>
			) : null}
			<button
				type="button"
				onClick={onPanel}
				aria-pressed={panel}
				aria-label={panel ? `Hide ${name}` : `Show ${name}`}
				className="hidden h-8 flex-none cursor-pointer items-center gap-[7px] rounded-[10px] g2 border-0 bg-transparent pr-3 pl-[7px] font-medium text-[12.5px] text-soft-foreground shadow-hair outline-none transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring/60 aria-pressed:bg-state-selected aria-pressed:text-foreground split:flex"
			>
				<AgentAvatar
					character={atlas ? avatarFor(atlas) : "planet-pal"}
					size={20}
				/>
				{name}
			</button>
		</header>
	);
}

/** The thread, oldest first, with day dividers; a run by one author shows their face once. */
function Thread({
	messages,
	agents,
	me,
	target,
}: {
	messages: Message[];
	agents: Agent[];
	me: Me;
	target: ThreadTarget;
}) {
	const time = usePref(clock);
	if (!messages.length)
		return (
			<p className="m-0 px-8 py-6 text-[13.5px] text-muted-foreground">
				Nothing here yet. Say hello.
			</p>
		);
	// pictures for the people we know: the viewer, the room's team, the DM's other person
	const known = new Map<string, { avatar_url?: string }>([
		[me.person.id, me.person],
		...(target.kind === "room" ? (target.members ?? []) : []).map(
			(m) => [m.id, m] as const,
		),
	]);
	return (
		<ol
			aria-label="Messages"
			className="m-0 flex w-full max-w-[860px] list-none flex-col gap-1 px-8 pt-6 pb-3 max-split:px-3"
		>
			{threadItems(messages).map((item) =>
				item.kind === "day" ? (
					<li
						key={item.key}
						className="my-1 mb-2.5 flex items-center gap-3 font-medium text-[12px] text-faint-foreground before:h-[0.5px] before:flex-1 before:bg-[var(--hair)] after:h-[0.5px] after:flex-1 after:bg-[var(--hair)]"
					>
						{item.label}
					</li>
				) : (
					<MessageRow
						key={item.message.id}
						message={item.message}
						continued={item.continued}
						agent={agents.find((a) => a.id === item.message.author.id) ?? null}
						avatarUrl={known.get(item.message.author.id)?.avatar_url}
						own={item.message.author.id === me.person.id}
						time={formatTime(item.message.created_at, time)}
						viewer={me.person.id}
					/>
				),
			)}
		</ol>
	);
}

/** Who an agent is to the viewer, beside its name. */
function agentTag(agent: Agent | null, viewer: string) {
	if (!agent) return "Agent";
	if (agent.kind === "team") return "Bot";
	return agent.owner?.id === viewer ? "Your agent" : "Agent";
}

function MessageRow({
	message,
	continued,
	agent,
	avatarUrl,
	own,
	time,
	viewer,
}: {
	message: Message;
	continued: boolean;
	agent: Agent | null;
	avatarUrl?: string;
	own: boolean;
	time: string;
	viewer: string;
}) {
	const { author } = message;
	return (
		<li
			className={`flex gap-3.5 rounded-[14px] px-3 transition-[background-color] duration-140 ease-finish hover:bg-state-hover/50 ${continued ? "pt-0.5 pb-1.5" : "py-2.5"}`}
		>
			<span className="flex w-9 flex-none justify-center">
				{continued ? null : author.kind === "agent" ? (
					<AgentAvatar
						character={avatarFor(agent ?? { id: author.id })}
						size={36}
						className="drop-shadow-character"
					/>
				) : (
					<PersonAvatar
						person={{
							id: author.id,
							name: author.name,
							email: null,
							avatar_url: avatarUrl,
						}}
						className="size-9"
					/>
				)}
			</span>
			<div className="min-w-0 flex-1">
				{continued ? null : (
					<p className="m-0 flex items-baseline gap-2">
						<span className="font-semibold text-[14px] text-foreground">
							{own ? `${author.name} (you)` : author.name}
						</span>
						{author.kind === "agent" ? (
							<span className="text-[12px] text-muted-foreground">
								{agentTag(agent, viewer)}
							</span>
						) : null}
						<time
							dateTime={message.created_at}
							className="text-[12px] text-faint-foreground"
						>
							{time}
						</time>
					</p>
				)}
				<p className="m-0 mt-[3px] whitespace-pre-wrap break-words text-[14px] text-soft-foreground leading-[1.55]">
					{message.text}
				</p>
				{message.work ? (
					<WorkCard
						work={message.work}
						// one way into the chat per message: the ask's, when there is one
						conversation={message.ask ? null : message.conversation}
					/>
				) : null}
				{message.ask ? (
					<AskCard ask={message.ask} conversation={message.conversation} />
				) : null}
			</div>
		</li>
	);
}

/** The glass composer: Enter sends, Shift+Enter starts a new line. */
function ThreadComposer({
	label,
	placeholder,
	onSend,
}: {
	label: string;
	placeholder: string;
	onSend: (text: string) => Promise<boolean>;
}) {
	const [text, setText] = useState("");
	const [sending, setSending] = useState(false);
	const send = async () => {
		const words = text.trim();
		if (!words || sending) return;
		setSending(true);
		const sent = await onSend(words);
		setSending(false);
		if (sent) setText("");
	};
	const submit = (e: FormEvent) => {
		e.preventDefault();
		void send();
	};
	return (
		<div className="flex-none px-8 pt-2 pb-6 max-split:px-3 max-split:pb-3">
			<form
				aria-label={label}
				onSubmit={submit}
				className="glass flex max-w-[836px] flex-col rounded-[18px] g2 pt-3 pr-3 pb-2.5 pl-4 transition-[box-shadow] duration-140 ease-finish focus-within:shadow-composer-focus"
			>
				<Textarea
					aria-label={label}
					placeholder={placeholder}
					value={text}
					rows={1}
					onChange={(e) => setText(e.target.value)}
					onKeyDown={(e) => {
						if (
							e.key === "Enter" &&
							!e.shiftKey &&
							!e.nativeEvent.isComposing
						) {
							e.preventDefault();
							void send();
						}
					}}
					className="max-h-48 min-h-6 resize-none rounded-none border-0 bg-transparent p-0 text-[14.5px] text-foreground leading-[1.5] shadow-none placeholder:text-muted-foreground focus-visible:shadow-none focus-visible:ring-0 max-md:text-[16px] dark:bg-transparent"
				/>
				<div className="mt-2 flex items-center gap-0.5">
					<span className="flex-1" />
					{/* ponytail: everyone in the thread reads it; handing a message to an agent comes with ORY-237 */}
					<span className="mr-1.5 flex h-8 items-center gap-[7px] rounded-[10px] g2 pr-2.5 pl-1.5 font-medium text-[12.5px] text-muted-foreground">
						<Icon name="users" size={18} strokeWidth={1.5} />
						Everyone
					</span>
					<button
						type="submit"
						aria-label="Send"
						disabled={!text.trim() || sending}
						className="grid size-[34px] flex-none cursor-pointer place-items-center rounded-[11px] g2 border-0 bg-[#ededed] text-[#0a0a0b] outline-none transition-[background-color,opacity] duration-120 ease-finish hover:bg-white focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-default disabled:opacity-40"
					>
						<Icon name="arrow-up" size={18} />
					</button>
				</div>
			</form>
		</div>
	);
}

/** Rooms aren't served yet, or this one isn't the viewer's: a quiet page, never a crash. */
export function ThreadEmpty({ state }: { state: "unavailable" | "missing" }) {
	return (
		<div className="grid flex-1 place-items-center p-6 text-center">
			<div className="flex max-w-sm flex-col items-center gap-2">
				<span className="grid size-10 place-items-center rounded-[12px] g2 bg-state-hover text-muted-foreground shadow-hair">
					<Icon name="hash" size={20} strokeWidth={1.5} />
				</span>
				<h2 className="m-0 mt-1 text-title">
					{state === "unavailable"
						? "Rooms are on their way"
						: "This conversation isn't here"}
				</h2>
				<p className="m-0 text-muted-foreground text-ui">
					{state === "unavailable"
						? "Your team's rooms and direct messages will show here once they're ready."
						: "It may have been removed, or it isn't one of yours."}
				</p>
				{state === "missing" ? (
					<Link
						to="/"
						className="mt-2 text-foreground text-ui underline-offset-4 hover:underline"
					>
						Go home
					</Link>
				) : null}
			</div>
		</div>
	);
}
