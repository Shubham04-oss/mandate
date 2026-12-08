import {
	type Agent,
	ApiError,
	type Approval,
	type ApprovalState,
	type ChannelKind,
	type Conversation,
	type ConversationEvent,
	type ConversationState,
	type DocumentRef,
	type ToolStatus,
} from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { errorText } from "#/lib/errors.ts";
import { waitFor } from "#/lib/people.ts";
import { toolWords } from "#/lib/tool-words.ts";

/** What the conversation reads like: your words, your agent's words, and anything that went wrong. */
export type Line =
	| { key: string; kind: "you" | "agent"; text: string }
	| { key: string; kind: "error"; text: string };

/** One thing your agent did, for the panel beside the conversation. */
export type Step = {
	key: string;
	tool: string;
	status: ToolStatus;
	/** Set when the call waited for someone's OK; its state follows the decision. */
	approval?: Approval & { state: ApprovalState };
	/** The browser session it drove, once the core names it (only to the session's opener). */
	session?: string;
};

/** A page the agent read, shown as a card right after the step that read it. */
export type DocumentLine = { key: string; document: DocumentRef };

export type View = {
	lines: Line[];
	steps: Step[];
	documents: DocumentLine[];
	/** From the stream; null until it says something about the state. */
	state: ConversationState | null;
};

export const emptyView: View = {
	lines: [],
	steps: [],
	documents: [],
	state: null,
};

const open = (s: Step) => s.status === "requested" || s.status === "running";

function lastIndex<T>(items: T[], match: (item: T) => boolean): number {
	for (let i = items.length - 1; i >= 0; i--)
		if (match(items[i] as T)) return i;
	return -1;
}

/** Folds one event into the view. Events arrive once each, in order (the stream drops repeats). */
export function applyEvent(view: View, e: ConversationEvent): View {
	const key = String(e.id);
	switch (e.kind) {
		case "message":
			return {
				...view,
				lines: [
					...view.lines,
					{ key, kind: e.role === "user" ? "you" : "agent", text: e.text },
				],
				state: e.role === "user" ? "working" : view.state,
			};
		case "tool": {
			// The core sends no call id: a status after "requested" belongs to the latest open call of
			// that tool.
			const at =
				e.status === "requested"
					? -1
					: lastIndex(view.steps, (s) => s.tool === e.name && open(s));
			// an open names its session only once it has one, so a later event's is kept
			const session = e.session ? { session: e.session } : {};
			const steps =
				at < 0
					? [...view.steps, { key, tool: e.name, status: e.status, ...session }]
					: view.steps.map((s, i) =>
							i === at ? { ...s, status: e.status, ...session } : s,
						);
			return {
				...view,
				steps,
				state: view.state === "waiting" ? "waiting" : "working",
			};
		}
		case "approval_wait": {
			const approval = e.approval;
			const at = lastIndex(
				view.steps,
				(s) => s.tool === approval.tool && open(s) && !s.approval,
			);
			const steps =
				at < 0
					? [
							...view.steps,
							{
								key,
								tool: approval.tool,
								status: "requested" as const,
								approval,
							},
						]
					: view.steps.map((s, i) => (i === at ? { ...s, approval } : s));
			return { ...view, steps, state: "waiting" };
		}
		case "approval_done":
			return {
				...view,
				steps: view.steps.map((s) =>
					s.approval?.id === e.approval_id
						? { ...s, approval: { ...s.approval, state: e.state } }
						: s,
				),
				state: "working",
			};
		case "error":
			// The core ends a failed turn with `error` and no `done`, so the error ends it here.
			return {
				...view,
				lines: [...view.lines, { key, kind: "error", text: e.message }],
				state: "idle",
			};
		case "done":
			return { ...view, state: "idle" };
		case "document":
			return {
				...view,
				documents: [...view.documents, { key, document: e.document }],
			};
	}
}

/** An approval as it stands now: a pending one past its time can no longer be decided. */
export function approvalState(
	a: Pick<Approval, "state" | "expires_at">,
	now = Date.now(),
): ApprovalState {
	return a.state === "pending" && Date.parse(a.expires_at) <= now
		? "expired"
		: a.state;
}

