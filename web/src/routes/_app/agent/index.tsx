import { createFileRoute, Link } from "@tanstack/react-router";
import { useRef } from "react";
import { Composer } from "#/components/agent/composer.tsx";
import { StateMark } from "#/components/agent/marks.tsx";
import { starters } from "#/components/agent/starters.ts";
import { useStartConversation } from "#/components/agent/use-start-conversation.ts";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { AgentMark } from "#/components/icons/agent-mark.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";

export const Route = createFileRoute("/_app/agent/")({
	head: () => ({ meta: [{ title: `Your agent · ${brand.name}` }] }),
	staticData: { title: "Your agent" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	loader: keepOnFailedRefresh(async () => ({
		conversations: (await api.conversations.list()).items,
	})),
	component: NewConversation,
});

/**
 * Puts a starter in the composer and the cursor after it, as if typed, so React's own change
 * handling keeps the composer's words.
 * ponytail: reaches into the composer's box from outside, so it leans on it being one textarea.
 */
function fillComposer(box: HTMLElement | null, text: string) {
	const field = box?.querySelector("textarea");
	const setValue = Object.getOwnPropertyDescriptor(
		HTMLTextAreaElement.prototype,
		"value",
	)?.set;
	if (!field || !setValue) return;
	setValue.call(field, text);
	field.dispatchEvent(new Event("input", { bubbles: true }));
	field.focus();
	field.setSelectionRange(text.length, text.length);
}

/** How many of your latest chats the strip under the cards shows. */
const STRIP_CHATS = 3;

/** A new chat with your agent: the composer, what it can do as cards, and your latest chats. */
function NewConversation() {
	const { conversations } = Route.useLoaderData();
	const start = useStartConversation();
	const box = useRef<HTMLDivElement>(null);
	const latest = [...conversations]
		.sort((a, b) => b.updated_at.localeCompare(a.updated_at))
		.slice(0, STRIP_CHATS);
	return (
		<div className="flex flex-1 flex-col items-center px-4 pt-[12vh] pb-12">
			<div className="flex w-full max-w-[640px] flex-col">
				<div className="flex flex-col items-center text-center">
					<AgentMark size={52} />
					<h2 className="m-0 mt-4 text-balance text-display">
						What should your agent do?
					</h2>
					<p className="m-0 mt-1.5 text-muted-foreground text-ui">
						It reads pages as you, and asks before it changes anything.
					</p>
				</div>
				<div ref={box} className="mt-7">
					<Composer
						label="Ask your agent"
						placeholder="Ask your agent to read a page or fill in a form"
						onSend={start}
						autoFocus
					/>
				</div>
				<ul
					aria-label="Things your agent can do"
					className="m-0 mt-6 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2"
				>
					{starters.map((s) => (
						<li key={s.title}>
							<button
								type="button"
								onClick={() => fillComposer(box.current, s.prompt)}
								className="flex w-full cursor-pointer items-center gap-3 rounded-section border-0 bg-raised px-4 py-3 text-left shadow-card transition-[box-shadow] duration-140 ease-finish hover:shadow-card-hover"
							>
								<span
									aria-hidden="true"
									className="grid size-9 shrink-0 place-items-center rounded-full bg-state-selected text-soft-foreground shadow-hair"
								>
									<Icon name={s.icon} size={18} strokeWidth={1.8} />
								</span>
								<span className="flex min-w-0 flex-col gap-0.5">
									<span className="truncate font-label text-foreground text-ui">
										{s.title}
									</span>
									<span className="truncate text-meta text-muted-foreground">
										{s.meta}
									</span>
								</span>
							</button>
						</li>
					))}
				</ul>
				{latest.length ? (
					<nav
						aria-label="Your latest chats"
						className="mt-8 flex flex-wrap items-center gap-2"
					>
						<span className="mr-1 text-meta text-muted-foreground">Recent</span>
						{latest.map((c) => (
							<Link
								key={c.id}
								to="/agent/$conversationId"
								params={{ conversationId: c.id }}
								className="tap-target relative flex h-8 max-w-[220px] items-center gap-2 rounded-full bg-raised px-3 text-soft-foreground text-ui no-underline shadow-ring transition-[box-shadow,color] duration-120 ease-finish hover:text-foreground hover:shadow-ring-strong"
							>
								<StateMark state={c.state} />
								<span className="truncate">{c.title}</span>
							</Link>
						))}
						<Link
							to="/agent/chats"
							className="tap-target relative ml-auto flex items-center gap-1 text-meta text-muted-foreground no-underline transition-[color] duration-120 ease-finish hover:text-foreground"
						>
							All chats
							<Icon name="chevron-right" size={14} />
						</Link>
					</nav>
				) : null}
			</div>
		</div>
	);
}
