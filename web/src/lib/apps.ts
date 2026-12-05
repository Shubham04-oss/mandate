import type { ToolApp, ToolAppPage } from "#/lib/api/index.ts";

/**
 * The apps Settings → Tools opens on, in this order and in our words (ORY-171). Search reaches the
 * rest of Composio's catalogue, and any app there can still be turned on.
 */
export const curatedApps: readonly {
	slug: string;
	name: string;
	about: string;
}[] = [
	{ slug: "gmail", name: "Gmail", about: "Read, draft and send email" },
	{
		slug: "googlecalendar",
		name: "Google Calendar",
		about: "See and book meetings",
	},
	{
		slug: "googledrive",
		name: "Google Drive",
		about: "Find, read and share files",
	},
	{
		slug: "googledocs",
		name: "Google Docs",
		about: "Read and write documents",
	},
	{
		slug: "googlesheets",
		name: "Google Sheets",
		about: "Read and update sheets",
	},
	{ slug: "slack", name: "Slack", about: "Read and post messages" },
	{
		slug: "microsoft_teams",
		name: "Microsoft Teams",
		about: "Read and post in chats",
	},
	{ slug: "outlook", name: "Outlook", about: "Email and calendar" },
	{ slug: "notion", name: "Notion", about: "Search and update pages" },
	{
		slug: "confluence",
		name: "Confluence",
		about: "Search and edit team pages",
	},
	{ slug: "linear", name: "Linear", about: "Track issues and projects" },
	{ slug: "jira", name: "Jira", about: "Track issues and sprints" },
	{ slug: "github", name: "GitHub", about: "Issues and pull requests" },
	{ slug: "asana", name: "Asana", about: "Tasks and projects" },
	{ slug: "hubspot", name: "HubSpot", about: "Contacts and deals" },
	{
		slug: "salesforce",
		name: "Salesforce",
		about: "Accounts and opportunities",
	},
	{ slug: "zoom", name: "Zoom", about: "Schedule meetings" },
	{ slug: "calendly", name: "Calendly", about: "Share booking links" },
	{ slug: "airtable", name: "Airtable", about: "Read and update records" },
	{ slug: "dropbox", name: "Dropbox", about: "Find and share files" },
	{ slug: "figma", name: "Figma", about: "Read files and comments" },
];

/** Composio's own toolkit is its plumbing, not an app anyone connects. */
const hiddenApps = new Set(["composio"]);

/** One tile in the apps grid. */
export type AppTile = {
	slug: string;
	name: string;
	/** Our one line for a curated app; null for the rest, whose vendor blurbs read as ads. */
	about: string | null;
	/** Null when the catalogue page didn't carry the app. */
	actions: number | null;
	state: ToolApp["state"];
};

const curated = new Map(curatedApps.map((a) => [a.slug, a]));

function tile(slug: string, found?: ToolApp): AppTile {
	const ours = curated.get(slug);
	return {
		slug,
		name: ours?.name ?? found?.name ?? slug,
		about: ours?.about ?? null,
		actions: found?.actions ?? null,
		state: found?.state ?? null,
	};
}

/**
 * The tiles to show: while searching, what Composio found; otherwise the org's own apps, then the
 * curated ones in order. Each app shows once, and Composio itself never.
 */
export function appTiles(
	page: Pick<ToolAppPage, "enabled" | "items">,
	searching: boolean,
): AppTile[] {
	const visible = (a: ToolApp) => !hiddenApps.has(a.slug);
	if (searching) return page.items.filter(visible).map((a) => tile(a.slug, a));
	const enabled = page.enabled.filter(visible);
	const seen = new Set(enabled.map((a) => a.slug));
	const known = new Map(page.items.map((a) => [a.slug, a]));
	return [
		...enabled.map((a) => tile(a.slug, a)),
		...curatedApps
			.filter((a) => !seen.has(a.slug))
			.map((a) => tile(a.slug, known.get(a.slug))),
	];
}

/**
 * A tile's action count. Composio's first catalogue page (its 48 most used apps) may not carry a
 * curated app (Confluence, Zoom), so its count is unknown: the tile still says where to find them.
 */
export const actionsLabel = (actions: number | null): string =>
	actions === null
		? "See actions"
		: `${actions} ${actions === 1 ? "action" : "actions"}`;

/** An app's name from its slug: ours when we curate it ("GitHub"), else the slug capitalised. */
export function appName(slug: string): string {
	const own = curatedApps.find((a) => a.slug === slug);
	return own ? own.name : slug.charAt(0).toUpperCase() + slug.slice(1);
}
