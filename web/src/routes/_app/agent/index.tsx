import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { Composer } from "#/components/agent/composer.tsx";
import { StarterPrompts } from "#/components/agent/starter-prompts.tsx";
import { useStartConversation } from "#/components/agent/use-start-conversation.ts";
import { mainAgent } from "#/components/app/sidebar/model.ts";
import { isOwn } from "#/lib/agent-profile.ts";
import { avatarFor } from "#/lib/avatars.ts";
import { brand } from "#/lib/brand.ts";
import { sidebarMainAgent, usePref } from "#/lib/preferences.ts";

const appRoute = getRouteApi("/_app");

export type NewChatSearch = { with?: string; ask?: string };

export const Route = createFileRoute("/_app/agent/")({
	head: () => ({ meta: [{ title: `Your agent · ${brand.name}` }] }),
	staticData: { title: "Your agent" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	// `with`: the agent a sidebar icon picked; `ask`: a teammate to ask, put in the box
	validateSearch: (s: Record<string, unknown>): NewChatSearch => ({
		with: typeof s.with === "string" && s.with ? s.with : undefined,
		ask: typeof s.ask === "string" && s.ask ? s.ask.slice(0, 80) : undefined,
	}),
	component: NewConversation,
});

/**
 * A new chat with nothing said yet (ORY-234): no header pill, only the agent itself in the middle,
 * its name and what it's for, and the box at the bottom. The first message starts it.
 */
function NewConversation() {
	const { agents, me } = appRoute.useLoaderData();
	const search = Route.useSearch();
	// the agent an icon picked, else the sidebar's main agent, else your own
	const main = mainAgent(
		agents,
		me.person.id,
		usePref(sidebarMainAgent(me.person.id)),
	);
	const agent = agents.find((a) => a.id === search.with && a.enabled) ?? main;
	const picked = agent && !isOwn(agent, me.person.id) ? agent : undefined;
	const name = agent?.name ?? "your agent";
	const begin = useStartConversation();
	const start = (text: string) => begin(text, picked?.id);
	// a new pick or teammate starts a fresh box, leaving any starter behind
	const fresh = `${search.with ?? ""}:${search.ask ?? ""}`;
	// a starter's words, numbered so picking the same one again starts its box afresh
	// ponytail: a pick replaces whatever was typed; lift the composer's text to keep it
	const [picks, setStarter] = useState<{
		text: string;
		n: number;
		fresh: string;
	} | null>(null);
	const starter = picks?.fresh === fresh ? picks : null;
	const box = useRef<HTMLDivElement>(null);
	// the box comes back with the words in it: the caret goes after them, ready to finish
	useEffect(() => {
		const field = starter && box.current?.querySelector("textarea");
		if (!field) return;
		field.focus();
		field.setSelectionRange(field.value.length, field.value.length);
	}, [starter]);
	return (
		<div className="flex min-h-0 flex-1">
			<section
				aria-label={`New chat with ${name}`}
				className="flex min-h-0 min-w-0 flex-1 flex-col"
			>
				{/* nothing said yet: the agent itself, its name, and what it's for, from the core */}
				<div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 pb-[8vh] text-center">
					<AgentAvatar
						character={avatarFor(agent ?? { id: me.person.id })}
						size={96}
						label={agent?.name}
					/>
					<h2 className="m-0 mt-4 font-semibold text-[22px] text-foreground tracking-[-0.02em]">
						{agent?.name ?? "Your agent"}
					</h2>
					{/* what it's for, from the core; an agent with no description asks */}
					<p className="m-0 mt-1.5 max-w-[420px] text-pretty text-muted-foreground text-ui">
						{agent?.description || "What should we work on?"}
					</p>
					<StarterPrompts
						onPick={(text) =>
							setStarter((s) => ({ text, n: (s?.n ?? 0) + 1, fresh }))
						}
					/>
				</div>
				<div className="relative flex-none px-4 pt-2 pb-6 sm:px-10">
					<div ref={box} className="mx-auto max-w-[680px]">
						<Composer
							key={`${fresh}:${starter?.n ?? 0}`}
							label={`Message ${name}`}
							placeholder={`Message ${name}`}
							onSend={start}
							initial={
								starter?.text ?? (search.ask ? `Ask ${search.ask} ` : "")
							}
							autoFocus
						/>
					</div>
				</div>
			</section>
		</div>
	);
}
