import { useCallback, useEffect, useRef, useState } from "react";
import type { CodeSnippet } from "#/components/agent/chat-activity.tsx";
import { documentHost } from "#/components/agent/document-card.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import {
	ApiError,
	api,
	type BrowserSession,
	type DocumentFull,
} from "#/lib/api/index.ts";
import type { Token } from "#/lib/highlight.ts";

/** How often the panel checks whether the agent closed or handed over its browsers. */
const REFRESH_MS = 10_000;

/** Each browser session's state, read again every few seconds; null until the first answer. */
export type Sessions = Record<string, BrowserSession | "gone" | null>;

export function useBrowserSessions(ids: string[]): {
	sessions: Sessions;
	reload: () => void;
} {
	const [sessions, setSessions] = useState<Sessions>({});
	const key = ids.join(",");
	const live = useRef(true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the ids are read through their key
	const reload = useCallback(() => {
		for (const id of ids)
			api.browser.get(id).then(
				(s) => {
					if (live.current) setSessions((all) => ({ ...all, [id]: s }));
				},
				// 404: someone else's, or the link is wrong; anything else is tried again later
				(e) => {
					if (live.current && e instanceof ApiError && e.status === 404)
						setSessions((all) => ({ ...all, [id]: "gone" }));
				},
			);
	}, [key]);
	useEffect(() => {
		live.current = true;
		if (!key) return;
		reload();
		const t = setInterval(reload, REFRESH_MS);
		return () => {
			live.current = false;
			clearInterval(t);
		};
	}, [key, reload]);
	return { sessions, reload };
}

/** A file name from a document's title: safe characters only, never empty. */
export function documentFileName(title: string): string {
	const base = title
		.replace(/[^\p{L}\p{N} ._-]+/gu, " ")
		.trim()
		.replace(/\s+/g, " ")
		.slice(0, 80);
	return `${base || "document"}.txt`;
}

/** An address that may open in a new tab: a web page's, never a script or another scheme. */
export const webUrl = (url: string | null) =>
	url && /^https?:\/\//i.test(url) ? url : null;

/** A short "Copied" that clears itself. */
function useCopied() {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const t = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(t);
	}, [copied]);
	const copy = (text: string) =>
		navigator.clipboard.writeText(text).then(
			() => setCopied(true),
			() => {},
		);
	return { copied, copy };
}

const TOOL =
	"grid size-8 cursor-pointer place-items-center rounded-[10px] border-0 bg-transparent text-muted-foreground no-underline transition-[background-color,color] duration-120 ease-finish hover:bg-state-hover hover:text-foreground";

/**
 * A page the agent read, laid out as a page: its title and site, Copy, Download and Open original
 * above, then its text. The text is a page's, so it shows as plain text only: no markup is read,
 * no link or picture in it loads anything.
 */
