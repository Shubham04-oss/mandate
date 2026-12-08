import { cn } from "cn";
import type { ComponentProps } from "react";
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom";
import { Icon } from "#/components/icons/icon.tsx";

/**
 * After AI Elements' Conversation: the chat's own scroll area. It follows a reply as it grows and
 * stops following once you scroll up to read, without the page around it ever moving.
 */
export function Conversation({
	className,
	...props
}: ComponentProps<typeof StickToBottom>) {
	return (
		<StickToBottom
			className={cn("relative min-h-0 flex-1 overflow-y-hidden", className)}
			initial="instant"
			resize="smooth"
			role="log"
			{...props}
		/>
	);
}

export function ConversationContent({
	className,
	...props
}: ComponentProps<typeof StickToBottom.Content>) {
	return (
		<StickToBottom.Content
			className={cn("flex flex-col gap-[22px]", className)}
			{...props}
		/>
	);
}

/**
 * Back to the newest message, shown only once you've scrolled away from it. Always mounted, so it
 * fades in and out instead of popping, and is inert while hidden.
 */
export function ConversationScrollButton({
	className,
}: {
	className?: string;
}) {
	const { isAtBottom, scrollToBottom } = useStickToBottomContext();
	return (
		<button
			type="button"
			aria-label="Go to the newest message"
			onClick={() => scrollToBottom()}
			inert={isAtBottom}
			aria-hidden={isAtBottom || undefined}
			className={cn(
				"absolute bottom-3 left-1/2 grid size-8 -translate-x-1/2 cursor-pointer place-items-center rounded-full border-0 bg-raised text-soft-foreground shadow-card transition-[opacity,scale,color] duration-120 ease-finish hover:text-foreground",
				isAtBottom && "pointer-events-none scale-[0.97] opacity-0",
				className,
			)}
		>
			<Icon name="chevron-right" size={18} className="rotate-90" />
		</button>
	);
}
