import { Link, useRouter } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { RowItem } from "#/components/app/row-item.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { MandateLines } from "#/components/team/mandate-lines.tsx";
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
	type Me,
	type TeamDetail,
} from "#/lib/api/index.ts";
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
import {
	type MandateItem,
	mandateCounts,
	mandateLabel,
	mandateLines,
	mandatesFor,
	type TeamTab,
	teamFeed,
	teamTabLabel,
	teamTabs,
} from "#/lib/team-space.ts";

/** What the team space loads besides the team; each part fails on its own. */
export type TeamSpaceData = {
	/** The team's bots, or null when the agents didn't load. */
	bots: Agent[] | null;
	/** The newest activity the viewer may see, or null when it didn't load. */
	activity: Activity[] | null;
	/** Every grant, or why the core didn't list them (a 403 is read-only, not an error). */
	grants: { items: Grant[] } | { error: unknown };
};

const card = "rim m-0 flex list-none flex-col rounded-window bg-raised p-0";
const note =
	"rim m-0 rounded-window bg-raised px-4 py-3.5 text-muted-foreground text-ui";
// ponytail: the Overview shows the newest 20 rows of the loaded page; Activity has the rest.
const FEED_ROWS = 20;

/** The tabs, as links so the tab is in the address and Back returns to the last one. */
export function TeamTabs({ tab }: { tab: TeamTab }) {
	return (
		<nav
			aria-label="Team sections"
			className="inline-flex gap-0.5 self-start rounded-full bg-state-hover p-[3px] shadow-hair"
		>
			{teamTabs.map((t) => (
				<Link
					key={t}
					to="."
					search={(prev) => ({
						...prev,
						tab: t === "overview" ? undefined : t,
					})}
					aria-current={t === tab ? "page" : undefined}
					className={`flex h-7 items-center rounded-full px-3 font-label text-ui no-underline transition-[background-color,color,box-shadow] duration-140 ease-finish ${t === tab ? "bg-raised text-foreground shadow-raised" : "text-muted-foreground hover:text-foreground"}`}
				>
					{teamTabLabel[t]}
				</Link>
			))}
		</nav>
	);
}

/** The Overview: the team's bots, its mandates in brief, and what its bots and members did. */
export function TeamOverview({
	team,
	me,
	data,
}: {
	team: TeamDetail;
	me: Me;
	data: TeamSpaceData;
}) {
	const timeFormat = usePref(clock);
	const bots = data.bots ?? [];
	const feed =
		data.activity === null
			? null
			: teamFeed(data.activity, bots, team.members).slice(0, FEED_ROWS);
	const counts =
		"items" in data.grants
			? mandateCounts(data.grants.items, principals(team, bots))
			: null;
	return (
		<>
			<section aria-labelledby="team-bots-h" className="flex flex-col gap-2.5">
				<h3 id="team-bots-h" className="m-0 font-label text-ui">
					Bots
				</h3>
				{data.bots === null ? (
					<p role="alert" className={note}>
						The team's bots couldn't be loaded. Try again in a moment.
					</p>
				) : bots.length === 0 ? (
					<p className={note}>
						No bots yet. Team admins will be able to add bots here.
					</p>
				) : (
					<ul className={card}>
						{bots.map((b) => (
							<li
								key={b.id}
								className="flex flex-wrap items-center gap-x-3 gap-y-1 border-border border-t px-4 py-3 first:border-t-0"
							>
								<b className="min-w-0 flex-1 font-label text-foreground text-ui [overflow-wrap:anywhere]">
									{agentName(b)}
								</b>
								<span className="flex items-center gap-1.5 text-soft-foreground text-ui">
									<StatusMark mark={b.enabled ? "done" : "idle"} size={14} />
									{b.enabled ? "Active" : "Paused"}
								</span>
							</li>
						))}
					</ul>
				)}
			</section>

			<section
				aria-labelledby="team-mandates-sum-h"
				className="flex flex-col gap-2.5"
			>
				<h3 id="team-mandates-sum-h" className="m-0 font-label text-ui">
					Mandates
				</h3>
				<Link
					to="."
					search={(prev) => ({ ...prev, tab: "mandates" as const })}
					className="rim flex flex-wrap items-center gap-x-4 gap-y-1 rounded-window bg-raised px-4 py-3 text-ui no-underline transition-[background-color] duration-140 ease-finish hover:bg-state-hover"
				>
					{counts ? (
						mandateLines.map((line) => (
							<span key={line} className="text-soft-foreground">
								{mandateLabel[line]}{" "}
								<b className="font-label text-foreground tabular-nums">
									{counts[line]}
								</b>
							</span>
						))
					) : (
						<span className="text-soft-foreground">
							See what this team's bots may do
						</span>
					)}
					<Icon
						name="chevron-right"
						size={14}
						className="ml-auto text-muted-foreground"
					/>
				</Link>
			</section>

			<section
				aria-labelledby="team-activity-h"
				className="flex flex-col gap-2.5"
			>
				<h3 id="team-activity-h" className="m-0 font-label text-ui">
					Activity
				</h3>
				{feed === null ? (
					<p role="alert" className={note}>
						Activity couldn't be loaded. Try again in a moment.
					</p>
				) : feed.length === 0 ? (
					<p className={note}>
						Nothing yet. What this team's bots and members do shows up here.
					</p>
				) : (
					groupByDay(feed).map((day) => (
						<div
							key={day.key}
							className="rim flex flex-col gap-0.5 rounded-window bg-raised px-1.5 pt-2 pb-1.5"
						>
							<div className="flex h-9 items-center px-2.5">
								<h4 className="eyebrow m-0">{day.label}</h4>
							</div>
							<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
								{day.entries.map((e) => (
									<li key={e.id}>
										<RowItem row={feedRow(e, me.person.id, timeFormat)} />
									</li>
								))}
							</ul>
						</div>
					))
				)}
			</section>
		</>
	);
}

