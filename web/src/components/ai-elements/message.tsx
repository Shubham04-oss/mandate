import { cn } from "cn";
import type { ComponentProps } from "react";
import { type Components, Streamdown } from "streamdown";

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
			<code className="rounded-[5px] bg-hover px-1 py-px font-mono text-[0.88em]">
				{children}
			</code>
		),
	pre: ({ children }) => (
		<pre className="m-0 overflow-x-auto rounded-[12px] bg-hover px-4 py-3 leading-[1.6]">
			{children}
		</pre>
	),
	blockquote: ({ children }) => (
		<blockquote className="m-0 flex flex-col gap-3 border-border-strong border-l-2 pl-4 text-soft-foreground">
			{children}
		</blockquote>
	),
	hr: () => <hr className="my-1 border-0 border-border border-t" />,
	table: ({ children }) => (
		<div className="overflow-x-auto rounded-[12px] shadow-[inset_0_0_0_1px_var(--border-quiet)]">
			<table className="w-full border-collapse text-[13.5px]">{children}</table>
		</div>
	),
	th: ({ children }) => (
		<th className="border-border border-b px-3 py-2 text-left font-semibold">
			{children}
		</th>
	),
	td: ({ children }) => (
		<td className="border-[var(--border-quiet)] border-b px-3 py-2 align-top">
			{children}
		</td>
	),
};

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
