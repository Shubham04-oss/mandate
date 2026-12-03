import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "cn";
import type { ReactNode } from "react";

/** A settings page opens with a heading and one line of lead; the eyebrow says where it applies. */
export function SettingsHeader({
	eyebrow,
	title,
	children,
}: {
	eyebrow: string;
	title: string;
	children: ReactNode;
}) {
	return (
		<header className="flex flex-col gap-1.5">
			<span className="text-meta text-muted-foreground">{eyebrow}</span>
			<h2 className="m-0 font-medium text-hero tracking-[-0.03em]">{title}</h2>
			<p className="m-0 max-w-[560px] text-muted-foreground text-read">
				{children}
			</p>
		</header>
	);
}

/** A group's small muted title, shared by sections that build their own cards. */
export const groupHeading =
	"m-0 pl-1 font-medium text-muted-foreground text-ui outline-none";

/** A titled group of settings in one card, rows divided by a line. */
export function SettingsGroup({
	id,
	title,
	children,
}: {
	id: string;
	title: string;
	children: ReactNode;
}) {
	return (
		<section aria-labelledby={id} className="flex flex-col gap-2.5">
			{/* focusable, so focus can land here when a row it held goes */}
			<h3 id={id} tabIndex={-1} className={groupHeading}>
				{title}
			</h3>
			{children}
		</section>
	);
}

export function SettingsCard({ children }: { children: ReactNode }) {
	return (
		<ul className="rim m-0 flex list-none flex-col rounded-card p-0">
			{children}
		</ul>
	);
}

/** One setting: what it does on the left, its control on the right, a note under both if needed. */
export function SettingRow({
	title,
	description,
	control,
	note,
}: {
	title: ReactNode;
	description: ReactNode;
	control: ReactNode;
	note?: ReactNode;
}) {
	return (
		<li className="flex min-h-[60px] flex-col justify-center gap-2.5 border-border border-t-[0.5px] px-5 py-3 first:border-t-0">
			<div className="flex items-center gap-4">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="font-medium text-body">{title}</span>
					<span className="text-meta text-muted-foreground tabular-nums">
						{description}
					</span>
				</div>
				{control}
			</div>
			{note ? (
				<p className="m-0 rounded-row bg-state-hover px-3 py-2.5 text-meta text-soft-foreground shadow-hair">
					{note}
				</p>
			) : null}
		</li>
	);
}

/**
 * The settings toggle: a flat track that fills with the ink colour when on, its knob turning to the
 * page colour, so it reads in either theme without a colour of its own.
 */
export function Toggle({ className, ...props }: SwitchPrimitive.Root.Props) {
	return (
		<SwitchPrimitive.Root
			data-slot="switch"
			className={cn(
				"group/toggle relative inline-flex h-[22px] w-9 shrink-0 cursor-pointer items-center rounded-full border-0 p-[3px] outline-none transition-[background-color] duration-200 ease-finish after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:bg-foreground data-unchecked:bg-[var(--hair-field)] data-disabled:cursor-not-allowed data-disabled:opacity-50",
				className,
			)}
			{...props}
		>
			<SwitchPrimitive.Thumb className="pointer-events-none block size-4 rounded-full bg-[var(--thumb)] transition-[transform,background-color] duration-200 ease-finish data-checked:translate-x-3.5 data-checked:bg-canvas" />
		</SwitchPrimitive.Root>
	);
}

/** A page's whole state in one quiet line: loading, not set up, couldn't load. */
export function Quiet({ children }: { children: ReactNode }) {
	return <p className="m-0 text-ui text-muted-foreground">{children}</p>;
}
