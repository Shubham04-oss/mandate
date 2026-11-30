import type { Page, Person, RunMode, Schedule } from "#/lib/api/index.ts";
import { type Clock, formatWhen } from "#/lib/preferences.ts";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** What a run mode lets a scheduled run do, in a few words. */
export const runModeLabel: Record<RunMode, string> = {
	read_only: "Only reads",
	writes_ask: "Asks before changes",
	read_write: "Makes changes",
};

const hhmm = (h: string, m: string) =>
	`${h.padStart(2, "0")}:${m.padStart(2, "0")}`;

/**
 * When a schedule runs, in words for the everyday cron shapes ("Weekdays at 09:00"), and the cron
 * itself for anything rarer, so nothing is ever described wrongly.
 */
export function whenText(
	when: Schedule["when"],
	clock: Clock = "system",
	now = new Date(),
): string {
	if ("at" in when) return `Once, ${formatWhen(when.at, clock, now)}`;
	const zone = when.timezone;
	const [min, hour, dom, mon, dow] = when.cron.split(" ");
	const fixed = /^\d+$/;
	if (!fixed.test(min ?? "") || dom !== "*" || mon !== "*")
		return `${when.cron} (${zone})`;
	if (hour === "*") return `Every hour at :${min.padStart(2, "0")} (${zone})`;
	if (!fixed.test(hour ?? "")) return `${when.cron} (${zone})`;
	const at = hhmm(hour, min);
	if (dow === "*") return `Every day at ${at} (${zone})`;
	if (dow === "1,2,3,4,5" || dow === "1-5")
		return `Weekdays at ${at} (${zone})`;
	const days = (dow ?? "").split(",");
	if (days.every((d) => /^[0-6]$/.test(d)))
		return `${days.map((d) => DAYS[Number(d)]).join(", ")} at ${at} (${zone})`;
	return `${when.cron} (${zone})`;
}

/**
 * The names of the people who made schedules other than the viewer's (an admin sees everyone's),
 * read from the members list a page at a time until all are found.
 */
export async function creatorNames(
	creators: string[],
	viewer: string,
	page: (cursor?: string) => Promise<Page<Person>>,
): Promise<Map<string, string>> {
	const wanted = new Set(creators.filter((id) => id !== viewer));
	const names = new Map<string, string>();
	let cursor: string | undefined;
	while (wanted.size > 0) {
		const p = await page(cursor);
		for (const m of p.items) if (wanted.delete(m.id)) names.set(m.id, m.name);
		if (!p.next) break;
		cursor = p.next;
	}
	return names;
}
