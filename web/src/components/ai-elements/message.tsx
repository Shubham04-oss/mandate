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
					? // a faint bubble on the dark page (ORY-234), the app's selected fill in light
						"max-w-[78%] whitespace-pre-wrap wrap-anywhere rounded-[18px] bg-selected px-3.5 py-2.5 text-[15px] leading-[1.6] shadow-hair dark:bg-[#ffffff0f] text-foreground dark:shadow-[inset_0_0_0_0.5px_#ffffff14]"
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
		<h3 className="m-0 mt-2 text-balance text-title">{children}</h3>
	),
	h2: ({ children }) => (
		<h3 className="m-0 mt-2 text-balance font-semibold text-read">
			{children}
		</h3>
	),
	h3: ({ children }) => (
		<h4 className="m-0 text-balance font-label text-read">{children}</h4>
	),
	h4: ({ children }) => (
		<h4 className="m-0 text-balance font-label text-read">{children}</h4>
	),
	strong: ({ children }) => <strong className="font-label">{children}</strong>,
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
				{/* The destination's host, so link text can't hide where data goes; a bare address already shows it. */}
				{startsWithHost(children, href) ? null : (
					<span className="ml-1 inline-block text-muted-foreground text-xs no-underline">
						({hostOf(href)})
					</span>
				)}
			</a>
		) : (
			<span>{children}</span>
		),
	code: ({ children, className }) =>
		// a fenced block carries a language-* class or spans lines; the pre around it sets the box
		className || String(children).includes("\n") ? (
			<code className="font-mono text-ui">{children}</code>
		) : (
			// code in a sentence, after Finish: a quiet chip, never a coloured block
			<code className="rounded-xs bg-hover px-1.5 py-px font-mono text-[12px] leading-none shadow-hair">
				{children}
			</code>
		),
	// a fenced block: highlighted, with its language and a copy button, on the app's black
	pre: ({ children }) => (
		<CodeBlock code={codeText(children)} lang={codeLanguage(children)} />
	),
	blockquote: ({ children }) => (
		// a quoted passage on a quiet fill with a hairline: no coloured bar down its side
		<blockquote className="m-0 flex flex-col gap-3 rounded-row bg-state-hover px-4 py-3 text-soft-foreground shadow-hair">
			{children}
		</blockquote>
	),
	hr: () => <hr className="my-1 border-0 border-border border-t" />,
	// a table on the app's darkest, as code and the composer are: its heading row on the hover fill,
	// no line under the last row
	table: ({ children }) => (
		<div className="overflow-x-auto rounded-row bg-background shadow-ring">
			<table className="w-full border-collapse text-ui [&_tr:last-child>td]:border-b-0">
				{children}
			</table>
		</div>
	),
	th: ({ children }) => (
		<th className="border-border border-b bg-hover px-3 py-2 text-left font-label text-meta text-soft-foreground">
			{children}
		</th>
	),
	td: ({ children }) => (
		<td className="border-border border-b px-3 py-2 align-top">{children}</td>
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
				"flex flex-col gap-2.5 text-[15px] leading-[1.6] [overflow-wrap:anywhere] [text-wrap:pretty] text-soft-foreground",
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

/**
 * Whether a link's words begin with the very host it goes to (`acme.com/pricing` to acme.com), so
 * the host after it would only repeat them. Anything else, lookalikes included, keeps the host.
 */
export function startsWithHost(children: ReactNode, href: string): boolean {
	const words = [children].flat().every((c) => typeof c === "string")
		? [children].flat().join("")
		: "";
	const host = hostOf(href).replace(/^www\./, "");
	const shown = words
		.trim()
		.replace(/^https?:\/\//i, "")
		.replace(/^www\./i, "");
	return host !== "" && `${shown}/`.toLowerCase().startsWith(`${host}/`);
}

function hostOf(href: string): string {
	try {
		return new URL(href).host;
	} catch {
		return href;
	}
}
