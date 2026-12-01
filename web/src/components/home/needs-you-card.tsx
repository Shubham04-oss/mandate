import { Link } from "@tanstack/react-router";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemMedia,
	ItemTitle,
} from "#/components/ui/item.tsx";
import type { Approval, InboxItem } from "#/lib/api/index.ts";
import { approvalOf, chipOf, rowLine } from "#/lib/needs-you.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";
import { CardNote, cardLink, HomeCard } from "./home-card.tsx";

const SHOWN = 3;

/**
 * The newest of what waits on you, from the core's inbox as the Needs you page lists it, with the
 * inbox's count. `items` is null when the inbox couldn't be loaded, so an outage never reads as
 * nothing. Under Whole org, it adds how many asks wait across the org.
 */
export function NeedsYouCard({
	items,
	count,
	approvals,
	orgWaiting,
}: {
	/** The inbox's Needs you tab, newest first. */
	items: InboxItem[] | null;
	/** `/v1/inbox/count`'s Needs you, the rail's badge; the list's length when it didn't load. */
	count?: number;
	/** Waiting approvals, from the app frame, for an approval's words. */
	approvals: Approval[];
	/** Asks waiting across the org, under Whole org only. */
	orgWaiting?: number;
}) {
	return (
		<HomeCard
			id="needs-you-h"
			title="Needs you"
			count={items === null ? undefined : (count ?? items.length)}
			more={
				<Link to="/needs-you" className={cardLink}>
					Open all
				</Link>
			}
		>
			{items === null ? (
				<CardNote alert>
					What needs you didn't load. It tries again in a moment.
				</CardNote>
			) : items.length === 0 ? (
				<CardNote>Nothing needs you.</CardNote>
			) : (
				<ul className="m-0 flex list-none flex-col p-0">
					{items.slice(0, SHOWN).map((item) => (
						<li key={item.id}>
							<NeedsYouRow item={item} approval={approvalOf(item, approvals)} />
						</li>
					))}
				</ul>
			)}
			{orgWaiting ? (
				<Link
					to="/activity"
					search={{ outcome: "needs-you" }}
					className="tap-target relative mx-2.5 mt-1 mb-1.5 text-meta text-muted-foreground no-underline hover:text-foreground"
				>
					{orgWaiting} {orgWaiting === 1 ? "ask waits" : "asks wait"} for an OK
					across the org
				</Link>
			) : null}
		</HomeCard>
	);
}

/** One waiting item; it opens Needs you on its type, where it is handled. */
function NeedsYouRow({
	item,
	approval,
}: {
	item: InboxItem;
	approval: Approval | null;
}) {
	const timeFormat = usePref(clock);
	const line = rowLine(item, approval);
	const type = chipOf(item.type);
	return (
		<Item
			size="xs"
			render={<Link to="/needs-you" search={type ? { type } : {}} />}
			title={`${line.title}\n${line.who}`}
			className="min-h-13 gap-3 rounded-row px-3 py-2 no-underline transition-[background-color] duration-140 ease-finish hover:bg-state-hover"
		>
			<ItemMedia>
				<StatusMark mark="needs-you" size={18} />
			</ItemMedia>
			<ItemContent className="min-w-0 gap-0.5">
				<ItemTitle className="block w-full truncate font-label text-foreground text-ui">
					{line.title}
				</ItemTitle>
				<ItemDescription className="truncate text-meta text-muted-foreground">
					{line.who}
				</ItemDescription>
			</ItemContent>
			<ItemActions className="text-meta text-muted-foreground tabular-nums">
				{formatWhen(item.created_at, timeFormat)}
			</ItemActions>
		</Item>
	);
}
