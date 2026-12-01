import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { useId } from "react";
import { keepOnFailedRefresh } from "#/components/app/keep-on-refresh.ts";
import { PageError, PageLoading } from "#/components/app/page-states.tsx";
import { RowItem } from "#/components/app/row-item.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import {
	type ActivitySearch,
	agentName,
	everyStep,
	feedAgents,
	feedPeople,
	feedRow,
	filterFeed,
	foldActivity,
	groupByDay,
	readActivitySearch,
} from "#/lib/activity.ts";
import { api } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { clock, usePref } from "#/lib/preferences.ts";

const appRoute = getRouteApi("/_app");

export const Route = createFileRoute("/_app/activity")({
	head: () => ({ meta: [{ title: `Activity · ${brand.name}` }] }),
	staticData: { title: "Activity" },
	// The session cookie belongs to the API host, so only the browser can load this.
	ssr: false,
	// the filters live in the address, so a reload or a shared link keeps them
	validateSearch: readActivitySearch,
	// ponytail: the newest page only; add "Show more" with `next` when people need further back.
	loader: keepOnFailedRefresh(async () => ({
		activity: (await api.activity()).items,
	})),
	pendingComponent: PageLoading,
	errorComponent: PageError,
	component: Activity,
});

const outcomes = [
	{ value: "all", label: "Every outcome" },
	{ value: "done", label: "Done" },
	{ value: "needs-you", label: "Needs you" },
	{ value: "denied", label: "Denied or refused" },
];

const section =
	"rim flex w-full max-w-[620px] flex-col gap-0.5 rounded-window bg-raised";

/** What agents did, one row per ask, by day; the core shows each person only what they may see. */
function Activity() {
	const { activity } = Route.useLoaderData();
	const { me } = appRoute.useLoaderData();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const timeFormat = usePref(clock);
	const ids = useId();
	const set = (patch: Partial<ActivitySearch>) =>
		void navigate({
			search: (prev) => ({ ...prev, ...patch }),
			replace: true,
		});
	const all = search.steps ? everyStep(activity) : foldActivity(activity);
	const days = groupByDay(filterFeed(all, search));
	const agents = feedAgents(all).map((a) => ({
		value: a.id,
		label: agentName(a),
	}));
	const people = feedPeople(all).map((p) => ({
		value: p.id,
		label: p.id === me.person.id ? "You" : p.name,
	}));
	// a filter from the address for someone not on this page still shows a name, not an id
	if (search.agent && !agents.some((a) => a.value === search.agent))
		agents.push({ value: search.agent, label: "Another agent" });
	if (search.person && !people.some((p) => p.value === search.person))
		people.push({ value: search.person, label: "Someone else" });
	// admins see everyone's rows, so only they can narrow them to one person
	const byPerson = me.is_admin && people.length > 1;
	const filtered = !!(search.agent || search.outcome || search.person);

	return (
		<div className="flex flex-1 flex-col items-center gap-4 px-3 pt-6 pb-10 sm:px-4 sm:pt-10">
			<fieldset className="m-0 flex w-full min-w-0 max-w-[620px] flex-wrap items-center gap-2 border-0 p-0">
				<legend className="sr-only">Filter activity</legend>
				<Filter
					label="Agent"
					value={search.agent ?? "all"}
					options={[{ value: "all", label: "Every agent" }, ...agents]}
					onChange={(v) => set({ agent: v === "all" ? undefined : v })}
				/>
				<Filter
					label="Outcome"
					value={search.outcome ?? "all"}
					options={outcomes}
					onChange={(v) =>
						set({
							outcome:
								v === "all" ? undefined : (v as ActivitySearch["outcome"]),
						})
					}
				/>
				{byPerson ? (
					<Filter
						label="Person"
						value={search.person ?? "all"}
						options={[{ value: "all", label: "Everyone" }, ...people]}
						onChange={(v) => set({ person: v === "all" ? undefined : v })}
					/>
				) : null}
				{/* biome-ignore lint/a11y/noLabelWithoutControl: the Switch renders its input inside the label */}
				<label className="tap-target ml-auto flex cursor-pointer items-center gap-2 text-meta text-muted-foreground">
					<Switch
						size="sm"
						checked={!!search.steps}
						onCheckedChange={(on) => set({ steps: on ? true : undefined })}
					/>
					Show every step
				</label>
			</fieldset>
			{activity.length === 0 ? (
				<section aria-label="What agents did" className={`${section} p-1.5`}>
					<p className="m-0 px-3 py-4 text-muted-foreground text-ui">
						Nothing yet. What your agents do shows up here.
					</p>
				</section>
			) : days.length === 0 ? (
				<section
					aria-label="What agents did"
					className={`${section} items-start gap-2 px-4 py-4`}
				>
					<p className="m-0 text-muted-foreground text-ui">
						{filtered
							? "Nothing here matches these filters."
							: "Nothing to show."}
					</p>
					{filtered ? (
						<Button
							size="xs"
							variant="outline"
							onClick={() =>
								set({
									agent: undefined,
									outcome: undefined,
									person: undefined,
								})
							}
						>
							Clear filters
						</Button>
					) : null}
				</section>
			) : (
				days.map((day, i) => (
					<section
						key={day.key}
						aria-labelledby={`${ids}-${i}`}
						className={`${section} px-1.5 pt-2 pb-1.5`}
					>
						<div className="flex h-9 items-center px-2.5">
							<h2 id={`${ids}-${i}`} className="eyebrow">
								{day.label}
							</h2>
						</div>
						<ul className="m-0 flex list-none flex-col gap-0.5 p-0">
							{day.entries.map((e) => (
								<li key={e.id}>
									<RowItem row={feedRow(e, me.person.id, timeFormat)} />
								</li>
							))}
						</ul>
					</section>
				))
			)}
		</div>
	);
}

/** One of the feed's filters: a labelled select. */
function Filter({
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