/** The approvals asked for since you last wrote; an older turn's never hold this one up. */
export function currentAsks(view: Pick<View, "lines" | "steps">) {
	const you = lastIndex(view.lines, (l) => l.kind === "you");
	const since = you < 0 ? 0 : Number(view.lines[you]?.key);
	return view.steps.flatMap((s) =>
		s.approval && Number(s.key) > since ? [s.approval] : [],
	);
}

/** A wait whose latest ask has run out waits for no one: it reads expired. */
export function shownState(
	state: ConversationState,
	view: Pick<View, "lines" | "steps">,
	now = Date.now(),
): ConversationState {
	const last = currentAsks(view).at(-1);
	return state === "waiting" && last && approvalState(last, now) === "expired"
		? "expired"
		: state;
}

/** The turn hasn't ended: it's working, or holding on an ask, so its open steps aren't cut off. */
export const turnGoing = (state: ConversationState) =>
	state === "working" || state === "waiting";

/** A tool's plain name, for a step that hasn't run yet. */
export function toolTitle(tool: string): string {
	const own = toolWords[tool];
	if (own) return own.title;
	// A Composio action, `composio.<app>.<action>`: its action in words.
	const [prefix, , action] = tool.split(".");
	if (prefix === "composio" && action) {
		const words = action.replaceAll("_", " ");
		return words[0].toUpperCase() + words.slice(1);
	}
	return tool;
}

/** How a step reads in the panel, in your agent's voice. */
export function stepLabel(step: Pick<Step, "tool" | "status">): string {
	const t = toolWords[step.tool];
	if (!t) return toolTitle(step.tool);
	switch (step.status) {
		case "requested":
		case "running":
			return t.doing;
		case "completed":
			return t.done;
		case "denied":
			return t.denied;
		case "failed":
			return t.failed;
	}
}

export type BrowserLink = {
	session: string;
	label: "Watch live" | "Take over";
};

/** A browser step's link to its session's page: watch it, or take over once it's handed to you. */
export function browserLink(
	step: Pick<Step, "tool" | "session">,
): BrowserLink | null {
	if (!step.session) return null;
	switch (step.tool) {
		case "web.session.open":
		case "web.session.read":
		case "web.session.act":
			return { session: step.session, label: "Watch live" };
		case "web.session.handoff":
			return { session: step.session, label: "Take over" };
		default:
			return null;
	}
}

// Thinking longer than this, the thinking line says how long the turn has run.
const STILL_WORKING_MS = 10_000;

/**
 * What your agent is doing right now: its latest open step, or thinking between steps. Given how
 * long the turn has run (`ms`), thinking past about 10 s says so, so a slow agent doesn't look stuck.
 */
export function thinkingLabel(
	steps: Pick<Step, "tool" | "status">[],
	ms = 0,
): string {
	const step =
		steps[
			lastIndex(
				steps,
				(s) => s.status === "requested" || s.status === "running",
			)
		];
	if (step) return stepLabel(step);
	return ms >= STILL_WORKING_MS ? `Still working, ${elapsed(ms)}` : "Thinking";
}

/**
 * When the turn under way began, in ms. A first turn began with the chat. The core sends no time
 * for a later one, so it counts from when it was first seen (`seenAt`), or the list's last update.
 * ponytail: a later turn that was already running when the page opened reads shorter than it is.
 */
export function turnStart(
	c: Pick<Conversation, "created_at" | "updated_at">,
	yourMessages: number,
	seenAt?: number,
): number {
	if (yourMessages <= 1) return Date.parse(c.created_at);
	return seenAt ?? Date.parse(c.updated_at);
}

