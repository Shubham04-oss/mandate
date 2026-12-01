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
 * A page the agent read, as one line after the step that read it: its title and site; a click opens
 * it as a tab beside the chat. The card carries no text: the panel asks the core for it.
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
		// one quiet line under its step: the page's title, its site, and where it opens
		<button
			type="button"
			onClick={open}
			aria-label={`Open ${d.title || "the page"} beside the chat`}
			className="group flex h-8 w-full max-w-[420px] cursor-pointer items-center gap-2 rounded-row border-0 bg-background px-3 text-left text-ui shadow-ring transition-[background-color] duration-140 ease-finish hover:bg-state-hover"
		>
			<Icon
				name="globe"
				size={14}
				className="flex-none text-muted-foreground"
			/>
			<span className="min-w-0 flex-1 truncate">
				<span className="text-foreground">
					{d.title || host || "A web page"}
				</span>
				{host && d.title ? (
					<span className="text-muted-foreground"> · {host}</span>
				) : null}
			</span>
			<Icon
				name="chevron-right"
				size={14}
				className="flex-none text-muted-foreground transition-[color] duration-120 ease-finish group-hover:text-foreground"
			/>
		</button>
	);
}
