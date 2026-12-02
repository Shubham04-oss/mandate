import type { Agent, DirectoryNode } from "#/lib/api/index.ts";

/** Someone picked from the @ picker: a teammate to ask, or a team bot to chat with. */
export type Pick = { kind: "member" | "agent"; id: string; name: string };

/** The core answers 400 past 64 characters, so a longer run is plain text, not a mention. */
const MAX_QUERY = 64;

/**
 * The `@query` being typed just before the caret, or null. The @ starts the box or follows a space,
 * so an email address never opens the picker; the query may hold spaces ("pri sh").
 */
export function mentionAt(
	text: string,
	caret: number,
): { start: number; query: string } | null {
	const before = text.slice(0, caret);
	const at = before.lastIndexOf("@");
	if (at < 0 || (at > 0 && !/\s/.test(before[at - 1] ?? ""))) return null;
	const query = before.slice(at + 1);
	if (query.length > MAX_QUERY || /^\s|\s\s|\n/.test(query)) return null;
	return { start: at, query };
}

/**
 * What the picker offers from the directory's matches: people, and only the bots the core lists as
 * usable by the viewer (`/v1/agents`: their teams' bots that are on). Teams and anyone's personal
 * agent are left out; you ask a person, and their agent answers for them.
 */
export function pickable(
	nodes: DirectoryNode[],
	usable: Agent[],
): DirectoryNode[] {
	const bots = new Set(
		usable.filter((a) => a.kind === "team" && a.enabled).map((a) => a.id),
	);
	return nodes.filter(
		(n) => n.kind === "member" || (n.kind === "agent" && bots.has(n.id)),
	);
}

/** The text with the `@query` at `start` (ending at `caret`) replaced by `@Name `, and the new caret. */
export function insertPick(
	text: string,
	start: number,
	caret: number,
	name: string,
): { text: string; caret: number } {
	const token = `@${name} `;
	const after = text.slice(caret).replace(/^ /, "");
	return {
		text: text.slice(0, start) + token + after,
		caret: start + token.length,
	};
}

/**
 * What a send starts, from the box and its picks still in it. A bot picked: a chat with that bot,
 * without its @. Otherwise a person picked: a chat with your own agent that asks them through
 * `ask_member`, naming each by id (`member:<id>`, which `directory.resolve` takes as is). Nobody
 * picked: the words as written, to the composer's own agent or bot. Null when only names are left.
 */
export function outgoing(
	text: string,
	picks: Pick[],
): { message: string; agent?: string; own?: true } | null {
	const kept = picks.filter((p) => text.includes(`@${p.name}`));
	const bot = kept.find((p) => p.kind === "agent");
	const people = kept.filter((p) => p.kind === "member");
	const tag = (p: Pick) => `@${p.name} (member:${p.id})`;
	if (bot) {
		let words = text.replace(`@${bot.name}`, " ");
		for (const p of people) words = words.replace(`@${p.name}`, tag(p));
		words = tidy(words);
		return words ? { message: words, agent: bot.id } : null;
	}
	if (people.length) {
		let rest = text;
		for (const p of people) rest = rest.replace(`@${p.name}`, " ");
		rest = tidy(rest).replace(/^[,:;]\s*/, "");
		if (!rest) return null;
		const names = people.map(tag);
		const who =
			names.length > 1
				? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
				: names[0];
		return { message: `Ask ${who}: ${rest}`, own: true };
	}
	const words = text.trim();
	return words ? { message: words } : null;
}

const tidy = (s: string) => s.replace(/[ \t]+/g, " ").trim();
