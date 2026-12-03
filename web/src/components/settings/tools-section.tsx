import { getRouteApi } from "@tanstack/react-router";
import {
	type FormEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { DirectoryPicker } from "#/components/app/directory-picker.tsx";
import { BusyButton, FormField, InlineError } from "#/components/app/form.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { AppsSection } from "#/components/settings/apps-section.tsx";
import { SettingsHeader } from "#/components/settings/parts.tsx";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog.tsx";
import { Input } from "#/components/ui/input.tsx";
import { RadioGroup, RadioGroupItem } from "#/components/ui/radio-group.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import {
	api,
	type DirectoryNode,
	type Grant,
	type GrantPrincipal,
	type ToolAppDetail,
} from "#/lib/api/index.ts";
import { grantNames, nodeName } from "#/lib/directory.ts";
import { errorText } from "#/lib/errors.ts";
import {
	allowAll,
	appGrants,
	catalog,
	type Directory,
	expiresAt,
	expiryChoices,
	grantsAccess,
	kindLabel,
	knownNames,
	principalName,
	revokeAll,
	toolRows,
	toolTitle,
} from "#/lib/grants.ts";
import { scrollBehavior } from "#/lib/preferences.ts";

const appRoute = getRouteApi("/_app");

type Tool = (typeof catalog)[number];

/** What a grant can name: one of our own tools, or a Composio app with its actions as options. */
type Subject = {
	/** The id a grant names when no option is chosen. */
	id: string;
	title: string;
	/** What the agent may do, after "Allow someone to". */
	verb: string;
	/** What still asks, in the Allow dialog. */
	note: string;
	/** For an app: the whole app first, then each action. */
	options?: { id: string; title: string }[];
	/** For one of our tiles: every tool id one Allow grants. */
	tools?: readonly string[];
};

const toolSubject = (tool: Tool): Subject => ({
	id: tool.id,
	title: tool.title,
	verb: tool.title.toLowerCase(),
	note: tool.note,
	tools: tool.tools,
});

const appSubject = (d: ToolAppDetail): Subject => ({
	id: `composio.${d.app.slug}`,
	title: d.app.name,
	verb: `use ${d.app.name}`,
	note: "Each action still asks first unless it's ticked to run without asking.",
	options: [
		{ id: `composio.${d.app.slug}`, title: `All of ${d.app.name}` },
		...d.actions.map((a) => ({ id: a.id, title: a.name })),
	],
});

/** What a grant covers within an app, for its row. */
const covers = (s: Subject, tool: string) =>
	s.options?.find((o) => o.id === tool)?.title ?? toolTitle(tool);

type Loaded = { grants: Grant[]; names: Directory };

// Who to allow comes from the directory search; who a grant is for, from the lists or by id.
async function load(): Promise<Loaded> {
	const [grants, teams, agents] = await Promise.all([
		api.grants.list(),
		api.org.teams(),
		api.agents(),
	]);
	const names = await grantNames(
		grants.items,
		knownNames(teams.items, agents.items),
		api.directory.byId,
	);
	return { grants: grants.items, names };
}

const day = (iso: string) => {
	const d = new Date(iso);
	return d.toLocaleDateString([], {
		day: "numeric",
		month: "short",
		...(d.getFullYear() === new Date().getFullYear()
			? {}
			: { year: "numeric" }),
	});
};

