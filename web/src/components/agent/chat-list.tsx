import { Link, useRouter } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { StateMark } from "#/components/agent/marks.tsx";
import { TitleField } from "#/components/agent/title-field.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import {
	type Agent,
	api,
	type Conversation,
	type ConversationChange,
} from "#/lib/api/index.ts";
import {
	chatChangeError,
	chatGroups,
	chatName,
	chatSections,
	titleTags,
} from "#/lib/conversation.ts";
import { clock, formatTime, formatWhen, usePref } from "#/lib/preferences.ts";

/**
 * Your chats: the pinned ones on top, then the rest by Today, Yesterday and Earlier, newest first.
 * Each row's menu renames, pins or archives it; the archived list unarchives instead.
 */
export function ChatList({
	conversations,
	agents = [],
	archived = false,
	query,
}: {
	conversations: Conversation[];
	/** The agents you may use: your own names a row whose chat doesn't say its agent. */
	agents?: Pick<Agent, "id" | "kind" | "name">[];
	/** The archived chats, which have Unarchive in place of the menu. */
	archived?: boolean;
	/** What they were searched for, if anything, to say when nothing matched. */
	query?: string;
}) {
	const timeFormat = usePref(clock);
	const {
		renaming,
		setRenaming,
		saving,
		archiving,
		setArchiving,
		field,
		change,
		rename,
	} = useChatActions();

	const sections = archived
		? chatGroups(conversations)
		: chatSections(conversations);
	const own = agents.find((a) => a.kind === "personal")?.name;
	const tags = titleTags(conversations, (iso) => formatTime(iso, timeFormat));
	if (sections.length === 0)
		return (
			<p className="m-0 px-3 pt-4 text-muted-foreground text-ui">
				{query
					? `No ${archived ? "archived " : ""}chats match “${query.trim()}”.`
					: archived
						? "No archived chats."
						: "Nothing yet. What you ask your agent shows up here."}
			</p>
		);
	return (
		<>
			{sections.map((section) => (
				<div key={section.label} className="flex flex-col">
					<h4 className="m-0 px-3 pt-4 pb-1.5 font-label text-meta text-muted-foreground">
						{section.label}
					</h4>
					<ul className="m-0 flex list-none flex-col p-0">
						{section.chats.map((c) => {
							const title = chatName(
								saving?.id === c.id ? saving.title : c.title,
							);
							// every row names its agent, your own included
							const agent = c.agent?.name ?? own;
							const when = formatWhen(c.updated_at, timeFormat);
							// a shared title's tag, unless the agent or time on the row already tells them apart
							const tag = tags.get(c.id);
							const extra = tag !== agent && tag !== when ? tag : undefined;
							return (
								<li
									key={c.id}
									className="flex h-9 items-center gap-1 rounded-row pr-1 transition-[background-color] duration-140 ease-finish hover:bg-hover dark:hover:bg-[#ffffff0a]"
								>
									{renaming === c.id ? (
										<TitleField
											inputRef={field}
											title={c.title}
											label="Chat title"
											onDone={(t) => void rename(c, t)}
											className="ml-1 flex-1"
										/>
									) : (
										<Link
											to="/agent/$conversationId"
											params={{ conversationId: c.id }}
											title={title}
											className="flex h-full min-w-0 flex-1 items-center gap-3 rounded-row pl-3 text-foreground text-ui no-underline"
										>
											<span className="flex min-w-0 flex-1 items-baseline gap-2">
												<span className="min-w-0 truncate">{title}</span>
												{extra ? (
													<span className="flex-none text-meta text-muted-foreground tabular-nums">
														{extra}
													</span>
												) : null}
											</span>
											{agent ? (
												<span className="max-w-[35%] flex-none truncate text-meta text-muted-foreground">
													{agent}
												</span>
											) : null}
											<StateMark state={c.state} />
											<span className="flex-none text-meta text-muted-foreground tabular-nums">
												{when}
											</span>
										</Link>
									)}
									{archived ? (
										<Button
											variant="ghost"
											size="xs"
											aria-label={`Unarchive ${chatName(c.title)}`}
											onClick={() =>
												void change(c, { archived: false }, "Chat unarchived")
											}
										>
											Unarchive
										</Button>
									) : (
										<ChatMenu
											chat={c}
											field={field}
											onRename={() => setRenaming(c.id)}
											onPin={() => void change(c, { pinned: !c.pinned })}
											onArchive={() => setArchiving(c)}
										/>
									)}
								</li>
							);
						})}
					</ul>
				</div>
			))}
			<ArchiveDialog chat={archiving} onClose={() => setArchiving(null)} />
		</>
	);
}

