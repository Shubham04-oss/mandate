import type { ReactNode } from "react";

/**
 * The app's header row. Below the split the menu and the actions take its two ends in equal shares,
 * so the title stays centred and shrinks between them instead of running under either; from the
 * split up the rails hold both and the title has the row.
 */
export function HeaderBar({
	menu,
	actions,
	bare = false,
	children,
}: {
	menu: ReactNode;
	actions: ReactNode;
	/** A chat, as the artboard draws it: no bar above it once the sidebar shows; phones keep theirs. */
	bare?: boolean;
	children: ReactNode;
}) {
	return (
		<header
			className={`flex h-12 flex-none items-center gap-2 pr-3 pl-2 split:px-0 ${bare ? "split:hidden" : ""}`}
		>
			<div className="flex flex-1 basis-0 split:hidden">{menu}</div>
			<div className="flex h-full min-w-0 items-center justify-center split:flex-1">
				{children}
			</div>
			<div className="flex flex-1 basis-0 items-center justify-end gap-2 split:hidden">
				{actions}
			</div>
		</header>
	);
}
