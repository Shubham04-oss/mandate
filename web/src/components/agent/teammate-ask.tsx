import { useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { hairline } from "#/components/agent/glass.ts";
import { ChatAskReply } from "#/components/app/request-reply.tsx";
import type { Agent, MemberRequest } from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
import { nameOf } from "#/lib/requests.ts";

/**
 * The teammates' questions waiting on you that belong in this chat: only the ones tied to it. A
 * question tied to no chat waits on Home and Needs you, never at the end of every chat.
 * ponytail: the core doesn't say where in a chat a question arrived, so they show at its end.
 */
export function asksInChat(
	waiting: MemberRequest[],
	chat: string,
): MemberRequest[] {
	return waiting.filter((r) => r.conversation === chat);
}

/** A teammate's question in the chat, with their agent's character at their initial's corner. */
export function TeammateAsk({
	request: r,
	agents,
}: {
	request: MemberRequest;
	/** The agents you can see, for the asker's agent's picked character. */
	agents: Pick<Agent, "id" | "avatar">[];
}) {
	const name = nameOf(r.from);
	// once answered it leaves the list on the next load; meanwhile it says what happened
	const [outcome, setOutcome] = useState<string | null>(null);
	const theirs = agents.find((a) => a.id === r.agent.id) ?? r.agent;
	return (
		<article
			aria-label={`${name} asks`}
			className="flex items-start gap-3 text-[15px] leading-[1.6]"
		>
			<span aria-hidden="true" className="relative size-[30px] flex-none">
				<span className="absolute inset-0 grid place-items-center rounded-full bg-linear-160 from-[#6b5246] to-[#1a1a1d] font-semibold text-[#ededed] text-[12px] shadow-[inset_0_0_0_0.5px_#ffffff1a]">
					{name.trim().charAt(0).toUpperCase()}
				</span>
				<AgentAvatar
					character={avatarFor(theirs)}
					size={13}
					className="-right-[3px] -bottom-0.5 absolute drop-shadow-character"
				/>
			</span>
			<div className="flex min-w-0 flex-col gap-2">
				<span className="flex items-center gap-2 font-semibold text-[13px] text-foreground dark:text-[#ededed]">
					{name}
					{outcome ? null : (
						<span
							role="img"
							aria-label="needs you"
							className="size-1.5 rounded-full bg-gold-deep"
						/>
					)}
				</span>
				<p className="m-0 whitespace-pre-wrap text-foreground [overflow-wrap:anywhere] dark:text-[#ededed]">
					{r.question}
				</p>
				{outcome ? (
					<p className="m-0 text-meta text-muted-foreground">{outcome}</p>
				) : (
					<ChatAskReply
						request={r}
						onDone={setOutcome}
						primary="bg-glass-on text-foreground hover:bg-state-active dark:text-[#ededed]"
						secondary={hairline}
					/>
				)}
			</div>
		</article>
	);
}
