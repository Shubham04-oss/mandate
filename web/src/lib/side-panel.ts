import { type NeedsYouType, readNeedsYouSearch } from "#/lib/needs-you.ts";

/**
 * The right panel beside any page (ORY-246): what needs you and what your agents did, one toggle
 * apart. It lives in the address, so a link, a reload and Back keep it.
 */
export type Side = "needs" | "activity";

export type SideSearch = {
	side?: Side;
	/** Needs you narrowed to a type, from a link (an email's or a card's). */
	type?: NeedsYouType;
	/** The item a link names: an approval, or a question with `type: "questions"`. */
	open?: string;
};

export function readSideSearch(search: Record<string, unknown>): SideSearch {
	const side =
		search.side === "needs" || search.side === "activity"
			? search.side
			: undefined;
	if (!side) return {};
	const { type, open } = readNeedsYouSearch(search);
	return {
		side,
		...(side === "needs" && type ? { type } : {}),
		...(side === "needs" && open ? { open } : {}),
	};
}

/** Opens Needs you in the panel over the page you're on, at an item a link names. */
export const toNeedsYou =
	(at: { type?: NeedsYouType; open?: string } = {}) =>
	<T extends object>(prev: T) => ({
		...prev,
		side: "needs" as const,
		type: at.type,
		open: at.open,
	});

/** Opens Activity in the panel over the page you're on. */
export const toActivity = <T extends object>(prev: T) => ({
	...prev,
	side: "activity" as const,
	type: undefined,
	open: undefined,
});
