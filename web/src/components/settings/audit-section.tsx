import { getRouteApi } from "@tanstack/react-router";
import {
	Fragment,
	type RefObject,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import { BusyButton } from "#/components/app/form.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import {
	groupHeading,
	Quiet,
	SettingsHeader,
} from "#/components/settings/parts.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog.tsx";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { phrase } from "#/lib/activity.ts";
import {
	ApiError,
	type AuditDetail,
	type AuditEntry,
	type AuditFilter,
	api,
	type GrantPrincipal,
	type Me,
} from "#/lib/api/index.ts";
import { grantNames, nodeKey } from "#/lib/directory.ts";
import { errorText } from "#/lib/errors.ts";
import { day } from "#/lib/people.ts";
import { type Clock, clock, formatTime, usePref } from "#/lib/preferences.ts";

const appRoute = getRouteApi("/_app");

/** The core's own agent id on rows that record an admin reading or exporting the log. */
const CONSOLE = "admin-console";

/** What an agent's call came to; every other decision is something a person did. */
const outcome: Record<string, string> = {
	run: "Ran",
	ask: "Asked first",
	refuse: "Refused",
};

/** A person's action as a sentence ends: "Ada read the audit log". */
const did: Record<string, string> = {
	audit_read: "read the audit log",
	audit_exported: "exported the audit log",
	grant_created: "gave access",
	grant_revoked: "took access back",
	standing_suggested: "suggested always allowing",
	standing_confirmed: "turned on always allow",
	standing_declined: "declined always allowing",
	conversation_admin_accessed: "opened a chat as admin",
	conversation_shared: "shared a chat",
	conversation_unshared: "stopped sharing a chat",
	memory_restored: "restored a memory",
	team_memory_added: "added to team memory",
	team_memory_copied: "copied a memory to a team",
	team_memory_forgotten: "removed a team memory",
	team_instructions_set: "changed team instructions",
	answer_held: "held an answer",
	answer_declined: "declined an answer",
};

/** What the What filter offers; the core takes any one decision word. */
const whatOptions = [
	{ value: "any", label: "Anything" },
	{ value: "run", label: "Ran" },
	{ value: "ask", label: "Asked first" },
	{ value: "refuse", label: "Refused" },
	{ value: "grant_created", label: "Access given" },
	{ value: "grant_revoked", label: "Access taken back" },
	{ value: "conversation_admin_accessed", label: "Chats opened as admin" },
	{ value: "audit_read", label: "Audit log read" },
	{ value: "audit_exported", label: "Audit log exported" },
];

const whenOptions = [
	{ value: "any", label: "Any time" },
	{ value: "1", label: "Today" },
	{ value: "7", label: "Last 7 days" },
	{ value: "30", label: "Last 30 days" },
	{ value: "90", label: "Last 90 days" },
];

type Filters = { who: string; what: string; when: string };
const noFilters: Filters = { who: "any", what: "any", when: "any" };
type Option = { value: string; label: string };

/** The filters as the core reads them: `who` is `member:id` or `team:id`, `when` days back from today. */
export function auditFilter(f: Filters, now = new Date()): AuditFilter {
	const [kind, id] = f.who.split(":");
	const out: AuditFilter = {};
	if (kind === "member") out.person = id;
	if (kind === "team") out.team = id;
	if (f.what !== "any") out.decision = f.what;
	if (f.when !== "any") {
		const from = new Date(now);
		from.setHours(0, 0, 0, 0);
		from.setDate(from.getDate() - (Number(f.when) - 1));
		out.from = from.toISOString();
	}
	return out;
}

/** Everyone a row names, for the directory to put names to. */
const principals = (r: {
	agent: string;
	member: string;
	approved_by: string | null;
}): GrantPrincipal[] => [
	{ kind: "member", id: r.member },
	...(r.agent === CONSOLE ? [] : [{ kind: "agent" as const, id: r.agent }]),
	...(r.approved_by ? [{ kind: "member" as const, id: r.approved_by }] : []),
];

