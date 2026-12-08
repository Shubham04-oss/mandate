import { Link, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { type FormEvent, type ReactNode, useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { RowItem } from "#/components/app/row-item.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { gutter, plain, quietLink } from "#/components/team/look.ts";
import { MandateLines } from "#/components/team/mandate-lines.tsx";
import type { AppsData } from "#/components/team/team-apps.tsx";
import {
	AddBot,
	BotDialog,
	BotRow,
	ChangeError,
	createBot,
	useBotChanges,
} from "#/components/team/team-bots.tsx";
import {
	AgentsBlock,
	Block,
	TeammatesBlock,
	TeamTiles,
} from "#/components/team/team-people.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import { agentName, feedRow, groupByDay } from "#/lib/activity.ts";
import {
	type Activity,
	type Agent,
	ApiError,
	api,
	type Grant,
	type GrantPrincipal,
	type InboxItem,
	type Me,
	type Team,
	type TeamDetail,
} from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
import { errorText } from "#/lib/errors.ts";
import {
	allowAll,
	catalog,
	expiresAt,
	expiryChoices,
	grantsAccess,
	revokeAll,
} from "#/lib/grants.ts";
import { clock, usePref } from "#/lib/preferences.ts";
import { toNeedsYou } from "#/lib/side-panel.ts";
import {
	type AgentCard,
	botStatus,
	botStatusLabel,
	botsError,
	type FoundAgents,
	litTab,
	type MandateItem,
	mandatesFor,
	needSearch,
	needWords,
	otherTeams,
	rowTabs,
	type TeamTab,
	teamFeed,
	teammates,
	teamNeeds,
	teamTabLabel,
} from "#/lib/team-space.ts";

/** What the team space loads besides the team; each part fails on its own. */
export type TeamSpaceData = {
	/** The team's bots, or why the core didn't list them (a 403 says who may see them). */
	bots: { items: Agent[] } | { error: unknown };
	/** The newest activity the viewer may see, or null when it didn't load. */
	activity: Activity[] | null;
	/** Every grant, or why the core didn't list them (a 403 is read-only, not an error). */
	grants: { items: Grant[] } | { error: unknown };
	/** The org's teams with their sizes, for the tiles; null when they didn't load. */
	teams: Team[] | null;
	/** The agents the viewer may use; their own personal agent is among them. */
	usable: Agent[];
	/** The org's apps that are on. */
	apps: AppsData;
	/** Each teammate's own agent, as the directory found it; empty when it didn't load. */
	found: FoundAgents;
	/** What waits on the viewer across the org (the app frame's inbox); this team's show. */
	needs: InboxItem[];
};

// ponytail: the Activity tab shows the newest rows of the loaded page only.
const FEED_ROWS = 50;
// The Overview's short lists; each tab shows all.
const OVERVIEW_ROWS = 6;

/** The tabs (`.tabs`), as links so the tab is in the address and Back returns to the last one. */
export function TeamTabs({ tab }: { tab: TeamTab }) {
	const lit = litTab(tab);
	return (
		<nav
			aria-label="Team sections"
			className={cn(
				"flex gap-1 overflow-x-auto pt-3.5 shadow-[inset_0_-0.5px_0_var(--hair)] [scrollbar-width:none]",
				gutter,
			)}
		>
			{rowTabs.map((t) => (
				<Link
					key={t}
					to="."
					search={(prev) => ({
						...prev,
						tab: t === "overview" ? undefined : t,
					})}
					aria-current={t === lit ? "page" : undefined}
					className={cn(
						"relative flex h-10 flex-none items-center rounded-xs px-3 font-label text-body no-underline outline-none transition-[color] duration-140 ease-finish focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset",
						t === lit
							? "text-foreground after:absolute after:inset-x-3 after:bottom-0 after:h-[1.5px] after:rounded-[2px] after:bg-foreground"
							: "text-muted-foreground hover:text-foreground",
					)}
				>
					{teamTabLabel[t]}
				</Link>
			))}
		</nav>
	);
}

/**
 * The Overview, as the "Team workspace" artboard: the teams you're in, then the teammates and their
 * agents beside the team's bots and what waits on you.
 */
export function TeamOverview({
	team,
	me,
	data,
	agents,
}: {
	team: TeamDetail;
	me: Me;
	data: TeamSpaceData;
	agents: AgentCard[];
}) {
	const mates = teammates(team, me.person.id, data.usable, data.found);
	const seeAll = (tab: "members" | "bots") => (
		<Link
			to="."
			search={(prev) => ({ ...prev, tab })}
			className={cn(quietLink, "mt-3 self-start")}
		>
			See all
		</Link>
	);
	const others = otherTeams(me.teams, team.id);
	return (
		<>
			<div className="grid grid-cols-1 gap-10 @min-[1000px]:grid-cols-[minmax(0,1fr)_320px] @min-[1000px]:gap-14">
				<div className="flex min-w-0 flex-col gap-10">
					<TeammatesBlock
						list={mates}
						limit={OVERVIEW_ROWS}
						more={seeAll("members")}
					/>
					<AgentsBlock cards={agents} />
				</div>
				<div className="flex min-w-0 flex-col gap-10">
					<BotsBlock team={team} data={data} more={seeAll("bots")} />
					<NeedsBlock items={teamNeeds(data.needs, team.id)} />
				</div>
			</div>

			{/* below this team's own sections, so the page reads as Growth first, the rest after */}
			<Block
				id="team-tiles-h"
				title="Your other teams"
				action={
					// one link to /teams, where every team is and where one is joined or created
					others.joinTile ? undefined : (
						<Link to="/teams" className={quietLink}>
							{others.more ? (
								"All teams"
							) : (
								<>
									<Icon name="plus" size={14} strokeWidth={2} />
									Join or create a team
								</>
							)}
						</Link>
					)
				}
			>
				<TeamTiles current={team} me={me} teams={data.teams} />
			</Block>
		</>
	);
}

/** The Overview's Team bots: each with its switch for those who may pause it. */
function BotsBlock({
	team,
	data,
	more,
}: {
	team: TeamDetail;
	data: TeamSpaceData;
	more: ReactNode;
}) {
	const router = useRouter();
	const changes = useBotChanges(team);
	const [adding, setAdding] = useState(false);
	if ("error" in data.bots) return <BotsUnavailable error={data.bots.error} />;
	const bots = data.bots.items;
	return (
		<Block
			id="team-bots-h"
			title="Team bots"
			action={
				changes.manage ? <AddBot onClick={() => setAdding(true)} /> : null
			}
		>
			<ChangeError error={changes.error} />
			{bots.length === 0 ? (
				<p className={plain}>No bots yet. Team admins add them in Team bots.</p>
			) : (
				<ul className="m-0 flex list-none flex-col p-0">
					{bots.slice(0, OVERVIEW_ROWS).map((b) => (
						<BotRow
							key={b.id}
							bot={b}
							chat
							manage={changes.manage}
							busy={changes.busy === b.id}
							onToggle={() => changes.toggle(b)}
						/>
					))}
				</ul>
			)}
			{bots.length > OVERVIEW_ROWS ? more : null}
			{adding ? (
				<BotDialog
					bot={null}
					save={createBot(team.id)}
					failed={changes.failed}
					onClose={() => setAdding(false)}
					onSaved={async () => {
						setAdding(false);
						await router.invalidate();
					}}
				/>
			) : null}
		</Block>
	);
}

/**
 * What in this team waits on the viewer. Each opens in Needs you, where it is decided with what it
 * would do in full; none is decided from here.
 */
function NeedsBlock({ items }: { items: InboxItem[] }) {
	if (items.length === 0) return null;
	return (
		<Block
			id="team-needs-h"
			title="Needs you"
			action={
				<Link to="." search={toNeedsYou()} className={quietLink}>
					All
				</Link>
			}
		>
			{/* rows pad themselves, so their text lines up with the heading */}
			<ul className="-mx-3 my-0 flex list-none flex-col gap-0.5 p-0">
				{items.map((item) => {
					const words = needWords(item);
					return (
						<li key={item.id}>
							<Link
								to="."
								search={toNeedsYou(needSearch(item))}
								className="flex min-h-13 items-center gap-3 rounded-row px-3 py-2 no-underline outline-none transition-[background-color] duration-140 ease-finish hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring/60"
							>
								{item.agent ? (
									<AgentAvatar
										character={avatarFor({ id: item.agent.id })}
										size={34}
									/>
								) : (
									<StatusMark mark="needs-you" size={18} />
								)}
								<span className="flex min-w-0 flex-1 flex-col gap-0.5">
									<b className="line-clamp-2 font-label text-foreground text-ui [overflow-wrap:anywhere]">
										{words.title}
									</b>
									{words.line ? (
										<small className="truncate text-meta text-muted-foreground">
											{words.line}
										</small>
									) : null}
								</span>
							</Link>
						</li>
					);
				})}
			</ul>
		</Block>
	);
}

/** The Activity tab: what this team's bots and members did. */
export function TeamActivity({
	me,
	activity,
}: {
	me: Me;
	activity: Activity[] | null;
}) {
	const timeFormat = usePref(clock);
	const feed =
		activity === null ? null : teamFeed(activity).slice(0, FEED_ROWS);
	return (
		<Block id="team-activity-h" title="Activity">
			{feed === null ? (
				<p role="alert" className={plain}>
					Activity couldn't be loaded. Try again in a moment.
				</p>
			) : feed.length === 0 ? (
				<p className={plain}>
					Nothing yet. What this team's bots and members do shows up here.
				</p>
			) : (
				<div className="-mx-2.5 flex flex-col gap-2">
					{groupByDay(feed).map((day) => (
						<div key={day.key} className="flex flex-col gap-0.5">
							<div className="flex h-8 items-center px-2.5">
								<h4 className="m-0 font-label text-meta text-muted-foreground">
									{day.label}
								</h4>
							</div>
							<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
								{day.entries.map((e) => (
									<li key={e.id}>
										<RowItem row={feedRow(e, me.person.id, timeFormat)} />
									</li>
								))}
							</ul>
						</div>
					))}
				</div>
			)}
		</Block>
	);
}

/** Why the team's bots aren't shown: who may see them, or a failure to try again. */
export function BotsUnavailable({ error }: { error: unknown }) {
	if (error instanceof ApiError && error.status === 403)
		return <Locked>{botsError(error)}</Locked>;
	return <LoadFailed error={error} />;
}

/** Something the viewer may only look at, or not see, and why: a plain line, no surface. */
export function Locked({ children }: { children: ReactNode }) {
	return (
		<p className="m-0 flex items-start gap-2 text-dim-foreground text-ui">
			<Icon
				name="lock"
				size={14}
				strokeWidth={1.8}
				className="mt-0.5 flex-none text-muted-foreground"
			/>
			<span>{children}</span>
		</p>
	);
}

/** What failed to load, with a way to try again: the tab's own reload, or the page's. */
export function LoadFailed({
	error,
	onRetry,
}: {
	error: unknown;
	onRetry?: () => void;
}) {
	const router = useRouter();
	return (
		<div className="flex flex-wrap items-center gap-3">
			<StatusMark mark="error" size={16} />
			<p role="alert" className="m-0 flex-1 text-dim-foreground text-ui">
				{errorText(error)}
			</p>
			<Button
				size="sm"
				variant="outline"
				onClick={onRetry ?? (() => router.invalidate())}
			>
				Try again
			</Button>
		</div>
	);
}

/** Why the viewer can only look, or can't see the grants at all. */
function ReadOnly({ org, hidden }: { org: string; hidden: boolean }) {
	return (
		<Locked>
			{hidden
				? `Only admins of ${org} can see and change mandates for now. If a bot needs a tool, ask one of them.`
				: `Only admins of ${org} can grant or revoke mandates for now.`}
		</Locked>
	);
}

/** The Mandates tab: for the team and each bot, what runs alone, what asks first, what never runs. */
export function TeamMandates({
	team,
	me,
	data,
}: {
	team: TeamDetail;
	me: Me;
	data: TeamSpaceData;
}) {
	const router = useRouter();
	// The core may refuse a change even when the page offered it; from then on, read-only.
	const [refused, setRefused] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	if ("error" in data.grants) {
		const e = data.grants.error;
		if (e instanceof ApiError && e.status === 403)
			return <ReadOnly org={me.org.name} hidden />;
		return <LoadFailed error={e} />;
	}

	const grants = data.grants.items;
	const manage = grantsAccess(me) === "manage" && !refused;
	const bots = "items" in data.bots ? data.bots.items : [];
	const fail = (e: unknown) => {
		if (e instanceof ApiError && e.status === 403) setRefused(true);
		setError(errorText(e));
	};
	const revoke = async (item: MandateItem) => {
		setBusy(item.key);
		setError(null);
		try {
			await revokeAll(api.grants, item.ids);
			await router.invalidate();
		} catch (e) {
			fail(e);
		} finally {
			setBusy(null);
		}
	};

	const blocks: { who: GrantPrincipal; name: string; about: string }[] = [
		{
			who: { kind: "team", id: team.id },
			name: team.name,
			about: "Reaches every bot of this team.",
		},
		...bots.map((b) => ({
			who: { kind: "agent" as const, id: b.id },
			name: agentName(b),
			about: b.enabled ? "Bot" : `Bot · ${botStatusLabel[botStatus(b)]}`,
		})),
	];

	return (
		<>
			{manage ? null : <ReadOnly org={me.org.name} hidden={false} />}
			{error ? (
				<p role="alert" className="m-0 text-gold-text text-ui">
					{error}
				</p>
			) : null}
			{"error" in data.bots ? (
				<p role="alert" className={plain}>
					The team's bots couldn't be loaded, so only the team's own mandates
					show.
				</p>
			) : null}
			{blocks.map((b) => (
				<Block
					key={`${b.who.kind}:${b.who.id}`}
					id={`mandates-${b.who.kind}-${b.who.id}-h`}
					title={b.name}
					count={b.about}
				>
					{/* the lines pad themselves; they sit flush with the block's edge */}
					<div className="-mx-4 flex flex-col">
						<MandateLines
							mandates={mandatesFor(grants, b.who)}
							onRevoke={manage ? revoke : undefined}
							busy={busy}
						/>
						{manage ? (
							<AllowTool
								who={b.who}
								name={b.name}
								grants={grants}
								onAllowed={() => router.invalidate()}
								onFailed={fail}
							/>
						) : null}
					</div>
				</Block>
			))}
		</>
	);
}

/** Lets an admin give the team or a bot one of the core's tools; it asks first each time. */
function AllowTool({
	who,
	name,
	grants,
	onAllowed,
	onFailed,
}: {
	who: GrantPrincipal;
	name: string;
	grants: Grant[];
	onAllowed: () => Promise<void>;
	onFailed: (e: unknown) => void;
}) {
	const [tool, setTool] = useState<string>(catalog[0].id);
	const [days, setDays] = useState("30");
	const [saving, setSaving] = useState(false);
	const tile = catalog.find((t) => t.id === tool) ?? catalog[0];
	const tools = catalog.map((t) => ({ value: t.id, label: t.title }));
	const expiries = expiryChoices.map((d) => ({
		value: String(d),
		label: d === 1 ? "For 1 day" : `For ${d} days`,
	}));

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (saving) return;
		setSaving(true);
		try {
			// ponytail: the core's own tools ask first or are plain reads, so the grant isn't standing.
			await allowAll(
				api.grants,
				tile.tools,
				{
					principal: who,
					standing: false,
					expires_at: expiresAt(Number(days)),
				},
				grants,
			);
			await onAllowed();
		} catch (err) {
			onFailed(err);
		} finally {
			setSaving(false);
		}
	};

	return (
		<form
			onSubmit={submit}
			aria-label={`Allow ${name} a tool`}
			className="flex flex-wrap items-center gap-2 px-4 py-3 shadow-[0_-0.5px_0_var(--hair)]"
		>
			<Choice label="Tool" value={tool} options={tools} onChange={setTool} />
			<Choice
				label="How long"
				value={days}
				options={expiries}
				onChange={setDays}
			/>
			<Button type="submit" size="xs" className="ml-auto" disabled={saving}>
				{saving ? "Allowing…" : "Allow"}
			</Button>
		</form>
	);
}

export function Choice({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: { value: string; label: string }[];
	onChange: (value: string) => void;
}) {
	return (
		<Select
			value={value}
			onValueChange={(next) => {
				if (next) onChange(String(next));
			}}
			items={options}
		>
			<SelectTrigger aria-label={label} className="max-w-full">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{options.map((o) => (
					<SelectItem key={o.value} value={o.value}>
						{o.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
