import type { Agent, DirectoryNode } from "#/lib/api/index.ts";

/** Someone picked from the @ picker: a teammate to ask, or a team bot to chat with. */
export type Pick = { kind: "member" | "agent"; id: string; name: string };

/** The core answers 400 past 64 characters, so a longer run is plain text, not a mention. */
const MAX_QUERY = 64;

/** `@Name` as a whole mention: not followed by a letter or digit, so "@Ana" isn't found in "@Anand". */
const mentionRe = (name: string) =>
	new RegExp(
		`@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`,
		"u",
	);

/**
 * The `@query` being typed just before the caret, or null. The @ starts the box or follows a space,
 * so an email address never opens the picker; the query may hold spaces ("pri sh"). An @ that is
 * already one of the `picked` names is a finished mention, not a query.
 */
export function mentionAt(
	text: string,
	caret: number,
	picked: string[] = [],
): { start: number; query: string } | null {
	const before = text.slice(0, caret);
	const at = before.lastIndexOf("@");
	if (at < 0 || (at > 0 && !/\s/.test(before[at - 1] ?? ""))) return null;
	const from = text.slice(at);
	// ponytail: a picked "@Ana" also stops a later "@Ana S…" query; "@Shah" still finds Ana Shah
	if (picked.some((name) => from.search(mentionRe(name)) === 0)) return null;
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
	const unique = picks.filter(
		(p, i) => picks.findIndex((q) => q.kind === p.kind && q.id === p.id) === i,
	);
	// Longest name first, so "@Ana Shah" is never read as "@Ana" followed by "Shah".
	const longestFirst = [...unique].sort(
		(a, b) => b.name.length - a.name.length,
	);
	const kept: Pick[] = [];
	let marked = text;
	for (const p of longestFirst) {
		const re = mentionRe(p.name);
		if (!re.test(marked)) continue;
		const i = kept.push(p) - 1;
		marked = marked.replace(re, () => `\uE000${i}\uE000`);
	}
	const fill = (as: (p: Pick) => string) =>
		marked.replace(/\uE000(\d+)\uE000/g, (_, i: string) => {
			const p = kept[Number(i)];
			return p ? as(p) : "";
		});
	const inText = unique.filter((p) => kept.includes(p));
	const bot = inText.find((p) => p.kind === "agent");
	const people = inText.filter((p) => p.kind === "member");
	const tag = (p: Pick) => `@${p.name} (member:${p.id})`;
	if (bot) {
		const words = tidy(
			fill((p) =>
				p === bot ? " " : p.kind === "member" ? tag(p) : `@${p.name}`,
			),
		);
		return words ? { message: words, agent: bot.id } : null;
	}
	if (people.length) {
		const rest = tidy(fill(() => " ")).replace(/^[,:;]\s*/, "");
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
