import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "cn";
import type { ReactNode } from "react";
import { type Scene, sceneUrl } from "#/components/auth/auth-layout.tsx";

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

/**
 * A page with little on it: a painted scene fills the left, fading into the surface, and the page's
 * few rows sit on the right. Fills the whole pane (`fullBleed` in settings-dialog); stacks on a phone.
 */
export function SettingsScene({
	scene,
	art,
	children,
}: {
	scene: Scene;
	/** What stands on the scene, such as an agent or the person's picture. */
	art?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="flex min-h-full max-[720px]:flex-col">
			<div className="relative w-[42%] flex-none max-[720px]:h-44 max-[720px]:w-full">
				<div
					aria-hidden
					className="scene scene-dim absolute inset-0 [mask-image:linear-gradient(to_right,#000_35%,#0009_65%,transparent)] max-[720px]:[mask-image:linear-gradient(to_bottom,#000_45%,transparent)]"
					style={{ backgroundImage: `url(${sceneUrl(scene, "narrow")})` }}
				/>
				{art ? (
					<div className="absolute inset-0 grid place-items-center pr-[12%] max-[720px]:pr-0">
						{art}
					</div>
				) : null}
			</div>
			<div className="flex min-w-0 flex-1 flex-col justify-center gap-6 py-14 pr-10 pl-4 max-[720px]:justify-start max-[720px]:px-4 max-[720px]:pt-0 max-[720px]:pb-10">
				{children}
			</div>
		</div>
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

/**
 * Two or three presets in place of many switches: each a card with its name and one line on what
 * it does. Buttons, not radios: a radio saves on each arrow key. No card is pressed while the
 * settings under it were picked by hand (Custom).
 */
export function PresetPicker<V extends string>({
	label,
	presets,
	value,
	disabled,
	onChoose,
}: {
	label: string;
	presets: readonly (readonly [V, string, string])[];
	/** The preset that matches what's saved; null when none does. */
	value: V | null;
	disabled?: boolean;
	onChoose: (value: V) => void;
}) {
	return (
		<fieldset
			aria-label={label}
			className="m-0 grid min-w-0 grid-cols-1 gap-2 border-0 p-0 sm:grid-cols-3"
		>
			{presets.map(([v, title, about]) => (
				<button
					key={v}
					type="button"
					aria-pressed={value === v}
					aria-disabled={disabled || undefined}
					onClick={() => {
						if (!disabled && v !== value) onChoose(v);
					}}
					className="flex cursor-pointer flex-col items-start gap-0.5 rounded-row border-0 bg-transparent p-3 text-left shadow-ring transition-[box-shadow,background-color] duration-140 ease-finish hover:bg-state-hover aria-pressed:shadow-[inset_0_0_0_1.5px_var(--text)] aria-disabled:cursor-default aria-disabled:hover:bg-transparent"
				>
					<span className="font-label text-foreground text-ui">{title}</span>
					<span className="text-meta text-muted-foreground">{about}</span>
				</button>
			))}
		</fieldset>
	);
}

/** A page's whole state in one quiet line: loading, not set up, couldn't load. */
export function Quiet({ children }: { children: ReactNode }) {
	return <p className="m-0 text-ui text-muted-foreground">{children}</p>;
}
