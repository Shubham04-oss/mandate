import { cn } from "cn";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "#/components/ui/button.tsx";

/** What a field hands its control, so the label, hint and error are tied to it by id. */
export type Control = {
	id: string;
	"aria-invalid"?: true;
	"aria-describedby"?: string;
	"aria-labelledby"?: string;
};

/**
 * One labelled field: the label, the control, a hint under it and what's wrong with it. A `group`
 * is a set of choices (radios), named by its label instead of tied to it by `for`.
 */
export function FormField({
	id,
	label,
	optional = false,
	group = false,
	hint,
	error,
	children,
}: {
	/** The control's id; the label, hint and error build theirs from it. */
	id: string;
	label: string;
	optional?: boolean;
	group?: boolean;
	hint?: ReactNode;
	/** What's wrong with this field, said under it; marks the control invalid. */
	error?: string | null;
	children: (control: Control) => ReactNode;
}) {
	const labelId = `${id}-label`;
	const hintId = hint ? `${id}-hint` : undefined;
	const errorId = error ? `${id}-error` : undefined;
	const name = (
		<>
			{label}
			{optional ? (
				<span className="font-normal text-muted-foreground"> optional</span>
			) : null}
		</>
	);
	return (
		<div className="flex flex-col gap-2">
			{group ? (
				<span id={labelId} className="font-semibold text-[12.5px]">
					{name}
				</span>
			) : (
				<label
					id={labelId}
					htmlFor={id}
					className="font-semibold text-[12.5px]"
				>
					{name}
				</label>
			)}
			{children({
				id,
				"aria-invalid": error ? true : undefined,
				"aria-describedby":
					[hintId, errorId].filter(Boolean).join(" ") || undefined,
				...(group ? { "aria-labelledby": labelId } : {}),
			})}
			{hint ? (
				<span id={hintId} className="text-[11.5px] text-muted-foreground">
					{hint}
				</span>
			) : null}
			<InlineError id={errorId}>{error}</InlineError>
		</div>
	);
}

/** What went wrong, said where it happened and read out at once; nothing when all is well. */
export function InlineError({
	id,
	className,
	children,
}: {
	id?: string;
	className?: string;
	children?: ReactNode;
}) {
	if (!children) return null;
	return (
		<p
			id={id}
			role="alert"
			className={cn("m-0 text-[12.5px] text-danger-foreground", className)}
		>
			{children}
		</p>
	);
}

/**
 * A button whose request is under way: pressing it again does nothing, and with `saving` it says
 * what's happening. It stays focusable meanwhile, so focus isn't dropped to the page.
 */
export function BusyButton({
	busy,
	saving,
	className,
	children,
	...props
}: Omit<ComponentProps<typeof Button>, "disabled"> & {
	busy: boolean;
	saving?: string;
}) {
	return (
		<Button
			{...props}
			disabled={busy}
			focusableWhenDisabled
			className={cn(
				"aria-disabled:cursor-default aria-disabled:opacity-50",
				className,
			)}
		>
			{busy && saving ? saving : children}
		</Button>
	);
}
