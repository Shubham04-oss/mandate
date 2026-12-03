import type { MemberRequest } from "#/lib/api/index.ts";
import { nameOf, requestStatus } from "#/lib/requests.ts";

/** One line of a teammate thread: our agent's question, their answer, their agent's ask, or a status. */
export type ThreadLine = {
	key: string;
	who: "us" | "them" | "their-agent" | "status";
	text: string;
};

/** A teammate this chat's agent contacted, and everything between them. */
export type Mate = {
	id: string;
	name: string;
	/** Their agent, once one of its questions to you names it. */
	agent: { id: string; name: string } | null;
	/** Their agent's question that waits on you; a reply answers it. */
	waiting: MemberRequest | null;
	lines: ThreadLine[];
};

/**
 * The questions this chat's agent asked: its own, since the chat began.
 * ponytail: the core keeps the chat a question was asked in but doesn't send it to the web, so two
 * chats with the same agent at the same time share their questions here until it does.
 */
export function chatRequests(
	sent: MemberRequest[],
	scope: { agent: string | null; since: string },
): MemberRequest[] {
	const since = Date.parse(scope.since);
	return sent.filter(
		(r) => r.agent.id === scope.agent && Date.parse(r.created_at) >= since,
	);
}

/**
 * Each teammate the agent asked, in the order it first asked them: its questions and their answers
 * (or how each stands), with their agent's questions to you that wait on you in between.
 */
export function teammatesOf(
	asked: MemberRequest[],
	waiting: MemberRequest[],
): Mate[] {
	const order = [...asked].sort(
		(a, b) => Date.parse(a.created_at) - Date.parse(b.created_at),
	);
	const mates = new Map<string, Mate & { at: Map<string, number> }>();
	for (const r of order) {
		const mate: Mate & { at: Map<string, number> } = mates.get(r.to.id) ?? {
			id: r.to.id,
			name: nameOf(r.to),
			agent: null,
			waiting: null,
			lines: [],
			at: new Map(),
		};
		mates.set(r.to.id, mate);
		const at = Date.parse(r.created_at);
		mate.lines.push({ key: `${r.id}:q`, who: "us", text: r.question });
		mate.at.set(`${r.id}:q`, at);
		const reply: ThreadLine = r.answer
			? { key: `${r.id}:a`, who: "them", text: r.answer.text }
			: { key: `${r.id}:s`, who: "status", text: requestStatus(r, "sent") };
		mate.lines.push(reply);
		mate.at.set(reply.key, at);
	}
	for (const r of waiting) {
		const mate = mates.get(r.from.id);
		if (!mate) continue;
		mate.agent = { id: r.agent.id, name: nameOf(r.agent, "Their agent") };
		mate.lines.push({ key: `${r.id}:w`, who: "their-agent", text: r.question });
		mate.at.set(`${r.id}:w`, Date.parse(r.created_at));
		if (
			!mate.waiting ||
			Date.parse(r.created_at) > Date.parse(mate.waiting.created_at)
		)
			mate.waiting = r;
	}
	return [...mates.values()].map(({ at, ...mate }) => ({
		...mate,
		// stable: a question keeps its answer right after it
		lines: [...mate.lines].sort(
			(a, b) => (at.get(a.key) ?? 0) - (at.get(b.key) ?? 0),
		),
	}));
}

/** Who a reply in a teammate thread goes to; Auto lets the app choose. */
export type SendTo = "auto" | "person" | "agent";

/** The switch goes round: Auto, the person, their agent, Auto again. */
export const nextSendTo = (to: SendTo): SendTo =>
	to === "auto" ? "person" : to === "person" ? "agent" : "auto";

/**
 * Why a reply can't go this way, or null when it can. The web can answer a teammate's question
 * that waits on you; it has no way to message their agent, or them out of the blue.
 */
export function cantSend(to: SendTo, mate: Mate): string | null {
	if (to === "agent")
		return `There's no way to message ${mate.agent?.name ?? `${mate.name}'s agent`} from here yet`;
	return mate.waiting
		? null
		: `${mate.name} hasn't asked you anything to answer. Ask your agent in the chat`;
}
