import { cn } from "cn";
import type { ReactNode } from "react";

/**
 * A page's frame, as Home draws it: a large title, one quiet line under it, the page's own actions
 * at its right, then the page. Every page heads itself, so the shell has no title bar above it.
 */
export function Page({
	title,
	line,
	actions,
	wide = false,
	children,
}: {
	title: string;
	/** What the page holds, in a sentence; left out when there's nothing to say. */
	line?: ReactNode;
	actions?: ReactNode;
	/** A list beside its detail needs more room than a column of rows. */
	wide?: boolean;
	children: ReactNode;
}) {
	return (
		<div className="flex flex-1 justify-center px-4 pt-8 pb-14 sm:px-10 sm:pt-[60px] sm:pb-[72px] lg:px-16">
			<div
				className={cn(
					"flex w-full min-w-0 flex-col gap-9",
					wide ? "max-w-[1120px]" : "max-w-[860px]",
				)}
			>
				<header className="flex flex-wrap items-end gap-x-6 gap-y-3">
					<div className="min-w-0 flex-1">
						<h1 className="m-0 text-balance font-medium text-[30px] text-foreground leading-[1.06] tracking-[-0.04em] sm:text-[36px] dark:text-white">
							{title}
						</h1>
						{line ? (
							<p className="m-0 mt-3 text-[15px] text-muted-foreground dark:text-[#8a8a90]">
								{line}
							</p>
						) : null}
					</div>
					{actions ? (
						<div className="flex flex-none items-center gap-2">{actions}</div>
					) : null}
				</header>
				{children}
			</div>
		</div>
	);
}

/** Home's quiet link ("Manage", "See all"), for a page's own small actions. */
export const quietLink =
	"inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-medium text-[13px] text-faint-foreground no-underline transition-colors duration-140 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60 dark:text-[#6e6e74] dark:hover:text-white";

/**
 * Home's underlined tabs. A tab with nothing in it isn't passed in; a lone tab still reads as the
 * section's name.
 */
export function Tabs<T extends string>({
	label,
	tabs,
	on,
	onPick,
	controls,
}: {
	label: string;
	tabs: { id: T; label: string; n?: number }[];
	on: T;
	onPick: (id: T) => void;
	controls?: string;
}) {
	return (
		<div role="tablist" aria-label={label} className="flex items-center">
			{tabs.map((t) => (
				<button
					key={t.id}
					type="button"
					role="tab"
					aria-selected={t.id === on}
					aria-controls={controls}
					onClick={() => onPick(t.id)}
					className={cn(
						"mr-[22px] flex h-[30px] cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-medium text-[14px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/60",
						t.id === on
							? "text-foreground shadow-[inset_0_-1.5px_0_var(--text)] dark:text-white"
							: "text-faint-foreground hover:text-soft-foreground dark:text-[#5c5c61] dark:hover:text-[#c7c7cc]",
					)}
				>
					{t.label}
					{t.n ? (
						<span className="text-[12px] text-faint-foreground tabular-nums dark:text-[#4e4e53]">
							{t.n}
						</span>
					) : null}
				</button>
			))}
		</div>
	);
}
