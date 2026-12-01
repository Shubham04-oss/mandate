import { cn } from "cn";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Input } from "#/components/ui/input.tsx";
import { renamedTitle } from "#/lib/conversation.ts";

/**
 * A chat's title, renamed in place: Enter or leaving the field saves, Escape keeps the old one.
 * `onDone` gets the trimmed new title, or null when there's nothing to save (empty or unchanged).
 */
export function TitleField({
	title,
	label,
	onDone,
	inputRef,
	className,
}: {
	title: string;
	label: string;
	onDone: (title: string | null) => void;
	/** Also the focus target for the menu that opened it, so closing the menu doesn't blur it. */
	inputRef: RefObject<HTMLInputElement | null>;
	className?: string;
}) {
	const [draft, setDraft] = useState(title);
	// Enter saves and then unmounts the field, whose blur must not save a second time
	const done = useRef(false);
	const finish = (save: boolean) => {
		if (done.current) return;
		done.current = true;
		onDone(save ? renamedTitle(draft, title) : null);
	};
	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, [inputRef]);
	return (
		<Input
			ref={inputRef}
			aria-label={label}
			value={draft}
			maxLength={80}
			autoComplete="off"
			onChange={(e) => setDraft(e.target.value)}
			onKeyDown={(e) => {
				if (e.nativeEvent.isComposing) return;
				if (e.key === "Enter") {
					e.preventDefault();
					finish(true);
				} else if (e.key === "Escape") {
					// only the rename is cancelled, not whatever holds it
					e.preventDefault();
					e.stopPropagation();
					finish(false);
				}
			}}
			onBlur={() => finish(true)}
			className={cn("h-8 rounded-item px-2.5", className)}
		/>
	);
}
