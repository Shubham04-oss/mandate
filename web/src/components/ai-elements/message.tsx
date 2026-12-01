import { cn } from "cn";
import { type ComponentProps, isValidElement, type ReactNode } from "react";
import { type Components, Streamdown } from "streamdown";
import { CodeBlock } from "#/components/ai-elements/code-block.tsx";

/**
 * After AI Elements' Message: one message in the chat. Your words sit in a pill on the right;
 * your agent's stay on the page, full width.
 */
export function Message({
	from,
	className,
	...props
}: ComponentProps<"div"> & { from: "user" | "assistant" }) {
	return (
		<div
			data-from={from}
			className={cn(
				"flex w-full flex-col gap-3",
				from === "user" && "items-end",
				className,
			)}
			{...props}
		/>
	);
}

/** A message's words: a pill for yours, plain page text for your agent's. */
export function MessageContent({
	from,
	className,
	...props
}: ComponentProps<"div"> & { from: "user" | "assistant" }) {
	return (
		<div
			className={cn(
				from === "user"
					? "max-w-[76%] whitespace-pre-wrap wrap-anywhere rounded-[22px] bg-selected px-4 py-2.5 text-[14px] leading-[1.6] shadow-[inset_0_0_0_1px_var(--border-quiet)]"
					: "flex w-full min-w-0 flex-col gap-3 wrap-anywhere",
				className,
			)}
			{...props}
		/>
	);
}

/** Only web addresses become links; anything else (javascript:, data:, relative) stays text. */
export function safeHref(url: string): string {
	return /^https?:\/\//i.test(url) ? url : "";
}

/** How each part of a reply looks: the chat's own type, never the browser's defaults. */
const parts: Components = {
	p: ({ children }) => <p className="m-0">{children}</p>,
	h1: ({ children }) => (
		<h3 className="m-0 mt-1 font-semibold text-[17px]">{children}</h3>
	),
	h2: ({ children }) => (
		<h3 className="m-0 mt-1 font-semibold text-[16px]">{children}</h3>
	),
	h3: ({ children }) => (
		<h4 className="m-0 mt-1 font-semibold text-[15px]">{children}</h4>
	),
	h4: ({ children }) => (
		<h4 className="m-0 mt-1 font-semibold text-[15px]">{children}</h4>
	),
	strong: ({ children }) => (
		<strong className="font-semibold">{children}</strong>
	),
	ul: ({ children }) => (
		<ul className="m-0 flex list-disc flex-col gap-1 pl-5 marker:text-muted-foreground">
			{children}
		</ul>
	),
	ol: ({ children, start }) => (
		<ol
			start={start}
			className="m-0 flex list-decimal flex-col gap-1 pl-5 marker:text-muted-foreground"
		>
			{children}
		</ol>
	),
	li: ({ children }) => (
		<li className="pl-1 [&>ol]:mt-1 [&>ul]:mt-1">{children}</li>
	),
	a: ({ children, href }) =>
		href ? (
			<a
				href={href}
				target="_blank"
				rel="noopener noreferrer nofollow"
				className="break-words text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
			>
				{children}
			</a>
		) : (
			<span>{children}</span>
		),
	code: ({ children, className }) =>
		// a fenced block carries a language-* class or spans lines; the pre around it sets the box
		className || String(children).includes("\n") ? (
			<code className="font-mono text-[13px]">{children}</code>
		) : (
			// code in a sentence, after Finish: a quiet chip, never a coloured block
			<code className="rounded-[4px] bg-hover px-1.5 py-px font-mono text-[12px] shadow-[inset_0_0_0_0.5px_var(--hair)]">
				{children}
			</code>
		),
	// a fenced block: highlighted, with its language and a copy button, on the app's black
	pre: ({ children }) => (
		<CodeBlock code={codeText(children)} lang={codeLanguage(children)} />
	),
	blockquote: ({ children }) => (
		// a quoted passage on a quiet fill with a hairline: no coloured bar down its side
		<blockquote className="m-0 flex flex-col gap-3 rounded-[12px] bg-hover px-4 py-3 text-soft-foreground shadow-[inset_0_0_0_0.5px_var(--hair)]">
			{children}
		</blockquote>
	),
	hr: () => <hr className="my-1 border-0 border-border border-t" />,
	// a table on the app's black, as code and the composer are: its heading row on a tint, no line
	// under the last row
	table: ({ children }) => (
		<div className="rim overflow-x-auto rounded-[14px] bg-background">
			<table className="w-full border-collapse text-[13.5px] [&_tr:last-child>td]:border-b-0">
				{children}
			</table>
		</div>
	),
	th: ({ children }) => (
		<th className="border-border border-b bg-[color-mix(in_srgb,var(--text)_4%,transparent)] px-3.5 py-2.5 text-left font-semibold text-[12.5px] text-soft-foreground">
			{children}
		</th>
	),
	td: ({ children }) => (
		<td className="border-[var(--border-quiet)] border-b px-3.5 py-2.5 align-top">
			{children}
		</td>
	),
};

/** A fenced block's text, from the code element inside its pre, without the closing newline. */
export function codeText(children: ReactNode): string {
	if (!isValidElement<{ children?: ReactNode }>(children)) return "";
	const inner = children.props.children;
	const text = Array.isArray(inner) ? inner.join("") : String(inner ?? "");
	return text.replace(/\n$/, "");
}

/** The language a fenced block names (```ts), from its code element's class, for the block's strip. */
export function codeLanguage(children: ReactNode): string | undefined {
	if (!isValidElement<{ className?: string }>(children)) return undefined;
	return /language-([\w+#-]+)/.exec(children.props.className ?? "")?.[1];
}

/**
 * After AI Elements' MessageResponse: your agent's words as Markdown, through Streamdown so a
 * reply still writing itself out never shows half a mark. Locked down, since a reply can carry
 * text an attacker planted in a page: raw HTML shows as text, never as markup (Streamdown's own
 * HTML plugins are replaced with none), images are left out (an image's address can carry data off without a
 * click), and only web addresses become links, which open in a new tab.
 */
export function MessageResponse({
	children,
	caret = false,
}: {
	children: string;
	/** A caret after the last word, while a reply is still writing itself out. */
	caret?: boolean;
}) {
	return (
		<Streamdown
			className={cn(
				"flex flex-col gap-3 text-[15px] leading-[1.72] [overflow-wrap:anywhere]",
				caret && "agent-caret",
			)}
			mode={caret ? "streaming" : "static"}
			rehypePlugins={[]}
			skipHtml
			disallowedElements={["img"]}
			urlTransform={safeHref}
			components={parts}
			controls={false}
			linkSafety={{ enabled: false }}
		>
			{children}
		</Streamdown>
	);
}
