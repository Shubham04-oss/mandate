import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useState,
} from "react";
import type { ToolStatus } from "#/lib/api/index.ts";
import { stepLabel } from "#/lib/conversation.ts";
import { composioApp } from "#/lib/grants.ts";
import type { Source } from "#/lib/sources.ts";

/** A piece of code a reply showed, for the wide panel's code viewer. */
export type CodeSnippet = { lang: string | null; name: string; text: string };

/** What the open chat's agent did, for the tools panel: its steps, the pages it cited, its apps. */
export type ChatActivity = {
	/** `session`: the browser a `web.session.*` step drove, when the core names it. */
	steps: { key: string; tool: string; status: ToolStatus; session?: string }[];
	sources: Source[];
	/** The Composio apps its calls went to, by slug. */
	apps: string[];
	/** The code its replies showed (see `codeOf`). */
	code?: CodeSnippet[];
};

/** The app frame keeps the open chat's activity; the chat sends it whenever it changes. */
export const ChatActivityContext = createContext<
	(activity: ChatActivity | null) => void
>(() => {});

const ActivityValue = createContext<ChatActivity | null>(null);

/** Holds the open chat's activity for everything inside it: the chat shares it, the panel reads it. */
export function ChatActivityProvider({ children }: { children: ReactNode }) {
	const [activity, setActivity] = useState<ChatActivity | null>(null);
	return (
		<ChatActivityContext.Provider value={setActivity}>
			<ActivityValue.Provider value={activity}>
				{children}
			</ActivityValue.Provider>
		</ChatActivityContext.Provider>
	);
}

/** The open chat's activity, or null outside a chat. */
export const useChatActivity = () => useContext(ActivityValue);

/** Sends this chat's activity to the frame, and takes it back when the chat closes. */
export function useShareActivity(activity: ChatActivity) {
	const share = useContext(ChatActivityContext);
	const key = JSON.stringify(activity);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the activity is compared by its key
	useEffect(() => share(activity), [key, share]);
	useEffect(() => () => share(null), [share]);
}

/** The apps a chat's calls went to, each once, from their tool ids (`composio.<app>.<action>`). */
export function appsUsed(tools: string[]): string[] {
	return [
		...new Set(tools.map(composioApp).filter((a): a is string => a !== null)),
	];
}

/** What the agent did in each app, in the order it first used them: its latest call, and how many. */
export function appActions(
	steps: Pick<ChatActivity["steps"][number], "tool" | "status">[],
): { slug: string; did: string; calls: number }[] {
	const out = new Map<string, { slug: string; did: string; calls: number }>();
	for (const s of steps) {
		const slug = composioApp(s.tool);
		if (!slug) continue;
		const seen = out.get(slug);
		out.set(slug, {
			slug,
			did: stepLabel(s),
			calls: (seen?.calls ?? 0) + 1,
		});
	}
	return [...out.values()];
}

/** The browsers a chat's steps drove, each once, the latest last. */
export function browsersUsed(steps: ChatActivity["steps"]): string[] {
	const out = steps.flatMap((s) => (s.session ? [s.session] : []));
	return [...new Set(out.reverse())].reverse();
}

// a fenced block: its info line (language, maybe a file name), then its lines up to the closing fence
const FENCE = /^```([^\n`]*)\n([\s\S]*?)\n?```/gm;
// a file name in the info line: `ts schedule.ts`, `title="schedule.ts"`
const FILE = /^(?:title=|file=|filename=)?"?([\w.-]+\.[A-Za-z0-9]+)"?$/;

/**
 * The code a reply shows, in its fenced blocks, each named by its file when the fence names one,
 * else by its language. The text stays the agent's and only ever shows as text.
 */
export function codeOf(text: string): CodeSnippet[] {
	const out: CodeSnippet[] = [];
	const names = new Map<string, number>();
	for (const m of text.matchAll(FENCE)) {
		const body = m[2];
		if (!body.trim()) continue;
		const [lang = "", ...rest] = m[1].trim().split(/\s+/);
		const file = rest.map((t) => FILE.exec(t)?.[1]).find(Boolean);
		const base = file ?? (lang ? `${lang} snippet` : "Code");
		const n = (names.get(base) ?? 0) + 1;
		names.set(base, n);
		out.push({
			lang: lang || null,
			name: n > 1 ? `${base} ${n}` : base,
			text: body,
		});
	}
	return out;
}

/** A step's mark on the timeline: a quiet dot once done, a spinner while under way, a cross if not. */
export function stepMark(status: ToolStatus): "dot" | "working" | "failed" {
	if (status === "completed") return "dot";
	if (status === "requested" || status === "running") return "working";
	return "failed";
}
