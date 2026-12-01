import type {
	DirectoryKind,
	DirectoryNode,
	DirectoryResolution,
	GrantPrincipal,
} from "#/lib/api/index.ts";

/** A node's name; an unnamed agent (the core sends its id as its name) is never shown by id. */
export function nodeName(
	n: Pick<DirectoryNode, "kind" | "id" | "name" | "agent_kind">,
): string {
	if (n.kind !== "agent" || n.name !== n.id) return n.name;
	return n.agent_kind === "personal" ? "Personal agent" : "An agent";
}

/** What tells two of the same name apart: a member's teams, or whose an agent is. */
export function nodeHint(n: DirectoryNode): string {
	if (n.kind === "member") return (n.teams ?? []).map((t) => t.name).join(", ");
	if (n.kind === "agent" && n.owner)
		return n.owner.kind === "team"
			? `${n.owner.name} team`
			: `${n.owner.name}'s agent`;
	return "";
}

export const nodeKey = (n: { kind: DirectoryKind; id: string }) =>
	`${n.kind}:${n.id}`;

// Names looked up by id, kept for the page's life so Home's 30-second refresh doesn't ask again.
// ponytail: a rename shows after a reload.
const looked = new Map<string, string>();

/**
 * Names every principal the grants name: those in `known`, and anyone else looked up by id, once
 * each. Someone gone, or a lookup that fails, stays unnamed and shows as the caller falls back.
 * ponytail: one lookup per unnamed principal; a batch lookup in the core would make it one call.
 */
export async function grantNames(
	grants: { principal: GrantPrincipal }[],
	known: Map<string, string>,
	byId: (kind: DirectoryKind, id: string) => Promise<DirectoryResolution>,
	cache: Map<string, string> = looked,
): Promise<Map<string, string>> {
	const names = new Map(known);
	const missing = new Map<string, GrantPrincipal>();
	for (const { principal } of grants) {
		const key = nodeKey(principal);
		const kept = cache.get(key);
		if (names.has(key)) continue;
		if (kept !== undefined) names.set(key, kept);
		else missing.set(key, principal);
	}
	await Promise.all(
		[...missing].map(async ([key, p]) => {
			try {
				const r = await byId(p.kind, p.id);
				if (r.status !== "resolved") return;
				const name = nodeName(r.pick);
				names.set(key, name);
				cache.set(key, name);
			} catch {
				// unnamed: the row still shows, by the caller's fallback
			}
		}),
	);
	return names;
}
