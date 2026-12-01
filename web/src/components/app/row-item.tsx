import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemMedia,
	ItemTitle,
} from "#/components/ui/item.tsx";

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
};

// Bare status marks, nothing behind them: how each row stands, in its own colour.
const marks: Record<string, ReactNode> = {
	working: <StatusMark mark="working" size={18} />,
	waiting: <StatusMark mark="needs-you" size={18} />,
	asked: <StatusMark mark="idle" size={18} />,
	done: <StatusMark mark="done" size={18} />,
	approved: <StatusMark mark="done" size={18} />,
	refused: <StatusMark mark="failed" size={18} />,
};

/** One line of what happened: a link when it opens a conversation or an approval, otherwise a row. */
export function RowItem({ row }: { row: Row }) {
	// ponytail: Approvals has no page per approval, so an approval's row opens the list
	const link = row.conversationId ? (
		<Link
			to="/agent/$conversationId"
			params={{ conversationId: row.conversationId }}
		/>
	) : row.approvalId ? (
		<Link to="/approvals" />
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
			<ItemMedia>{marks[row.kind]}</ItemMedia>
			<ItemContent className="min-w-0 gap-0.5">
				<ItemTitle className="block w-full truncate font-label text-foreground text-ui">
					{row.title}
				</ItemTitle>
				<ItemDescription className="truncate text-meta text-muted-foreground tabular-nums">
					{row.detail}
				</ItemDescription>
			</ItemContent>
			<ItemActions className="text-meta text-muted-foreground tabular-nums">
				{row.when}
			</ItemActions>
		</Item>
	);
}
