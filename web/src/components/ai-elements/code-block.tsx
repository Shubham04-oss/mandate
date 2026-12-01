import { useEffect, useState } from "react";
import { Icon } from "#/components/icons/icon.tsx";
import type { Token } from "#/lib/highlight.ts";

/**
 * After shadcn/ui's Code Block: a reply's code on the app's black, its language on a strip with a
 * copy button, coloured by Shiki once its language has loaded (plain until then, and for any
 * language we don't highlight). Tokens become spans, never HTML.
 */
export function CodeBlock({
	code,
	lang,
}: {
	code: string;
	lang: string | undefined;
}) {
	const [lines, setLines] = useState<Token[][] | null>(null);
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		let live = true;
		// the highlighter is its own chunk, fetched the first time a reply shows code
		import("#/lib/highlight.ts")
			.then(({ highlight }) => highlight(code, lang))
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
	}, [code, lang]);
	useEffect(() => {
		if (!copied) return;
		const t = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(t);
	}, [copied]);
	const copy = () =>
		navigator.clipboard.writeText(code).then(
			() => setCopied(true),
			() => {},
		);
	return (
		<div className="overflow-hidden rounded-row bg-background shadow-ring">
			<div className="flex h-8 items-center gap-2 border-border border-b pr-1 pl-3 font-label text-meta text-muted-foreground">
				<span className="flex-1">{lang ?? "Code"}</span>
				<button
					type="button"
					onClick={copy}
					aria-label={copied ? "Copied" : "Copy code"}
					className="flex h-6 cursor-pointer items-center gap-1 rounded-item border-0 bg-transparent px-2 text-meta text-muted-foreground transition-[background-color,color] duration-120 ease-finish hover:bg-hover hover:text-foreground"
				>
					<Icon name={copied ? "check" : "copy"} size={14} />
					{copied ? "Copied" : "Copy"}
				</button>
				{/* said aloud too, since the button's words change under focus */}
				<output className="sr-only">
					{copied ? "Copied to clipboard" : ""}
				</output>
			</div>
			<pre className="m-0 overflow-x-auto px-3 py-3 font-mono text-ui leading-5">
				<code>
					{lines
						? lines.map((line, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: a line's place is its identity
								<span key={i} className="block min-h-[1lh]">
									{line.map((t, j) => (
										<span
											// biome-ignore lint/suspicious/noArrayIndexKey: tokens only re-render with their line
											key={j}
											className="code-token"
											style={
												{
													"--l": t.light,
													"--d": t.dark,
												} as React.CSSProperties
											}
										>
											{t.content}
										</span>
									))}
								</span>
							))
						: code}
				</code>
			</pre>
		</div>
	);
}
