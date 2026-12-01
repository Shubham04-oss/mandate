import { useNavigate } from "@tanstack/react-router";
import { Icon } from "#/components/icons/icon.tsx";
import type { DocumentRef } from "#/lib/api/index.ts";
import { openDocument, readPanelSearch } from "#/lib/panels.ts";

/** Where a document came from, as a person reads it: the site's host, or the browser's. */
export function documentHost(url: string | null): string | null {
	if (!url) return null;
	try {
		return new URL(url).host.replace(/^www\./, "");
	} catch {
		// a browser session's read keeps its host only
		return url;
	}
}

/**
 * A page the agent read, as a compact card after the step that read it: its title and site, and
 * Open, which shows it beside the chat. The card carries no text: the panel asks the core for it.
 */
export function DocumentCard({ document: d }: { document: DocumentRef }) {
	const navigate = useNavigate();
	const host = documentHost(d.url);
	const open = () =>
		void navigate({
			to: ".",
			search: (prev) => ({
				...prev,
				...openDocument(readPanelSearch(prev as Record<string, unknown>), d.id),
			}),
		});
	return (
		<button
			type="button"
			onClick={open}
			aria-label={`Open ${d.title || "the page"} beside the chat`}
			className="rim group flex w-full max-w-[420px] cursor-pointer items-center gap-3 rounded-[14px] border-0 bg-background px-3 py-2.5 text-left transition-colors duration-150 hover:bg-hover"
		>
			<span className="grid size-8 flex-none place-items-center rounded-[9px] bg-selected text-soft-foreground shadow-[inset_0_0_0_0.5px_var(--border-quiet)]">
				<Icon name="globe" size={16} />
			</span>
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate font-medium text-[13px] text-foreground">
					{d.title || host || "A web page"}
				</span>
				<span className="truncate text-[11.5px] text-muted-foreground">
					{host ? `${host} · read by your agent` : "Read by your agent"}
				</span>
			</span>
			<span className="flex flex-none items-center gap-1 text-[12px] text-muted-foreground group-hover:text-foreground">
				Open
				<Icon name="chevron-right" size={12} />
			</span>
		</button>
	);
}