/** The team itself, then each of its bots, as grants name them. */
const principals = (team: TeamDetail, bots: Agent[]): GrantPrincipal[] => [
	{ kind: "team", id: team.id },
	...bots.map((b) => ({ kind: "agent" as const, id: b.id })),
];

/** Why the viewer can only look, or can't see the grants at all. */
function ReadOnly({ org, hidden }: { org: string; hidden: boolean }) {
	return (
		<div className="rim flex items-start gap-3 rounded-window bg-raised px-4 py-3.5">
			<span className="grid size-5 flex-none place-items-center text-muted-foreground">
				<Icon name="lock" size={16} strokeWidth={1.8} />
			</span>
			<p className="m-0 text-soft-foreground text-ui">
				{hidden
					? `Only admins of ${org} can see and change mandates for now. If a bot needs a tool, ask one of them.`
					: `Only admins of ${org} can grant or revoke mandates for now.`}
			</p>
		</div>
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
		return (
			<div className="rim flex flex-wrap items-center gap-3 rounded-window bg-raised px-4 py-3.5">
				<StatusMark mark="error" size={18} />
				<p role="alert" className="m-0 flex-1 text-soft-foreground text-ui">
					{errorText(e)}
				</p>
				<Button variant="outline" onClick={() => router.invalidate()}>
					Try again
				</Button>
			</div>
		);
	}

	const grants = data.grants.items;
	const manage = grantsAccess(me) === "manage" && !refused;
	const bots = data.bots ?? [];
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
			about: b.enabled ? "Bot" : "Bot · Paused",
		})),
	];

	return (
		<>
			{manage ? null : <ReadOnly org={me.org.name} hidden={false} />}
			{error ? (
				<p
					role="alert"
					className="m-0 rounded-row bg-state-hover px-3 py-2.5 text-meta text-soft-foreground shadow-hair"
				>
					{error}
				</p>
			) : null}
			{data.bots === null ? (
				<p role="alert" className={note}>
					The team's bots couldn't be loaded, so only the team's own mandates
					show.
				</p>
			) : null}
			{blocks.map((b) => (
				<section
					key={`${b.who.kind}:${b.who.id}`}
					aria-label={`${b.name} mandates`}
					className="flex flex-col gap-2.5"
				>
					<div className="flex flex-wrap items-baseline gap-x-2">
						<h3 className="m-0 font-label text-ui [overflow-wrap:anywhere]">
							{b.name}
						</h3>
						<span className="text-meta text-muted-foreground">{b.about}</span>
					</div>
					<div className={card}>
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
				</section>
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
			className="flex flex-wrap items-center gap-2 border-border border-t px-4 py-3"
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

function Choice({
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
