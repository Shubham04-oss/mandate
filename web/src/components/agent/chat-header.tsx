import { cn } from "cn";
import { useRef, useState } from "react";
import {
	AgentAvatar,
	agentAvatarState,
} from "#/components/agent/agent-avatar.tsx";
import { glass } from "#/components/agent/glass.ts";
import { TitleField } from "#/components/agent/title-field.tsx";
import { useAgentPanel } from "#/components/agent/tools-panel.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import type { AvatarId } from "#/lib/avatars.ts";
import type { RunStatus } from "#/lib/run-state.ts";

/**
 * The chat's head: a glass pill with the agent's character resting on its left end and its name
 * (the character shows how it stands), opening the agent's panel; then the chat's own name, renamed
 * in place.
 */
export function ChatHeader({
	name,
	character,
	status,
	title,
	onRename,
}: {
	name: string;
	character: AvatarId;
	/** The chat's run; none yet on a new chat, which is idle. */
	status?: RunStatus;
	/** The chat's own name; none on a new chat. */
	title?: string;
	/** Saves a new name; the head shows it from then on. */
	onRename?: (title: string) => Promise<void>;
}) {
	const panel = useAgentPanel();
	return (
		<div className="flex min-w-0 max-w-full items-center gap-3">
			<button
				type="button"
				onClick={panel.toggle}
				aria-expanded={panel.open}
				aria-label={`${name} tools`}
				className={cn(
					glass,
					"relative ml-[26px] flex h-9 min-w-0 cursor-pointer items-center g2 gap-2 rounded-xl border-0 py-0 pr-3.5 pl-[34px] font-label text-body text-foreground transition-[background-color] duration-140 ease-finish hover:bg-[var(--glass-solid)] aria-expanded:bg-[var(--glass-solid)]",
				)}
			>
				<AgentAvatar
					character={character}
					state={status ? agentAvatarState(status.state) : "idle"}
					size={60}
					className="-left-8 -mt-8 pointer-events-none absolute top-1/2 drop-shadow-character"
				/>
				<span className="truncate">{name}</span>
				<Icon
					name="chevron-down"
					size={14}
					// points right while the panel is shut, left once it's open
					className={cn(
						"shrink-0 text-muted-foreground transition-transform duration-160 ease-finish",
						panel.open ? "rotate-90" : "-rotate-90",
					)}
				/>
			</button>
			{title && onRename ? (
				<ChatTitle title={title} onRename={onRename} />
			) : null}
		</div>
	);
}

/** The chat's name beside the pill: a click turns it into a field, Enter or leaving it saves. */
function ChatTitle({
	title,
	onRename,
}: {
	title: string;
	onRename: (title: string) => Promise<void>;
}) {
	const [editing, setEditing] = useState(false);
	// the new name while it saves, so the old one doesn't flash back
	const [saving, setSaving] = useState<string | null>(null);
	const field = useRef<HTMLInputElement>(null);
	if (editing)
		return (
			<TitleField
				inputRef={field}
				title={title}
				label="Chat title"
				className="h-9 w-[280px] max-w-[40vw]"
				onDone={(t) => {
					setEditing(false);
					if (!t) return;
					setSaving(t);
					void onRename(t).finally(() => setSaving(null));
				}}
			/>
		);
	return (
		<button
			type="button"
			onClick={() => setEditing(true)}
			aria-label={`Rename ${saving ?? title}`}
			title="Rename"
			className="group/title flex h-9 min-w-0 max-w-[40vw] cursor-pointer items-center gap-1.5 rounded-[10px] g2 border-0 bg-transparent px-2 text-[14px] text-muted-foreground outline-none transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
		>
			<span className="truncate">{saving ?? title}</span>
			<Icon
				name="pencil"
				size={12}
				strokeWidth={1.8}
				className="flex-none opacity-0 transition-opacity duration-140 group-hover/title:opacity-100 group-focus-visible/title:opacity-100"
			/>
		</button>
	);
}
