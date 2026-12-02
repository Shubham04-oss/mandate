import { type FormEvent, type RefObject, useId, useState } from "react";
import { starters } from "#/components/agent/starters.ts";
import { useStartConversation } from "#/components/agent/use-start-conversation.ts";
import { useMentionPicker } from "#/components/home/mention-picker.tsx";
import { AgentMark } from "#/components/icons/agent-mark.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "#/components/ui/input-group.tsx";
import { outgoing, type Pick } from "#/lib/mention.ts";

// Starters help someone new; after a few chats they're in the way.
const STARTERS_UNDER = 3;

/**
 * Starts a chat with your agent, or with the team bot `agentId`; your agent's starters show until
 * you've had a few chats. `@` picks a teammate to ask through your agent, or a team bot to chat with.
 */
export function Composer({
	agent,
	agentId,
	chats,
	inputRef,
}: {
	/** The agent's name, for the box's words. */
	agent: string;
	/** A team bot to ask instead of your own agent. */
	agentId?: string;
	/** Your chats with your own agent; without it no starters show. */
	chats?: number;
	inputRef: RefObject<HTMLInputElement | null>;
}) {
	const [ask, setAsk] = useState("");
	return (
		<section
			aria-label={agentId ? `Ask ${agent}` : "Ask your agent"}
			className="flex flex-col gap-3"
		>
			<AskBox
				agent={agent}
				agentId={agentId}
				value={ask}
				onChange={setAsk}
				inputRef={inputRef}
			/>
			{chats !== undefined && chats < STARTERS_UNDER ? (
				<Starters
					onPick={(text) => {
						setAsk(text);
						inputRef.current?.focus();
					}}
				/>
			) : null}
		</section>
	);
}

function AskBox({
	agent,
	agentId,
	value,
	onChange,
	inputRef,
}: {
	agent: string;
	agentId?: string;
	value: string;
	onChange: (value: string) => void;
	inputRef: RefObject<HTMLInputElement | null>;
}) {
	const start = useStartConversation();
	const [sending, setSending] = useState(false);
	const [picks, setPicks] = useState<Pick[]>([]);
	const mention = useMentionPicker({
		id: useId(),
		inputRef,
		value,
		onChange,
		onPick: (p) => setPicks((ps) => [...ps, p]),
		picked: picks.map((p) => p.name),
	});
	const out = outgoing(value, picks);
	const send = async (e: FormEvent) => {
		e.preventDefault();
		if (!out || sending) return;
		setSending(true);
		// A picked person is asked by your own agent, whatever bot this box is for.
		const to = out.agent ?? (out.own ? undefined : agentId);
		// Opens the conversation; on failure the words stay in the box.
		if (await start(out.message, to)) {
			onChange("");
			setPicks([]);
		}
		setSending(false);
	};
	return (
		<form onSubmit={send} className="relative w-full">
			{/* a disabled Send (empty box) must not dim the whole box, as the input group would */}
			<InputGroup className="h-12 rounded-full bg-raised pr-1.5 pl-3 has-disabled:bg-raised has-disabled:opacity-100 shadow-field has-[[data-slot=input-group-control]:focus-visible]:shadow-[inset_0_0_0_1.5px_var(--text)]">
				<InputGroupAddon align="inline-start" className="pl-0">
					<AgentMark size={26} />
				</InputGroupAddon>
				<InputGroupInput
					ref={inputRef}
					{...mention.inputProps}
					aria-label={`Ask ${agent}`}
					// a bot can do only what its team granted, so its box promises nothing
					placeholder={
						agentId
							? `Ask ${agent}, or @ a teammate`
							: `Ask ${agent} to read a page, or @ a teammate`
					}
					value={value}
					onChange={(e) => onChange(e.target.value)}
					onKeyDown={(e) => {
						if (mention.onKeyDown(e)) return;
						if (e.key === "Escape") e.currentTarget.blur();
					}}
					className="text-read"
				/>
				<InputGroupAddon align="inline-end" className="gap-2.5 pr-0">
					<InputGroupButton
						type="submit"
						variant="default"
						size="icon-sm"
						aria-label="Send"
						disabled={!out || sending}
						className="size-9 rounded-full"
					>
						<Icon name="send" size={16} />
					</InputGroupButton>
				</InputGroupAddon>
			</InputGroup>
			{mention.list}
		</form>
	);
}

function Starters({ onPick }: { onPick: (text: string) => void }) {
	return (
		<ul
			aria-label="Things your agent can do"
			className="m-0 flex w-full list-none flex-wrap gap-2 p-0"
		>
			{starters.map((action) => (
				<li key={action.title}>
					<button
						type="button"
						title={action.meta}
						onClick={() => onPick(action.prompt)}
						className="tap-target relative inline-flex h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border-0 bg-raised px-3 text-muted-foreground text-ui shadow-ring transition-[box-shadow,color] duration-140 ease-finish hover:text-foreground hover:shadow-ring-strong"
					>
						<Icon name={action.icon} size={14} strokeWidth={1.8} />
						{action.title}
					</button>
				</li>
			))}
		</ul>
	);
}