type Names = Map<string, string>;
const person = (names: Names, id: string) =>
	names.get(nodeKey({ kind: "member", id })) ?? "Someone";
const agent = (names: Names, id: string) =>
	names.get(nodeKey({ kind: "agent", id })) ?? "An agent";

/** A record in one plain sentence: "Orbit asked to update an event", "Ada read the audit log". */
export function sentence(r: AuditEntry, names: Names): string {
	const words = phrase(r.tool);
	if (r.decision === "run") return `${agent(names, r.agent)} ${words.did}`;
	if (r.decision === "ask") return `${agent(names, r.agent)} ${words.asked}`;
	if (r.decision === "refuse") return `${agent(names, r.agent)} ${words.tried}`;
	const verb = did[r.decision];
	return verb
		? `${person(names, r.member)} ${verb}`
		: `${person(names, r.member)}: ${r.decision.replaceAll("_", " ")}`;
}

/** The line under a record: how a call ended and for whom, or what a person's action touched. */
function meta(r: AuditEntry, names: Names): string {
	if (!outcome[r.decision])
		return r.agent === CONSOLE ? "" : phrase(r.tool).wants;
	return [
		r.decision === "run" ? null : outcome[r.decision],
		r.approved_by ? `Approved by ${person(names, r.approved_by)}` : null,
		`For ${person(names, r.member)}`,
	]
		.filter(Boolean)
		.join(" · ");
}

const stamp = (iso: string, choice: Clock) =>
	`${day(iso)}, ${formatTime(iso, choice)}`;

/** Settings › Audit log, for the signed-in member. */
export function AuditSection() {
	const { me } = appRoute.useLoaderData();
	return <Audit me={me} />;
}