/**
 * Renaming, pinning and archiving a chat, wherever chats are listed (the chats page, the sidebar):
 * which row is being renamed, the title while it saves, the chat waiting on the archive confirm.
 */
export function useChatActions() {
	const router = useRouter();
	const [renaming, setRenaming] = useState<string | null>(null);
	// the new title while it saves, so the old one doesn't come back until the list reloads
	const [saving, setSaving] = useState<{ id: string; title: string } | null>(
		null,
	);
	const [archiving, setArchiving] = useState<Conversation | null>(null);
	const field = useRef<HTMLInputElement>(null);
	const change = async (
		c: Conversation,
		to: ConversationChange,
		said?: string,
	) => {
		try {
			await api.conversations.update(c.id, to);
			if (said) toast(said);
			await router.invalidate();
		} catch (e) {
			toast(chatChangeError(e));
		}
	};
	const rename = async (c: Conversation, title: string | null) => {
		setRenaming(null);
		if (!title) return;
		setSaving({ id: c.id, title });
		await change(c, { title });
		setSaving(null);
	};
	return {
		renaming,
		setRenaming,
		saving,
		archiving,
		setArchiving,
		field,
		change,
		rename,
	};
}

/** A chat's ⋯ menu: Rename, Pin or Unpin, Archive. */
export function ChatMenu({
	chat,
	field,
	onRename,
	onPin,
	onArchive,
	className,
}: {
	chat: Conversation;
	/** The rename field, which takes focus when the menu closes onto it. */
	field: React.RefObject<HTMLInputElement | null>;
	onRename: () => void;
	onPin: () => void;
	onArchive: () => void;
	className?: string;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={`Options for ${chatName(chat.title)}`}
						className={className}
					/>
				}
			>
				<Icon name="ellipsis" aria-hidden="true" />
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="end"
				className="w-44"
				// Rename puts a field where the title was; focus goes there, not back here
				finalFocus={() => field.current ?? true}
			>
				<DropdownMenuItem onClick={onRename}>
					<Icon name="pencil" size={14} strokeWidth={1.8} />
					Rename
				</DropdownMenuItem>
				<DropdownMenuItem onClick={onPin}>
					{chat.pinned ? (
						<Icon name="pin-off" aria-hidden="true" />
					) : (
						<Icon name="pin" aria-hidden="true" />
					)}
					{chat.pinned ? "Unpin" : "Pin"}
				</DropdownMenuItem>
				<DropdownMenuItem onClick={onArchive}>
					<Icon name="archive" aria-hidden="true" />
					Archive
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** Archiving asks first: the chat leaves the list, though nothing in it is deleted. */
export function ArchiveDialog({
	chat,
	onClose,
}: {
	chat: Conversation | null;
	onClose: () => void;
}) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Kept while the dialog fades out, so its words don't empty mid-animation.
	const shown = useRef(chat);
	if (chat && chat !== shown.current) shown.current = chat;

	const archive = async () => {
		if (!chat || busy) return;
		setBusy(true);
		try {
			await api.conversations.update(chat.id, { archived: true });
			setError(null);
			toast("Chat archived");
			onClose();
			void router.invalidate();
		} catch (e) {
			setError(chatChangeError(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<AlertDialog
			open={chat !== null}
			onOpenChange={(open) => {
				if (!open) {
					setError(null);
					onClose();
				}
			}}
		>
			<AlertDialogContent className="w-[400px]">
				<AlertDialogHeader>
					<AlertDialogTitle>Archive this chat?</AlertDialogTitle>
					<AlertDialogDescription className="[overflow-wrap:anywhere]">
						“{shown.current?.title}” leaves your chats and moves to Archived,
						where you can unarchive it. Nothing in it is deleted.
					</AlertDialogDescription>
				</AlertDialogHeader>
				{error ? (
					<p role="alert" className="m-0 text-danger-text text-ui">
						{error}
					</p>
				) : null}
				<AlertDialogFooter>
					<AlertDialogCancel>Cancel</AlertDialogCancel>
					<AlertDialogAction disabled={busy} onClick={archive}>
						Archive
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
