import { cn } from "cn";
import { type FormEvent, type ReactNode, useState } from "react";
import { glass } from "#/components/agent/glass.ts";
import { Icon } from "#/components/icons/icon.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";

/** Whether the composer's button stops your agent or sends: Stop only while it works and nothing is written. */
export function composerAction(
	working: boolean,
	text: string,
	canStop: boolean,
): "stop" | "send" {
	return working && !text.trim() && canStop ? "stop" : "send";
}

/**
 * Where you write to your agent. Enter sends, Shift+Enter starts a new line. While your agent
 * works and nothing is written, the button stops it instead.
 */
export function Composer({
	label,
	placeholder,
	onSend,
	working = false,
	onStop,
	autoFocus,
	initial = "",
	before,
}: {
	label: string;
	placeholder: string;
	/** Resolves false when sending failed, so the words stay. */
	onSend: (text: string) => Promise<boolean>;
	working?: boolean;
	onStop?: () => void;
	autoFocus?: boolean;
	/** Words already in the box, as when a teammate's icon starts a chat that asks them. */
	initial?: string;
	/** A quiet control left of Send, such as where the message runs. */
	before?: ReactNode;
}) {
	const [text, setText] = useState(initial);
	const [sending, setSending] = useState(false);
	const stops = composerAction(working, text, onStop !== undefined) === "stop";

	const send = async () => {
		const words = text.trim();
		if (!words || sending) return;
		setSending(true);
		const sent = await onSend(words);
		setSending(false);
		if (sent) setText("");
	};

	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (stops) onStop?.();
		else void send();
	};

	return (
		<form
			aria-label={label}
			onSubmit={submit}
			// a glass bar over the chat (ORY-234); the ring firms while you write
			className={cn(
				glass,
				"g2 flex items-end gap-1.5 rounded-[20px] py-2 pr-2 pl-3.5 transition-[box-shadow] duration-140 ease-finish focus-within:shadow-composer-focus",
			)}
		>
			<Textarea
				aria-label={label}
				placeholder={placeholder}
				value={text}
				autoFocus={autoFocus}
				rows={1}
				onChange={(e) => setText(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
						e.preventDefault();
						if (!stops) void send();
					}
				}}
				className="max-h-48 min-h-0 flex-1 resize-none rounded-none border-0 bg-transparent px-1 py-2 text-[15px] text-foreground leading-[1.33] shadow-none placeholder:text-muted-foreground focus-visible:shadow-none focus-visible:ring-0 max-md:text-[16px] dark:bg-transparent dark:text-[#ededed] dark:placeholder:text-[#6e6e74]"
			/>
			{before}
			<Button
				type="submit"
				size="icon"
				aria-label={stops ? "Stop" : "Send"}
				disabled={!stops && (!text.trim() || sending)}
				// the design's light round button with a dark mark, in both themes
				className="g2 size-9 flex-none rounded-xl bg-[#ededed] text-[#0a0a0b] shadow-none transition-[background-color,opacity] duration-120 ease-finish hover:bg-white disabled:opacity-40"
			>
				{stops ? (
					<span aria-hidden="true" className="size-3 rounded-xs bg-current" />
				) : (
					<Icon name="arrow-up" size={18} />
				)}
			</Button>
		</form>
	);
}