/** "42 s", "3 min", "1 h 5 min". */
export function elapsed(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s} s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m} min`;
	const h = Math.floor(m / 60);
	return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/**
 * Whether a chat line is new rather than replayed: decided the first time the line is seen, from
 * whether the stream's replay had settled by then, and kept after that.
 */
export function seenLive(
	seen: Map<string, boolean>,
	key: string,
	settled: boolean,
): boolean {
	if (!seen.has(key)) seen.set(key, settled);
	return seen.get(key) ?? false;
}

/** The core's notice when its output guard holds a message back (core/src/guard.rs). */
export const WITHHELD = "This message was withheld by the output guard.";

/** Your chats in groups by when they last moved: today, yesterday, then earlier; newest first. */
export function chatGroups(
	chats: Conversation[],
	now = new Date(),
): { label: "Today" | "Yesterday" | "Earlier"; chats: Conversation[] }[] {
	const today = new Date(now).setHours(0, 0, 0, 0);
	const yesterday = today - 86_400_000;
	const sorted = [...chats].sort((a, b) =>
		b.updated_at.localeCompare(a.updated_at),
	);
	const at = (c: Conversation) => Date.parse(c.updated_at);
	return [
		{ label: "Today" as const, chats: sorted.filter((c) => at(c) >= today) },
		{
			label: "Yesterday" as const,
			chats: sorted.filter((c) => at(c) >= yesterday && at(c) < today),
		},
		{
			label: "Earlier" as const,
			chats: sorted.filter((c) => at(c) < yesterday),
		},
	].filter((g) => g.chats.length > 0);
}

/** Your chats as the list shows them: the pinned ones on top in the core's order, the rest by day. */
export function chatSections(
	chats: Conversation[],
	now = new Date(),
): {
	label: "Pinned" | "Today" | "Yesterday" | "Earlier";
	chats: Conversation[];
}[] {
	const pinned = chats.filter((c) => c.pinned);
	return [
		...(pinned.length ? [{ label: "Pinned" as const, chats: pinned }] : []),
		...chatGroups(
			chats.filter((c) => !c.pinned),
			now,
		),
	];
}

/** The chats page's address: words to search for, and whether it shows the archived ones. */
/**
 * The name of the team bot a chat speaks to, or null for a chat with your own agent. Anything that
 * isn't your own agent is named, a bot you can no longer use included.
 */
export function botName(
	c: Pick<Conversation, "agent">,
	agents: Pick<Agent, "id" | "kind">[],
): string | null {
	const a = c.agent;
	if (!a) return null;
	return agents.some((x) => x.id === a.id && x.kind === "personal")
		? null
		: a.name;
}

/** A chat page's title: the team bot it speaks to, or Your agent (also while it loads). */
export function chatPageTitle(
	c: Pick<Conversation, "agent"> | undefined,
	agents: Pick<Agent, "id" | "kind">[],
): string {
	return (c && botName(c, agents)) ?? "Your agent";
}

/**
 * A chat page's head, its title naming the team bot it speaks to. Typed by hand: inferring it from
 * the route would make the route's loader data refer to itself.
 */
export function chatHead({
	loaderData,
	matches,
}: {
	loaderData?: { conversation: Conversation };
	matches: { routeId: string; loaderData?: unknown }[];
}) {
	// the app's loader holds the agents, so a chat with your own agent stays "Your agent"
	const app = matches.find((m) => m.routeId === "/_app")?.loaderData as
		| { agents?: Agent[] }
		| undefined;
	const title = chatPageTitle(loaderData?.conversation, app?.agents ?? []);
	return { meta: [{ title: `${title} · ${brand.name}` }] };
}

export type ChatsSearch = { q?: string; archived?: true };

export function readChatsSearch(search: Record<string, unknown>): ChatsSearch {
	// the router reads `?q=2024` as a number
	const q =
		typeof search.q === "string" || typeof search.q === "number"
			? String(search.q).slice(0, 200)
			: "";
	return {
		...(q.trim() ? { q } : {}),
		...(search.archived === true || search.archived === 1
			? { archived: true as const }
			: {}),
	};
}

/** A chat's name in a list: its title, or a plain one so a blank title never leaves a nameless link. */
export const chatName = (title: string) => title.trim() || "Untitled chat";

/**
 * A quiet tag for each chat whose name another in the list shares, so the two read apart: the
 * agent's name when theirs differ, else when it last moved (`when`). Chats with a name of their
 * own get none.
 */
export function titleTags(
	chats: Pick<Conversation, "id" | "title" | "agent" | "updated_at">[],
	when: (iso: string) => string,
): Map<string, string> {
	const byName = new Map<string, typeof chats>();
	for (const c of chats) {
		const name = chatName(c.title).toLowerCase();
		byName.set(name, [...(byName.get(name) ?? []), c]);
	}
	const tags = new Map<string, string>();
	for (const same of byName.values()) {
		if (same.length < 2) continue;
		const agents = new Set(same.map((c) => c.agent?.name));
		for (const c of same)
			tags.set(
				c.id,
				agents.size === same.length && c.agent
					? c.agent.name
					: when(c.updated_at),
			);
	}
	return tags;
}

/** The title a rename saves: trimmed, or null to leave it as it was (empty or unchanged). */
export function renamedTitle(draft: string, current: string): string | null {
	const title = draft.trim();
	return title && title !== current ? title : null;
}

/** Why renaming, pinning or archiving a chat was refused, in plain words. */
export function chatChangeError(e: unknown): string {
	// a 401 is a lost session, which the shared words say
	if (e instanceof ApiError && e.status === 403)
		return "Only the person who started this chat can change it.";
	return errorText(e, {
		invalid_input: "Use 1 to 80 characters, on one line.",
	});
}

/** Why a conversation offers Continue here instead of a reply. */
export type ContinueReason = "channel" | "ended" | "expired";

/**
 * Whether to offer Continue here: for a conversation in another channel (the core refuses a reply
 * from the web to it), one the core said has ended, or one whose ask ran out. Whether the person
 * may is the core's to say when they press it.
 */
export function continueReason(
	channel: ChannelKind,
	state: ConversationState,
	ended: boolean,
): ContinueReason | null {
	if (channel !== "web") return "channel";
	// one that never started has Start again instead
	if (state === "failed") return null;
	if (ended) return "ended";
	return state === "expired" ? "expired" : null;
}

/** The core's sentence for a conversation that takes no more replies (conversations.rs `ENDED`). */
const endedText = "This conversation has ended.";

/** Whether a refused reply means the conversation has ended. */
export function replyEnded(e: unknown): boolean {
	return (
		e instanceof ApiError &&
		e.status === 409 &&
		e.code === "conflict" &&
		e.message === endedText
	);
}

export type ContinueFailure = {
	text: string;
	/** The core won't let this person continue it: there's nothing to retry. */
	unavailable: boolean;
};

/** Why a conversation couldn't be continued, in plain words, from `continue`'s answers. */
export function continueError(e: unknown): ContinueFailure {
	const retry = (text: string) => ({ text, unavailable: false });
	const no = (text: string) => ({ text, unavailable: true });
	if (!(e instanceof ApiError))
		return retry("Something went wrong. Try again.");
	if (e.status === 404)
		return no(
			"You can't continue this one. Only the person who started it, or someone who took part in it in a shared channel, can.",
		);
	if (e.status === 403)
		return no(
			e.code === "no_access"
				? "You don't have an agent yet, so there's no one to continue it with."
				: "You can't continue this one.",
		);
	if (e.code === "handoff_unavailable")
		return no("It can only be continued on the web for now.");
	if (e.status === 429)
		return retry(
			`Too many new chats at once. Try again ${waitFor(e.retryAfter)}.`,
		);
	// the new chat was made, but the agent refused to start it
	if (e.status === 409)
		return retry("Your agent couldn't start on it. Try again.");
	if (e.status === 503)
		return retry(
			"Your agent isn't available right now. Try again in a moment.",
		);
	if (e.code === "unreachable") return retry(e.message);
	return retry("Something went wrong. Try again.");
}

const channelNames: Record<Exclude<ChannelKind, "web">, string> = {
	slack: "Slack",
	whatsapp: "WhatsApp",
	sms: "SMS",
};

/** A channel's name in a sentence. */
export const channelName = (channel: Exclude<ChannelKind, "web">) =>
	channelNames[channel];

/** The link back to the conversation a chat continues. */
export function continuedFrom(channel: ChannelKind): string {
	return channel === "web"
		? "Continued from an earlier chat"
		: `Continued from ${channelNames[channel]}`;
}
