import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { runMarks } from "#/components/app/run-state-badge.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemMedia,
	ItemTitle,
} from "#/components/ui/item.tsx";
import { type RunState, runStateWords } from "#/lib/run-state.ts";
import { toNeedsYou } from "#/lib/side-panel.ts";

export type Row = {
	id: string;
	kind: string;
	title: string;
	detail: string;
	when: string;
	/** A conversation to open, when the row is one. */
	conversationId?: string;
	/** Otherwise an approval it's about: the row opens Approvals. */
	approvalId?: string;
	/** Or two agents talking: the row opens their thread. */
	threadId?: string;
};

// Each row kind as a run state, so a row's mark says the same word as the chat and Home.
const rowStates: Record<string, RunState> = {
	running: "running",
	"waiting-you": "waiting-you",
	"waiting-others": "waiting-others",
	done: "done",
	failed: "failed",
	stopped: "stopped",
	// Activity's kinds
	approved: "done",
	refused: "failed",
	waiting: "waiting-you",
};

/** A row's bare status mark, named with its run-state word; an old ask of unknown outcome stays quiet. */
function RowMark({ kind }: { kind: string }) {
	if (kind === "asked") return <StatusMark mark="idle" size={18} />;
	const s = rowStates[kind];
	return s ? (
		<StatusMark mark={runMarks[s]} label={runStateWords[s]} size={18} />
	) : null;
}

// a warning's words carry its colour, so it stands out without a badge (ORY-319)
const detailTone: Record<string, string> = {
	refused: "text-destructive",
	failed: "text-destructive",
	waiting: "text-gold-text",
	"waiting-you": "text-gold-text",
};

/**
 * One line of what happened: a link when it opens a conversation or an approval, a button when it
 * folds rows of its own (`onToggle`), otherwise a row.
 */
export function RowItem({
	row,
	expanded,
	onToggle,
}: {
	row: Row;
	expanded?: boolean;
	onToggle?: () => void;
}) {
	const link = onToggle ? (
		<button type="button" aria-expanded={expanded} onClick={onToggle} />
	) : row.conversationId ? (
		<Link
			to="/agent/$conversationId"
			params={{ conversationId: row.conversationId }}
		/>
	) : row.threadId ? (
		<Link to="/agent-threads/$threadId" params={{ threadId: row.threadId }} />
	) : row.approvalId ? (
		<Link
			to="."
			search={toNeedsYou({ type: "approvals", open: row.approvalId })}
		/>
	) : undefined;
	return (
		<Item
			size="xs"
			render={link}
			// rows cut off long titles; the whole line is there on hover
			title={`${row.title}\n${row.detail}`}
			className={cn(
				"min-h-13 gap-3 rounded-row px-3 py-2 no-underline",
				link &&
					// rows sit on raised sections, so the hover is the translucent state fill
					"transition-[background-color] duration-140 ease-finish hover:bg-state-hover",
			)}
		>
			<ItemMedia>
				<RowMark kind={row.kind} />
			</ItemMedia>
			<ItemContent className="min-w-0 gap-0.5">
				<ItemTitle className="block w-full truncate font-label text-foreground text-ui">
					{row.title}
				</ItemTitle>
				<ItemDescription
					className={cn(
						"truncate text-meta tabular-nums",
						detailTone[row.kind] ?? "text-muted-foreground",
					)}
				>
					{row.detail}
				</ItemDescription>
			</ItemContent>
			<ItemActions className="text-meta text-muted-foreground tabular-nums">
				{row.when}
			</ItemActions>
		</Item>
	);
}