export function ToolsSection() {
	const { me } = appRoute.useLoaderData();
	const [data, setData] = useState<Loaded | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [chosen, setChosen] = useState<Tool>(catalog[0]);
	const [picked, setPicked] = useState(false);

	const refresh = useCallback(async () => {
		try {
			setData(await load());
			setError(null);
		} catch (e) {
			setError(e);
		}
	}, []);

	// The core decides every grant change; this only spares a non-admin controls that would fail.
	const access = grantsAccess(me, error);
	useEffect(() => {
		if (grantsAccess(me) === "manage") void refresh();
	}, [me, refresh]);

	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow="Connections" title="Tools">
				{access === "manage"
					? "Choose which apps agents may use, which actions run without asking, and who may use each one."
					: "Connect your own apps, and see which tools your organization's agents may use."}
			</SettingsHeader>
			{access === "not_admin" ? (
				<>
					<NotAdmin org={me.org.name} />
					<AppsSection admin={false} whoCanUse={() => null} />
				</>
			) : error ? (
				<div className="rim flex flex-wrap items-center gap-3 rounded-window bg-raised px-5 py-4">
					<StatusMark mark="error" size={18} />
					<p role="alert" className="m-0 flex-1 text-soft-foreground text-ui">
						{errorText(error)}
					</p>
					<Button variant="outline" onClick={refresh}>
						Try again
					</Button>
				</div>
			) : !data ? (
				<div className="flex flex-col gap-4" aria-busy="true">
					<Skeleton className="h-36 rounded-window" />
					<Skeleton className="h-36 rounded-window" />
				</div>
			) : (
				<>
					<Catalog
						grants={data.grants}
						chosen={chosen.id}
						onChoose={(tool) => {
							setPicked(true);
							setChosen(tool);
						}}
						panel={
							<ToolCard
								key={chosen.id}
								// choosing a card brings who may use it into view
								scrollOnMount={picked}
								tool={chosen}
								rows={toolRows(data.grants, chosen.tools)}
								data={data}
								onChanged={refresh}
							/>
						}
					/>
					<AppsSection
						admin
						whoCanUse={(d) => (
							<AppGrants
								subject={appSubject(d)}
								rows={appGrants(data.grants, d.app.slug).map((g) => [g])}
								data={data}
								onChanged={refresh}
							/>
						)}
					/>
					<p className="m-0 text-meta text-muted-foreground">
						A grant lasts 90 days at most; allow it again when it ends. Removing
						one stops it at once.
					</p>
				</>
			)}
		</div>
	);
}

/**
 * One of our own tools as the Oryxa icon tile: its icon at half the tile, on the agent's blue when
 * it only reads, on faint gold when it changes something.
 */
function ToolTile({ tool }: { tool: Tool }) {
	return (
		<span
			aria-hidden="true"
			className={`grid size-10 flex-none place-items-center rounded-row ${tool.tone === "read" ? "bg-sea-soft text-sea-text shadow-ring-sea" : "bg-gold-soft text-foreground shadow-ring-gold"}`}
		>
			<Icon name={tool.icon} size={18} strokeWidth={1.8} />
		</span>
	);
}