export function DocumentViewer({ id }: { id: string }) {
	const [doc, setDoc] = useState<DocumentFull | "gone" | "failed" | null>(null);
	const { copied, copy } = useCopied();
	useEffect(() => {
		let live = true;
		setDoc(null);
		api.documents.get(id).then(
			(d) => {
				if (live) setDoc(d);
			},
			(e) => {
				if (live)
					setDoc(e instanceof ApiError && e.status === 404 ? "gone" : "failed");
			},
		);
		return () => {
			live = false;
		};
	}, [id]);
	if (doc === null)
		return (
			<p className="m-0 p-4 text-muted-foreground text-ui">
				<Shimmer>Opening the document…</Shimmer>
			</p>
		);
	if (doc === "gone" || doc === "failed")
		return (
			<p className="m-0 p-4 text-muted-foreground text-ui">
				{doc === "gone"
					? "This document isn't yours to see. It was read in someone else's chat, or the link is wrong."
					: "The document couldn't be opened. Try again in a moment."}
			</p>
		);
	const original = webUrl(doc.url);
	const download = () => {
		const href = URL.createObjectURL(
			new Blob([doc.text], { type: "text/plain;charset=utf-8" }),
		);
		const a = document.createElement("a");
		a.href = href;
		a.download = documentFileName(doc.title);
		a.click();
		URL.revokeObjectURL(href);
	};
	return (
		<div className="flex min-h-0 flex-1 flex-col items-center gap-3 overflow-y-auto pt-2 pb-6">
			<div className="flex w-full max-w-[520px] items-center gap-1">
				<span className="min-w-0 flex-1 truncate text-meta text-muted-foreground">
					{documentHost(doc.url) ?? "Read by your agent"}
				</span>
				<button
					type="button"
					aria-label={copied ? "Copied" : "Copy text"}
					title={copied ? "Copied" : "Copy text"}
					onClick={() => copy(doc.text)}
					className={TOOL}
				>
					{copied ? (
						<Icon name="check" size={16} />
					) : (
						<Icon name="copy" size={16} strokeWidth={1.5} />
					)}
				</button>
				<button
					type="button"
					aria-label="Download as text"
					title="Download as text"
					onClick={download}
					className={TOOL}
				>
					<Icon name="download" size={16} strokeWidth={1.5} />
				</button>
				{original ? (
					<a
						href={original}
						target="_blank"
						rel="noopener noreferrer nofollow"
						aria-label="Open the original page"
						title="Open the original page"
						className={TOOL}
					>
						<Icon name="external-link" size={16} strokeWidth={1.5} />
					</a>
				) : null}
				<output className="sr-only">
					{copied ? "Copied to clipboard" : ""}
				</output>
			</div>
			{/* plain text on purpose: a page's own markup, links and pictures never run here */}
			<article className="box-border w-full max-w-[520px] rounded-[6px] bg-raised px-11 py-10 text-[13px] text-soft-foreground leading-[1.6] shadow-float">
				<h2 className="m-0 mb-6 font-bold text-[18px] text-foreground">
					{doc.title || "A web page"}
				</h2>
				<div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
					{doc.text}
				</div>
			</article>
		</div>
	);
}

/**
 * Code a reply showed, with its line numbers and Copy; coloured by Shiki once its language loads
 * (plain until then, and for any language we don't highlight). Tokens become spans, never HTML.
 */
export function CodeViewer({ snippet }: { snippet: CodeSnippet }) {
	const [lines, setLines] = useState<Token[][] | null>(null);
	const { copied, copy } = useCopied();
	useEffect(() => {
		let live = true;
		setLines(null);
		// the highlighter is its own chunk, fetched the first time code shows
		import("#/lib/highlight.ts")
			.then(({ highlight }) =>
				highlight(snippet.text, snippet.lang ?? undefined),
			)
			.then(
				(t) => {
					if (live) setLines(t);
				},
				// a language that fails to load stays plain text
				() => {},
			);
		return () => {
			live = false;
		};
	}, [snippet.text, snippet.lang]);
	const plain = snippet.text.split("\n");
	return (
		<section
			aria-label={snippet.name}
			className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-canvas shadow-hair"
		>
			<div className="flex h-9 flex-none items-center gap-2 bg-state-hover px-3 shadow-[inset_0_-0.5px_0_var(--hair)]">
				<span className="truncate text-[12px] text-dim-foreground">
					{snippet.name}
				</span>
				<button
					type="button"
					onClick={() => copy(snippet.text)}
					aria-label={copied ? "Copied" : "Copy code"}
					className="ml-auto h-6 cursor-pointer rounded-full border-0 bg-transparent px-2.5 text-[12px] text-muted-foreground transition-[background-color,color] duration-120 ease-finish hover:bg-state-hover hover:text-foreground"
				>
					{copied ? "Copied" : "Copy"}
				</button>
				<output className="sr-only">
					{copied ? "Copied to clipboard" : ""}
				</output>
			</div>
			<div className="min-h-0 flex-1 overflow-auto px-[18px] py-4 font-mono text-[12.5px] text-soft-foreground leading-[1.75]">
				{plain.map((text, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: a line's place is its identity
					<div key={i} className="flex gap-[18px]">
						<span
							aria-hidden="true"
							className="w-[18px] flex-none select-none text-right text-faint-foreground"
						>
							{i + 1}
						</span>
						<span className="whitespace-pre">
							{lines?.[i]
								? lines[i].map((t, j) => (
										<span
											// biome-ignore lint/suspicious/noArrayIndexKey: tokens only re-render with their line
											key={j}
											className="code-token"
											style={
												{ "--l": t.light, "--d": t.dark } as React.CSSProperties
											}
										>
											{t.content}
										</span>
									))
								: text}
						</span>
					</div>
				))}
			</div>
		</section>
	);
}