/** The audit log with its filters, export and one record's detail; separate from the route for its tests. */
export function Audit({ me }: { me: Me }) {
	const choice = usePref(clock);
	const [filters, setFilters] = useState(noFilters);
	const [rows, setRows] = useState<AuditEntry[] | null>(null);
	const [next, setNext] = useState<string | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [more, setMore] = useState(false);
	const [moreError, setMoreError] = useState<string | null>(null);
	const [names, setNames] = useState<Names>(() => new Map());
	const [people, setPeople] = useState<Option[]>([]);
	const [teams, setTeams] = useState<Option[]>([]);
	const [exporting, setExporting] = useState(false);
	const [open, setOpen] = useState<AuditEntry | null>(null);
	const opener = useRef<HTMLButtonElement | null>(null);
	// The filter the shown rows were read with, so Show more and Export ask for the same rows.
	const applied = useRef<AuditFilter>({});
	// Bumped per load, so an answer to an older filter never lands.
	const seq = useRef(0);

	const name = useCallback(async (ps: GrantPrincipal[]) => {
		const got = await grantNames(
			ps.map((principal) => ({ principal })),
			new Map(),
			api.directory.byId,
		);
		setNames((had) => new Map([...had, ...got]));
	}, []);

	const load = useCallback(
		async (f: Filters) => {
			const mine = ++seq.current;
			applied.current = auditFilter(f);
			setRows(null);
			setError(null);
			setNext(null);
			setMoreError(null);
			try {
				const page = await api.audit.list(applied.current);
				// named before they show, so a row doesn't change under the reader
				await name(page.items.flatMap(principals));
				if (mine !== seq.current) return;
				setRows(page.items);
				setNext(page.next);
			} catch (e) {
				if (mine === seq.current) setError(e);
			}
		},
		[name],
	);

	useEffect(() => {
		void load(filters);
	}, [load, filters]);

	// The Who choices; if they can't load, the log still shows, filterable by what and when.
	// ponytail: only the first page of people (50); a bigger org needs a search here.
	useEffect(() => {
		void api.org.members().then(
			(p) =>
				setPeople(
					p.items.map((m) => ({ value: `member:${m.id}`, label: m.name })),
				),
			() => {},
		);
		void api.org.teams().then(
			(t) =>
				setTeams(
					t.items.map((x) => ({ value: `team:${x.id}`, label: x.name })),
				),
			() => {},
		);
	}, []);

	const showMore = async () => {
		if (!next || more) return;
		const mine = seq.current;
		setMore(true);
		setMoreError(null);
		try {
			const page = await api.audit.list({ ...applied.current, cursor: next });
			await name(page.items.flatMap(principals));
			if (mine !== seq.current) return;
			setRows((had) => [...(had ?? []), ...page.items]);
			setNext(page.next);
		} catch (e) {
			if (mine === seq.current) setMoreError(errorText(e));
		} finally {
			setMore(false);
		}
	};

	const exportCsv = async () => {
		setExporting(true);
		try {
			const { csv, truncated, cap } = await api.audit.csv(applied.current);
			const url = URL.createObjectURL(
				new Blob([csv], { type: "text/csv;charset=utf-8" }),
			);
			const a = document.createElement("a");
			a.href = url;
			a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
			a.click();
			// a tick later, so the browser has started the download
			setTimeout(() => URL.revokeObjectURL(url), 0);
			toast(
				truncated && cap
					? `Downloaded the newest ${cap.toLocaleString()} records. Narrow the filters to get the rest.`
					: "Audit log downloaded.",
			);
		} catch (e) {
			toast(errorText(e));
		} finally {
			setExporting(false);
		}
	};

	if (error instanceof ApiError && error.status === 403)
		return (
			<SettingsHeader eyebrow={me.org.name} title="Audit log">
				Only admins can see the audit log.
			</SettingsHeader>
		);

	const filtered =
		filters.who !== "any" || filters.what !== "any" || filters.when !== "any";
	const set = (k: keyof Filters) => (v: unknown) => {
		if (typeof v === "string") setFilters((f) => ({ ...f, [k]: v }));
	};

	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow={me.org.name} title="Audit log">
				What agents did in {me.org.name}, what they asked first or were refused,
				and what admins changed. Newest first.
			</SettingsHeader>

			<section aria-labelledby="audit-h" className="flex flex-col gap-2.5">
				<h3 id="audit-h" className="sr-only">
					Records
				</h3>
				<div className="flex flex-wrap items-center gap-2">
					<Select
						value={filters.who}
						onValueChange={set("who")}
						items={[{ value: "any", label: "Anyone" }, ...people, ...teams]}
					>
						<SelectTrigger aria-label="Who" className="max-w-56">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="any">Anyone</SelectItem>
							{people.length ? (
								<SelectGroup>
									<SelectLabel>People</SelectLabel>
									{people.map((o) => (
										<SelectItem key={o.value} value={o.value}>
											{o.label}
										</SelectItem>
									))}
								</SelectGroup>
							) : null}
							{teams.length ? (
								<SelectGroup>
									<SelectLabel>Teams</SelectLabel>
									{teams.map((o) => (
										<SelectItem key={o.value} value={o.value}>
											{o.label}
										</SelectItem>
									))}
								</SelectGroup>
							) : null}
						</SelectContent>
					</Select>
					<Choice
						label="What happened"
						value={filters.what}
						options={whatOptions}
						onChange={set("what")}
					/>
					<Choice
						label="When"
						value={filters.when}
						options={whenOptions}
						onChange={set("when")}
					/>
					<BusyButton
						variant="outline"
						className="ml-auto"
						busy={exporting}
						saving="Exporting…"
						onClick={exportCsv}
					>
						<Icon name="download" size={14} strokeWidth={1.8} />
						Export CSV
					</BusyButton>
				</div>

				{error ? (
					<div className="rim flex flex-wrap items-center gap-3 rounded-card px-5 py-4">
						<StatusMark mark="error" size={18} />
						<p role="alert" className="m-0 flex-1 text-soft-foreground text-ui">
							{errorText(error)}
						</p>
						<Button variant="outline" onClick={() => void load(filters)}>
							Try again
						</Button>
					</div>
				) : !rows ? (
					<Loading />
				) : rows.length === 0 ? (
					<div className="rim flex flex-wrap items-center gap-3 rounded-card px-5 py-3.5">
						<p className="m-0 flex-1 text-muted-foreground text-ui">
							{filtered
								? "Nothing matches these filters."
								: "Nothing has been recorded yet."}
						</p>
						{filtered ? (
							<Button variant="outline" onClick={() => setFilters(noFilters)}>
								Clear filters
							</Button>
						) : null}
					</div>
				) : (
					<>
						<ul className="rim m-0 flex list-none flex-col overflow-hidden rounded-card p-0">
							{rows.map((r) => {
								const line = meta(r, names);
								return (
									<li
										key={r.id}
										className="border-border border-t-[0.5px] first:border-t-0"
									>
										<button
											type="button"
											onClick={(e) => {
												opener.current = e.currentTarget;
												setOpen(r);
											}}
											className="flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-5 py-3 text-left outline-none transition-[background-color] duration-120 ease-finish hover:bg-state-hover focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
										>
											<span className="flex min-w-0 flex-1 flex-col gap-0.5">
												<span className="truncate text-foreground text-ui">
													{sentence(r, names)}
												</span>
												{line ? (
													<span className="truncate text-meta text-muted-foreground">
														{line}
													</span>
												) : null}
											</span>
											<span className="flex-none text-meta text-muted-foreground tabular-nums">
												{stamp(r.at, choice)}
											</span>
										</button>
									</li>
								);
							})}
						</ul>
						{next ? (
							<Button
								variant="outline"
								className="self-start"
								disabled={more}
								onClick={showMore}
							>
								Show more
							</Button>
						) : null}
						{moreError ? (
							<p role="alert" className="m-0 text-danger-text text-ui">
								{moreError}
							</p>
						) : null}
					</>
				)}
			</section>

			{open ? (
				<Record
					row={open}
					names={names}
					choice={choice}
					onName={name}
					finalFocus={opener}
					onClose={() => setOpen(null)}
				/>
			) : null}
		</div>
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
	options: Option[];
	onChange: (v: unknown) => void;
}) {
	return (
		<Select value={value} onValueChange={onChange} items={options}>
			<SelectTrigger aria-label={label}>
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

function Loading() {
	return (
		<ul
			aria-busy="true"
			aria-label="Loading the audit log"
			className="rim m-0 flex list-none flex-col rounded-card p-0"
		>
			{[0, 1, 2, 3, 4, 5].map((i) => (
				<li
					key={i}
					className="flex h-[60px] flex-col justify-center gap-1.5 border-border border-t-[0.5px] px-5 first:border-t-0"
				>
					<Skeleton className="h-3.5 w-56" />
					<Skeleton className="h-3 w-32" />
				</li>
			))}
		</ul>
	);
}

/** One record in full; a call under an approval also shows how that approval went. */
function Record({
	row,
	names,
	choice,
	onName,
	finalFocus,
	onClose,
}: {
	row: AuditEntry;
	names: Names;
	choice: Clock;
	onName: (ps: GrantPrincipal[]) => Promise<void>;
	finalFocus: RefObject<HTMLButtonElement | null>;
	onClose: () => void;
}) {
	const [detail, setDetail] = useState<AuditDetail | null>(null);
	const [error, setError] = useState<unknown>(null);

	const load = useCallback(async () => {
		setError(null);
		try {
			const d = await api.audit.get(row.id);
			const a = d.approval;
			await onName(
				[a?.requested_by, a?.approved_by, a?.denied_by]
					.filter((id): id is string => !!id)
					.map((id) => ({ kind: "member", id })),
			);
			setDetail(d);
		} catch (e) {
			setError(e);
		}
	}, [row.id, onName]);

	// a row without an approval has nothing more to read
	useEffect(() => {
		if (row.approval_id) void load();
	}, [row.approval_id, load]);

	const call = Boolean(outcome[row.decision]);
	const facts: [string, string][] = [
		call
			? ["Agent", agent(names, row.agent)]
			: ["Person", person(names, row.member)],
		...(call ? [["For", person(names, row.member)] as [string, string]] : []),
		...(row.agent === CONSOLE
			? []
			: [["Tool", phrase(row.tool).wants] as [string, string]]),
		...(!call && row.agent !== CONSOLE
			? [["Agent", agent(names, row.agent)] as [string, string]]
			: []),
		...(call ? [["Outcome", outcome[row.decision]] as [string, string]] : []),
		...(row.reason
			? [[call ? "Reason" : "Details", row.reason] as [string, string]]
			: []),
	];

	return (
		<Dialog
			open
			onOpenChange={(o) => {
				if (!o) onClose();
			}}
		>
			<DialogContent className="w-[480px]" finalFocus={finalFocus}>
				<DialogBody>
					<DialogHeader>
						<DialogTitle className="pr-8 [overflow-wrap:anywhere]">
							{sentence(row, names)}
						</DialogTitle>
						<DialogDescription className="tabular-nums">
							{stamp(row.at, choice)}
						</DialogDescription>
					</DialogHeader>
					<dl className="m-0 grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 text-ui">
						{facts.map(([k, v]) => (
							<Fragment key={k}>
								<dt className="text-muted-foreground">{k}</dt>
								<dd className="m-0 text-foreground [overflow-wrap:anywhere]">
									{v}
								</dd>
							</Fragment>
						))}
					</dl>
					{row.approval_id ? (
						<section
							aria-labelledby="audit-approval-h"
							className="flex flex-col gap-2"
						>
							<h3 id="audit-approval-h" className={groupHeading}>
								The approval
							</h3>
							{error ? (
								<div className="flex flex-wrap items-center gap-3">
									<p
										role="alert"
										className="m-0 flex-1 text-soft-foreground text-ui"
									>
										{errorText(error)}
									</p>
									<Button variant="outline" onClick={() => void load()}>
										Try again
									</Button>
								</div>
							) : !detail ? (
								<Skeleton className="h-16 rounded-row" aria-busy="true" />
							) : (
								<Approval detail={detail} names={names} choice={choice} />
							)}
						</section>
					) : null}
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}

/** How the approval went, step by step. */
function Approval({
	detail,
	names,
	choice,
}: {
	detail: AuditDetail;
	names: Names;
	choice: Clock;
}) {
	const a = detail.approval;
	if (!a) return <Quiet>The approval is no longer on record.</Quiet>;
	const step = (what: string, at: string | null): [string, string][] =>
		at ? [[what, at]] : [];
	const steps = [
		...step(`Asked by ${person(names, a.requested_by)}`, a.requested_at),
		...step(
			`Approved by ${person(names, a.approved_by ?? "")}`,
			a.approved_by && a.approved_at,
		),
		...step(
			`Denied by ${person(names, a.denied_by ?? "")}`,
			a.denied_by && a.denied_at,
		),
		...step("Used", a.used_at),
		...step("Expired unused", a.expired_at),
		...step(
			"Waiting for an answer until",
			a.approved_at || a.denied_at || a.expired_at ? null : a.expires_at,
		),
	];
	return (
		<ol className="m-0 flex list-none flex-col gap-1.5 p-0">
			{steps.map(([what, at]) => (
				<li key={what} className="flex items-baseline gap-3 text-ui">
					<span className="min-w-0 flex-1 text-foreground">{what}</span>
					<span className="flex-none text-meta text-muted-foreground tabular-nums">
						{stamp(at, choice)}
					</span>
				</li>
			))}
		</ol>
	);
}