/** Our own tools as cards, with the chosen one's grants right under them. */
function Catalog({
	grants,
	chosen,
	onChoose,
	panel,
}: {
	grants: Grant[];
	chosen: string;
	onChoose: (tool: Tool) => void;
	/** Who may use the chosen tool, shown right under the tools ready now. */
	panel: ReactNode;
}) {
	const card =
		"flex min-h-[104px] flex-col gap-3 rounded-section bg-raised p-3.5 text-left";
	const grid =
		"m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3";
	const label = "m-0 font-label text-soft-foreground text-ui";
	return (
		<div className="flex flex-col gap-6">
			<section aria-labelledby="ready-h" className="flex flex-col gap-2.5">
				<h4 id="ready-h" className={label}>
					Ready now
				</h4>
				<ul className={grid}>
					{catalog.map((tool) => {
						const live = toolRows(grants, tool.tools).filter(
							(r) => r[0].state === "active",
						).length;
						const on = tool.id === chosen;
						return (
							<li key={tool.id}>
								<button
									type="button"
									aria-pressed={on}
									onClick={() => onChoose(tool)}
									className={`${card} w-full cursor-pointer border-0 transition-[box-shadow] duration-140 ease-finish ${on ? "shadow-[inset_0_0_0_1.5px_var(--text)]" : "shadow-ring hover:shadow-ring-strong"}`}
								>
									<span className="flex items-center gap-3">
										<ToolTile tool={tool} />
										<span className="flex min-w-0 flex-col">
											<span className="truncate font-label text-foreground text-ui">
												{tool.title}
											</span>
											<span className="text-meta text-muted-foreground">
												{tool.meta}
											</span>
										</span>
									</span>
									<span className="flex items-center gap-1.5 text-meta text-soft-foreground tabular-nums">
										<StatusMark mark={live ? "done" : "idle"} size={14} />
										{live ? `${live} allowed` : "No one yet"}
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			</section>
			{panel}
		</div>
	);
}

function NotAdmin({ org }: { org: string }) {
	return (
		<section className="rim flex items-start gap-3.5 rounded-window bg-raised p-[22px]">
			<span className="grid size-6 flex-none place-items-center text-muted-foreground">
				<Icon name="lock" size={18} strokeWidth={1.8} />
			</span>
			<div className="flex flex-col gap-1">
				<b className="font-label text-body text-foreground">
					Only admins choose which tools agents may use.
				</b>
				<span className="text-soft-foreground text-ui">
					If your agent needs a tool it can't use yet, ask an admin of {org}.
				</span>
			</div>
		</section>
	);
}

function ToolCard({
	tool,
	rows,
	data,
	onChanged,
	scrollOnMount = false,
}: {
	tool: Tool;
	rows: Grant[][];
	data: Loaded;
	onChanged: () => Promise<void>;
	scrollOnMount?: boolean;
}) {
	const box = useRef<HTMLElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only when this tool's card first shows
	useEffect(() => {
		if (scrollOnMount)
			box.current?.scrollIntoView({
				block: "nearest",
				behavior: scrollBehavior(),
			});
	}, []);
	const headingId = `${tool.id}-h`;
	return (
		<section
			ref={box}
			aria-labelledby={headingId}
			className="rim overflow-hidden rounded-window bg-raised"
		>
			<GrantList
				subject={toolSubject(tool)}
				rows={rows}
				data={data}
				onChanged={onChanged}
				empty="No one yet, so no agent can use it."
				header={(allow) => (
					<div className="flex flex-wrap items-center gap-3 p-4">
						<ToolTile tool={tool} />
						<div className="flex min-w-[200px] flex-1 flex-col gap-0.5">
							<h4 id={headingId} className="m-0 font-label text-body">
								{tool.title}
							</h4>
							<span className="text-meta text-muted-foreground">
								{tool.about}
							</span>
						</div>
						<Button variant="outline" onClick={allow}>
							Allow someone
						</Button>
					</div>
				)}
			/>
		</section>
	);
}

/** An app's grants inside its panel: to the whole app or to single actions. */
function AppGrants({
	subject,
	rows,
	data,
	onChanged,
}: {
	subject: Subject;
	rows: Grant[][];
	data: Loaded;
	onChanged: () => Promise<void>;
}) {
	return (
		<div className="-mx-4 -mb-4 mt-3">
			<GrantList
				subject={subject}
				rows={rows}
				data={data}
				onChanged={onChanged}
				empty="No grants yet."
				header={(allow) => (
					<div className="flex justify-end px-4 pb-3">
						<Button variant="outline" size="sm" onClick={allow}>
							Allow…
						</Button>
					</div>
				)}
			/>
		</div>
	);
}

/**
 * Who may use a subject: its grant rows, and the dialogs that allow and remove them. A row is one
 * principal's grants, shown by its first and removed together.
 */
function GrantList({
	subject,
	rows,
	data,
	onChanged,
	empty,
	header,
}: {
	subject: Subject;
	rows: Grant[][];
	data: Loaded;
	onChanged: () => Promise<void>;
	empty: string;
	header: (allow: () => void) => ReactNode;
}) {
	// Opens with nobody chosen, or with whoever's grant ended.
	const [allowing, setAllowing] = useState<{
		prefill?: GrantPrincipal;
		tool?: string;
	} | null>(null);
	const [removing, setRemoving] = useState<Grant[] | null>(null);
	const [removeError, setRemoveError] = useState<string | null>(null);
	const [removeBusy, setRemoveBusy] = useState(false);

	const remove = async () => {
		if (!removing || removeBusy) return;
		setRemoveBusy(true);
		try {
			await revokeAll(
				api.grants,
				removing.map((g) => g.id),
			);
			setRemoving(null);
			await onChanged();
		} catch (e) {
			setRemoveError(errorText(e));
			// Some of the row may be gone already; show what is left.
			void onChanged();
		} finally {
			setRemoveBusy(false);
		}
	};

	return (
		<>
			{header(() => setAllowing({}))}
			{rows.length === 0 ? (
				<p className="m-0 border-border border-t px-4 py-3.5 text-muted-foreground text-ui">
					{empty}
				</p>
			) : (
				<ul className="m-0 list-none p-0">
					{rows.map((row) => (
						<GrantRow
							key={row[0].id}
							grant={row[0]}
							name={principalName(row[0].principal, data.names)}
							subject={subject}
							onAllowAgain={() =>
								setAllowing({ prefill: row[0].principal, tool: row[0].tool })
							}
							onRemove={() => {
								setRemoveError(null);
								setRemoving(row);
							}}
						/>
					))}
				</ul>
			)}

			{allowing ? (
				<AllowDialog
					subject={subject}
					prefill={allowing.prefill}
					prefillTool={allowing.tool}
					names={data.names}
					grants={data.grants}
					onClose={() => setAllowing(null)}
					onAllowed={async () => {
						setAllowing(null);
						await onChanged();
					}}
				/>
			) : null}

			<AlertDialog
				open={removing !== null}
				onOpenChange={(open) => {
					if (!open) setRemoving(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							Remove{" "}
							{removing ? principalName(removing[0].principal, data.names) : ""}
							?
						</AlertDialogTitle>
						<AlertDialogDescription>
							Their agent stops being able to {subject.verb} at once. You can
							allow them again later.
						</AlertDialogDescription>
					</AlertDialogHeader>
					{removeError ? (
						<p role="alert" className="m-0 text-danger-text text-ui">
							{removeError}
						</p>
					) : null}
					<AlertDialogFooter>
						<AlertDialogCancel variant="outline">Keep</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={removeBusy}
							onClick={remove}
						>
							Remove
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}

function GrantRow({
	grant,
	name,
	subject,
	onAllowAgain,
	onRemove,
}: {
	grant: Grant;
	name: string;
	subject: Subject;
	onAllowAgain: () => void;
	onRemove: () => void;
}) {
	const expired = grant.state === "expired";
	return (
		<li className="flex flex-wrap items-center gap-x-3 gap-y-1 border-border border-t px-4 py-[11px]">
			<span
				aria-hidden="true"
				className={
					grant.principal.kind === "agent"
						? "grid size-7 flex-none place-items-center rounded-full bg-sea-soft text-micro text-sea-text shadow-ring-sea"
						: "grid size-7 flex-none place-items-center rounded-full bg-state-selected text-micro text-foreground shadow-hair"
				}
			>
				{name[0]?.toUpperCase()}
			</span>
			<span className="flex min-w-[160px] flex-1 flex-col">
				<b
					className={
						expired
							? "font-label text-soft-foreground text-ui"
							: "font-label text-foreground text-ui"
					}
				>
					{name}
				</b>
				<span className="truncate text-meta text-muted-foreground">
					{kindLabel[grant.principal.kind]}
					{subject.options ? ` · ${covers(subject, grant.tool)}` : ""} · allowed
					by {grant.granted_by.name}
					{grant.reason ? ` · “${grant.reason}”` : ""}
				</span>
			</span>
			<span className="text-meta text-muted-foreground tabular-nums">
				{expired
					? `Ended ${day(grant.expires_at)}`
					: `Until ${day(grant.expires_at)}`}
			</span>
			{expired ? (
				<Button variant="outline" size="sm" onClick={onAllowAgain}>
					Allow again
				</Button>
			) : (
				<Button
					variant="ghost"
					size="sm"
					aria-label={`Remove ${name} from ${subject.title}`}
					onClick={onRemove}
				>
					Remove
				</Button>
			)}
		</li>
	);
}

/** Who may use a tool, for how long, and whether without asking. */
function AllowDialog({
	subject,
	prefill,
	prefillTool,
	names,
	grants,
	onClose,
	onAllowed,
}: {
	subject: Subject;
	prefill?: GrantPrincipal;
	/** For an app: the option an earlier grant named. */
	prefillTool?: string;
	/** Who the grants are for, to name the prefilled one. */
	names: Directory;
	/** The grants already there, so a multi-tool tile renews them to one end date. */
	grants: Grant[];
	onClose: () => void;
	onAllowed: () => Promise<void>;
}) {
	const [who, setWho] = useState<DirectoryNode | null>(
		prefill ? { ...prefill, name: principalName(prefill, names) } : null,
	);
	const [what, setWhat] = useState(prefillTool ?? subject.id);
	// The whole app by default; one action only for who asks for it (ORY-233).
	const [single, setSingle] = useState(what !== subject.id);
	const [whatQuery, setWhatQuery] = useState("");
	const whatShown = (subject.options ?? []).filter(
		(o, i) =>
			i === 0 ||
			o.id === what ||
			o.title.toLowerCase().includes(whatQuery.trim().toLowerCase()),
	);
	const [days, setDays] = useState("30");
	const [reason, setReason] = useState("");
	const whoRef = useRef<HTMLInputElement>(null);
	// "Choose who" shows under the picker; the core's refusals at the form's foot
	const [whoError, setWhoError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const until = new Date(expiresAt(Number(days))).toLocaleDateString([], {
		weekday: "short",
		day: "numeric",
		month: "short",
	});

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		setWhoError(null);
		setError(null);
		if (!who) {
			setWhoError("Choose who to allow.");
			whoRef.current?.focus();
			return;
		}
		setBusy(true);
		try {
			await allowAll(
				api.grants,
				subject.tools ?? [what],
				{
					principal: { kind: who.kind, id: who.id },
					// ponytail: our tiles' tools are external, plain reads, or ride on web.session.open,
					// so a standing grant would change nothing; noted for the lead.
					standing: false,
					expires_at: expiresAt(Number(days)),
					...(reason.trim() ? { reason: reason.trim() } : {}),
				},
				grants,
			);
			await onAllowed();
		} catch (err) {
			setBusy(false);
			setError(
				errorText(err, {
					conflict: `${nodeName(who)} can already ${subject.verb}.`,
				}),
			);
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className="w-[460px]">
				<DialogBody>
					<DialogHeader>
						<DialogTitle>Allow someone to {subject.verb}</DialogTitle>
						<DialogDescription>
							Their agent may use it until the grant ends. {subject.note}
						</DialogDescription>
					</DialogHeader>

					<form
						id="allow-form"
						onSubmit={submit}
						className="flex flex-col gap-5"
					>
						<DirectoryPicker
							ref={whoRef}
							id="grant-who"
							label="Who"
							placeholder="Search people, teams and agents"
							value={who}
							onChange={setWho}
							error={whoError}
						/>

						{subject.options && !single ? (
							<p className="m-0 text-meta text-muted-foreground">
								All of {subject.title}.{" "}
								<button
									type="button"
									onClick={() => setSingle(true)}
									className="cursor-pointer border-0 bg-transparent p-0 font-label text-meta text-soft-foreground"
								>
									Only one action instead
								</button>
							</p>
						) : null}

						{subject.options && single ? (
							<FormField id="grant-what" label="What">
								{(control) => (
									<>
										<Input
											{...control}
											placeholder="Search actions"
											value={whatQuery}
											onChange={(e) => setWhatQuery(e.target.value)}
											className="h-10"
										/>
										<RadioGroup
											aria-label="What"
											value={what}
											onValueChange={(v) => setWhat(String(v))}
											className="max-h-44 gap-0.5 overflow-y-auto rounded-row p-1 shadow-ring"
										>
											{whatShown.map((o) => (
												// biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
												<label
													key={o.id}
													className="flex cursor-pointer items-center gap-2.5 rounded-item px-2.5 py-2 text-ui transition-[background-color] duration-140 ease-finish hover:bg-state-hover has-data-checked:bg-state-selected"
												>
													<RadioGroupItem value={o.id} />
													<span className="min-w-0 flex-1 truncate">
														{o.title}
													</span>
												</label>
											))}
										</RadioGroup>
									</>
								)}
							</FormField>
						) : null}

						<FormField
							id="grant-days"
							label="For how long"
							group
							hint={`Until ${until}.`}
						>
							{(control) => (
								<RadioGroup
									{...control}
									value={days}
									onValueChange={(v) => setDays(String(v))}
									className="grid grid-cols-4 gap-1 rounded-full bg-state-hover p-[3px] shadow-hair"
								>
									{expiryChoices.map((d) => (
										// biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
										<label
											key={d}
											className="flex h-7 cursor-pointer items-center justify-center rounded-full px-3 font-label text-muted-foreground text-ui transition-[background-color,color,box-shadow] duration-140 ease-finish hover:text-foreground has-focus-visible:ring-3 has-focus-visible:ring-ring/50 has-data-checked:bg-raised has-data-checked:text-foreground has-data-checked:shadow-raised"
										>
											<RadioGroupItem value={String(d)} className="sr-only" />
											{d === 1 ? "1 day" : `${d} days`}
										</label>
									))}
								</RadioGroup>
							)}
						</FormField>

						<FormField id="grant-reason" label="Reason" optional>
							{(control) => (
								<Input
									{...control}
									placeholder="What it's for, so others know later"
									maxLength={500}
									value={reason}
									onChange={(e) => setReason(e.target.value)}
									className="h-10"
								/>
							)}
						</FormField>

						<InlineError id="allow-error">{error}</InlineError>
					</form>

					<DialogFooter className="justify-end">
						<Button type="button" variant="outline" onClick={onClose}>
							Cancel
						</Button>
						<BusyButton
							type="submit"
							form="allow-form"
							busy={busy}
							saving="Allowing…"
						>
							Allow
						</BusyButton>
					</DialogFooter>
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}
