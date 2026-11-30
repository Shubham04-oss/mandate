import { getRouteApi } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import {
	type FormEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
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
import { Badge } from "#/components/ui/badge.tsx";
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
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Input } from "#/components/ui/input.tsx";
import { RadioGroup, RadioGroupItem } from "#/components/ui/radio-group.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import {
	ApiError,
	api,
	type Me,
	type Member,
	type Role,
	type Team,
	type TeamApprovals,
	type TeamDetail,
	type TeamMember,
	type TeamRole,
} from "#/lib/api/index.ts";
import { focusAfter } from "#/lib/people.ts";
import {
	addError,
	approvalsLabel,
	canCreate,
	canDelete,
	canEditNameAndMembers,
	canSetRoles,
	changeError,
	deleteError,
	losesTeam,
	nameError,
	othersLose,
	teamRoleLabel,
} from "#/lib/teams.ts";

const appRoute = getRouteApi("/_app");

const message = (e: unknown) =>
	e instanceof ApiError ? e.message : "Something went wrong. Try again.";

const heading = "m-0 font-semibold text-[16px] tracking-[-0.01em] outline-none";
const row =
	"flex flex-wrap items-center gap-x-3 gap-y-2 border-border border-t px-4 py-3 outline-none first:border-t-0 focus-visible:ring-3 focus-visible:ring-ring/50";
const alert = "m-0 basis-full text-[12.5px] text-danger-foreground";

/** Settings › Teams, for the signed-in member. */
export function TeamsSection() {
	const { me } = appRoute.useLoaderData();
	return <Teams me={me} />;
}

/** The teams list and one team's page; separate from the route for its tests. */
export function Teams({ me }: { me: Me }) {
	const viewer = me.role;
	const [teams, setTeams] = useState<Team[] | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [open, setOpen] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [status, setStatus] = useState("");
	// Where focus goes once the list shows again.
	const focusNext = useRef<string | null>(null);

	const load = useCallback(async () => {
		try {
			setTeams((await api.org.teams()).items);
			setError(null);
		} catch (e) {
			setError(e);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after the view changes
	useEffect(() => {
		const id = focusNext.current;
		if (!id || open) return;
		focusNext.current = null;
		document.getElementById(id)?.focus();
	}, [teams, open]);

	const back = (to: string | null) => {
		focusNext.current = to;
		setOpen(null);
		void load();
	};

	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow={me.org.name} title="Teams">
				{canCreate(viewer)
					? `Group people in ${me.org.name}, choose each team's admins, and who approves for its bots.`
					: `The teams in ${me.org.name}, their admins, and who approves for their bots.`}
			</SettingsHeader>

			<output className="sr-only">{status}</output>

			{open ? (
				<TeamPage
					key={open}
					id={open}
					me={me}
					onStatus={setStatus}
					onBack={() => back(`team-${open}`)}
					onDeleted={(t) => {
						const ids = (teams ?? []).map((x) => x.id);
						const to = focusAfter(ids, t.id);
						setStatus(`${t.name} was deleted.`);
						back(to ? `team-${to}` : "teams-h");
					}}
				/>
			) : (
				<section aria-labelledby="teams-h" className="flex flex-col gap-2.5">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h3 id="teams-h" tabIndex={-1} className={heading}>
							All teams
						</h3>
						{canCreate(viewer) ? (
							<Button onClick={() => setCreating(true)}>Create team</Button>
						) : null}
					</div>
					{error ? (
						<Failed error={error} onRetry={load} />
					) : !teams ? (
						<Skeleton className="h-36 rounded-window" aria-busy="true" />
					) : teams.length === 0 ? (
						<p className="rim m-0 rounded-window bg-raised px-4 py-3.5 text-[12.5px] text-muted-foreground">
							No teams yet.
						</p>
					) : (
						<ul className="rim m-0 flex list-none flex-col overflow-hidden rounded-window bg-raised p-0">
							{teams.map((t) => (
								<li
									key={t.id}
									className="border-border border-t first:border-t-0"
								>
									<button
										id={`team-${t.id}`}
										type="button"
										onClick={() => setOpen(t.id)}
										className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 border-0 bg-transparent px-4 py-3 text-left outline-none hover:bg-hover focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
									>
										<span className="flex min-w-0 flex-1 basis-[200px] flex-col gap-0.5">
											<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
												<b className="font-semibold text-[13px] [overflow-wrap:anywhere]">
													{t.name}
												</b>
												{t.source === "directory" ? <DirectoryBadge /> : null}
											</span>
											<span className="text-[12px] text-muted-foreground">
												{t.members === 1 ? "1 member" : `${t.members} members`}{" "}
												· {approvalsLabel[t.approvals]}
												{t.is_admin ? " · You're a team admin" : ""}
											</span>
										</span>
										<Icon
											name="chevron-right"
											size={15}
											className="ml-auto text-muted-foreground"
										/>
									</button>
								</li>
							))}
						</ul>
					)}
				</section>
			)}

			{creating ? (
				<NameDialog
					title="Create a team"
					description="You can add people and choose its admins next."
					submit="Create team"
					initial=""
					onClose={() => setCreating(false)}
					save={(name) => api.org.team.create(name)}
					onSaved={(t) => {
						setCreating(false);
						setStatus(`Created ${t.name}.`);
						void load();
						setOpen(t.id);
					}}
				/>
			) : null}
		</div>
	);
}

function DirectoryBadge() {
	return (
		<Badge variant="outline">
			<Icon name="building" strokeWidth={1.8} />
			Managed by your directory
		</Badge>
	);
}

function Failed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
	return (
		<div className="rim flex flex-wrap items-center gap-3 rounded-window bg-raised px-5 py-4">
			<StatusMark mark="error" size={18} />
			<p role="alert" className="m-0 flex-1 text-[13px] text-soft-foreground">
				{message(error)}
			</p>
			<Button variant="outline" onClick={onRetry}>
				Try again
			</Button>
		</div>
	);
}

/** One team: its approvals rule and members, with the controls the core says the viewer has. */
function TeamPage({
	id,
	me,
	onStatus,
	onBack,
	onDeleted,
}: {
	id: string;
	me: Me;
	onStatus: (s: string) => void;
	onBack: () => void;
	onDeleted: (t: TeamDetail) => void;
}) {
	const viewer = me.role;
	const [team, setTeam] = useState<TeamDetail | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [renaming, setRenaming] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [adding, setAdding] = useState(false);
	const [removing, setRemoving] = useState<TeamMember | null>(null);
	const [rulesBusy, setRulesBusy] = useState(false);
	const [rulesError, setRulesError] = useState<string | null>(null);
	const title = useRef<HTMLHeadingElement>(null);
	const focusNext = useRef<string | null>(null);
	const focused = useRef(false);

	const load = useCallback(async () => {
		try {
			setTeam(await api.org.team.get(id));
			setError(null);
		} catch (e) {
			setError(e);
		}
	}, [id]);

	useEffect(() => {
		void load();
	}, [load]);

	// The page opens with focus on its name; after a removal, on the next member.
	useEffect(() => {
		if (!team) return;
		if (!focused.current) {
			focused.current = true;
			title.current?.focus();
		}
		const next = focusNext.current;
		if (next) {
			focusNext.current = null;
			document.getElementById(next)?.focus();
		}
	}, [team]);

	const setRule = async (approvals: TeamApprovals) => {
		if (!team || approvals === team.approvals || rulesBusy) return;
		setRulesBusy(true);
		setRulesError(null);
		try {
			setTeam(await api.org.team.update(team.id, { approvals }));
			onStatus(`${approvalsLabel[approvals]} for ${team.name}.`);
		} catch (e) {
			setRulesError(changeError(e));
		} finally {
			setRulesBusy(false);
		}
	};

	const back = (
		<Button
			variant="ghost"
			size="sm"
			className="-ml-2 self-start"
			onClick={onBack}
		>
			<Icon name="arrow-left" size={14} />
			All teams
		</Button>
	);

	if (error)
		return (
			<div className="flex flex-col gap-3">
				{back}
				<Failed error={error} onRetry={load} />
			</div>
		);
	if (!team)
		return (
			<div className="flex flex-col gap-3">
				{back}
				<Skeleton className="h-48 rounded-window" aria-busy="true" />
			</div>
		);

	const editable = canEditNameAndMembers(team);
	const roles = canSetRoles(team);
	const approvers = team.members.filter((m) => m.approver).length;

	return (
		<section aria-labelledby="team-h" className="flex flex-col gap-5">
			{back}
			<div className="flex flex-wrap items-center gap-x-3 gap-y-2">
				<div className="flex min-w-0 flex-1 basis-[220px] flex-col gap-1">
					<h3
						id="team-h"
						ref={title}
						tabIndex={-1}
						className={`${heading} [overflow-wrap:anywhere]`}
					>
						{team.name}
					</h3>
					<span className="flex flex-wrap items-center gap-x-2 text-[12px] text-muted-foreground">
						{team.source === "directory" ? <DirectoryBadge /> : null}
						{team.members.length === 1
							? "1 member"
							: `${team.members.length} members`}
					</span>
				</div>
				<span className="flex items-center gap-1">
					{editable ? (
						<Button
							variant="outline"
							size="sm"
							onClick={() => setRenaming(true)}
						>
							Rename
						</Button>
					) : null}
					{canDelete(viewer, team) ? (
						<Button variant="ghost" size="sm" onClick={() => setDeleting(true)}>
							Delete
						</Button>
					) : null}
				</span>
			</div>

			{team.source === "directory" ? (
				<p className="m-0 rounded-lg bg-hover px-3 py-2.5 text-[12px] text-soft-foreground leading-normal">
					Its name and members come from your directory; change them there. Team
					admins, approvers and who approves are set here.
				</p>
			) : null}

			<fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
				<legend className="mb-2 p-0 font-semibold text-[13.5px]">
					Who approves for its bots
				</legend>
				{roles ? (
					<RadioGroup
						value={team.approvals}
						onValueChange={(v) => void setRule(v as TeamApprovals)}
						disabled={rulesBusy}
						className="rim gap-0.5 rounded-window bg-raised p-1"
					>
						{(
							[
								[
									"any_member",
									"Except the person asking. Marking anyone Approver switches the team to approvers only.",
								],
								["approvers", "Only the people marked Approver below."],
							] as const
						).map(([value, about]) => (
							// biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
							<label
								key={value}
								className="flex cursor-pointer items-start gap-2.5 rounded-[12px] px-3 py-2.5 text-[13px] hover:bg-hover has-data-checked:bg-hover"
							>
								<RadioGroupItem value={value} className="mt-0.5" />
								<span className="flex flex-col gap-0.5">
									<span className="font-semibold">{approvalsLabel[value]}</span>
									<span className="text-[11.5px] text-muted-foreground">
										{about}
									</span>
								</span>
							</label>
						))}
					</RadioGroup>
				) : (
					<p className="m-0 text-[13px] text-soft-foreground">
						{approvalsLabel[team.approvals]}.
					</p>
				)}
				{rulesError ? (
					<p role="alert" className={alert}>
						{rulesError}
					</p>
				) : null}
				{team.approvals === "approvers" && approvers === 0 ? (
					<p className="m-0 rounded-lg bg-hover px-3 py-2.5 text-[12px] text-soft-foreground leading-normal">
						No one is an approver yet, so no one can approve this team's bots'
						requests.
						{roles ? " Turn on Approver for someone below." : ""}
					</p>
				) : null}
			</fieldset>

			<section aria-labelledby="members-h" className="flex flex-col gap-2.5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h4
						id="members-h"
						tabIndex={-1}
						className="m-0 font-semibold text-[13.5px] outline-none"
					>
						Members
					</h4>
					{editable ? (
						<Button variant="outline" size="sm" onClick={() => setAdding(true)}>
							Add people
						</Button>
					) : null}
				</div>
				{team.members.length === 0 ? (
					<p className="rim m-0 rounded-window bg-raised px-4 py-3.5 text-[12.5px] text-muted-foreground">
						No one is in this team yet.
					</p>
				) : (
					<ul className="rim m-0 flex list-none flex-col rounded-window bg-raised p-0">
						{team.members.map((m) => (
							<TeamMemberRow
								key={m.id}
								team={team}
								member={m}
								you={m.id === me.person.id}
								viewer={viewer}
								onChanged={(changed) => {
									onStatus(changed);
									void load();
								}}
								onRemove={() => setRemoving(m)}
							/>
						))}
					</ul>
				)}
			</section>

			{renaming ? (
				<NameDialog
					title={`Rename ${team.name}`}
					submit="Rename"
					initial={team.name}
					onClose={() => setRenaming(false)}
					save={(name) => api.org.team.update(team.id, { name })}
					onSaved={(t) => {
						setRenaming(false);
						setTeam(t);
						onStatus(`Renamed to ${t.name}.`);
					}}
				/>
			) : null}

			{adding ? (
				<AddDialog
					team={team}
					onClose={() => setAdding(false)}
					onAdded={(m) => {
						setAdding(false);
						onStatus(`Added ${m.name} to ${team.name}.`);
						void load();
					}}
				/>
			) : null}

			<Confirm
				open={deleting}
				title={`Delete ${team.name}?`}
				action="Delete team"
				run={() => api.org.team.delete(team.id)}
				fail={deleteError}
				onClose={() => setDeleting(false)}
				onDone={() => {
					setDeleting(false);
					onDeleted(team);
				}}
			>
				Its bots are disabled, and their grants and unanswered approvals go with
				them. Access granted to the team goes too. The people in it stay in the
				organization.
			</Confirm>

			<Confirm
				open={removing !== null}
				title={`Remove ${removing?.name ?? ""} from ${team.name}?`}
				action="Remove"
				run={() =>
					removing
						? api.org.team.removeMember(team.id, removing.id)
						: Promise.resolve()
				}
				fail={(e) => changeError(e, removing?.name)}
				onClose={() => setRemoving(null)}
				onDone={() => {
					if (!removing) return;
					const to = focusAfter(
						team.members.map((x) => x.id),
						removing.id,
					);
					focusNext.current = to ? `team-member-${to}` : "members-h";
					onStatus(`Removed ${removing.name} from ${team.name}.`);
					setRemoving(null);
					void load();
				}}
			>
				Their unanswered approvals for this team's bots are cancelled.
				{removing?.id === me.person.id && losesTeam(viewer)
					? " You'll no longer manage this team."
					: ""}
			</Confirm>
		</section>
	);
}

function TeamMemberRow({
	team,
	member,
	you,
	viewer,
	onChanged,
	onRemove,
}: {
	team: TeamDetail;
	member: TeamMember;
	you: boolean;
	viewer: Role;
	onChanged: (status: string) => void;
	onRemove: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Stepping down as a team admin, waiting on the confirm.
	const [stepping, setStepping] = useState(false);
	// Making an approver on an any-member team, which the core turns approvers-only: waiting on the confirm.
	const [narrowing, setNarrowing] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null);
	const approverSwitch = useRef<HTMLButtonElement>(null);
	const roles = canSetRoles(team);

	const set = async (
		change: { role?: TeamRole; approver?: boolean },
		said: string,
	) => {
		setBusy(true);
		setError(null);
		try {
			await api.org.team.setMember(team.id, member.id, change);
			onChanged(said);
		} catch (e) {
			setError(changeError(e, member.name));
		} finally {
			setBusy(false);
		}
	};

	const makeApprover = (on: boolean) => {
		if (busy) return;
		if (on && team.approvals === "any_member") setNarrowing(true);
		else
			void set(
				{ approver: on },
				on
					? `${member.name} can now approve for ${team.name}'s bots.`
					: `${member.name} is no longer an approver.`,
			);
	};

	const pickRole = (to: TeamRole) => {
		if (to === member.role || busy) return;
		if (you && to === "member" && losesTeam(viewer)) setStepping(true);
		else
			void set(
				{ role: to },
				`${member.name} is now ${teamRoleLabel[to].toLowerCase()}.`,
			);
	};

	const errorId = `team-member-${member.id}-error`;
	return (
		<li id={`team-member-${member.id}`} tabIndex={-1} className={row}>
			<span
				aria-hidden="true"
				className="grid size-8 flex-none place-items-center rounded-full bg-active font-bold text-[12px]"
			>
				{member.name[0]?.toUpperCase()}
			</span>
			<span
				className={`flex min-w-0 flex-1 flex-col gap-0.5 ${roles || canEditNameAndMembers(team) ? "basis-[180px]" : "basis-0"}`}
			>
				<span className="flex flex-wrap items-center gap-x-2">
					<b className="font-semibold text-[13px]">{member.name}</b>
					{you ? (
						<span className="text-[11.5px] text-muted-foreground">You</span>
					) : null}
				</span>
				<span className="text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
					{member.email ?? "No email"}
				</span>
			</span>
			<span className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
				{roles ? (
					<>
						<DropdownMenu>
							<DropdownMenuTrigger
								ref={trigger}
								disabled={busy}
								aria-describedby={error ? errorId : undefined}
								render={
									<Button
										variant="outline"
										size="sm"
										aria-label={`Team role for ${member.name}: ${teamRoleLabel[member.role]}`}
									/>
								}
							>
								{teamRoleLabel[member.role]}
								<ChevronDownIcon aria-hidden="true" />
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="w-64">
								<DropdownMenuGroup>
									<DropdownMenuLabel>
										Team role for {member.name}
									</DropdownMenuLabel>
									<DropdownMenuRadioGroup
										value={member.role}
										onValueChange={(v) => pickRole(v as TeamRole)}
									>
										{(
											[
												[
													"admin",
													"Manages the team, its members and approvers.",
												],
												[
													"member",
													"Uses the team's bots and asks for approval.",
												],
											] as const
										).map(([r, about]) => (
											<DropdownMenuRadioItem
												key={r}
												value={r}
												// closed at once, so a refusal under the row isn't hidden by the menu
												closeOnClick
												className="h-auto items-start py-2"
											>
												<span className="flex flex-col gap-0.5">
													<span className="font-semibold">
														{teamRoleLabel[r]}
													</span>
													<span className="text-[11.5px] text-muted-foreground leading-snug">
														{about}
													</span>
												</span>
											</DropdownMenuRadioItem>
										))}
									</DropdownMenuRadioGroup>
								</DropdownMenuGroup>
							</DropdownMenuContent>
						</DropdownMenu>
						{/* biome-ignore lint/a11y/noLabelWithoutControl: the switch inside is the control */}
						<label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-soft-foreground">
							<Switch
								ref={approverSwitch}
								aria-label={`Approver: ${member.name}`}
								checked={member.approver}
								disabled={busy}
								onCheckedChange={makeApprover}
							/>
							Approver
						</label>
					</>
				) : (
					<span className="px-1 text-[12.5px] text-soft-foreground">
						{teamRoleLabel[member.role]}
						{member.approver ? " · Approver" : ""}
					</span>
				)}
				{canEditNameAndMembers(team) ? (
					<Button
						variant="ghost"
						size="sm"
						aria-label={`Remove ${member.name} from ${team.name}`}
						onClick={onRemove}
					>
						Remove
					</Button>
				) : null}
			</span>
			{error ? (
				<p id={errorId} role="alert" className={alert}>
					{error}
				</p>
			) : null}
			{narrowing ? (
				<AlertDialog
					open
					onOpenChange={(open) => {
						if (!open) setNarrowing(false);
					}}
				>
					<AlertDialogContent className="w-[420px]" finalFocus={approverSwitch}>
						<AlertDialogHeader>
							<AlertDialogTitle>
								Make {member.name} an approver?
							</AlertDialogTitle>
							<AlertDialogDescription>
								Only approvers will approve for {team.name}'s bots.{" "}
								{othersLose(team.members, member.id)}
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Keep it open to all</AlertDialogCancel>
							<AlertDialogAction
								onClick={() => {
									setNarrowing(false);
									void set(
										{ approver: true },
										`${member.name} is an approver. Only approvers approve for ${team.name}'s bots now.`,
									);
								}}
							>
								Only approvers
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			) : null}
			{stepping ? (
				<AlertDialog
					open
					onOpenChange={(open) => {
						if (!open) setStepping(false);
					}}
				>
					<AlertDialogContent className="w-[400px]" finalFocus={trigger}>
						<AlertDialogHeader>
							<AlertDialogTitle>Stop being a team admin?</AlertDialogTitle>
							<AlertDialogDescription>
								You'll no longer manage {team.name}: its name, members, admins
								and approvers. Another team admin or an org admin can make you a
								team admin again.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Stay team admin</AlertDialogCancel>
							<AlertDialogAction
								variant="destructive"
								onClick={() => {
									setStepping(false);
									void set(
										{ role: "member" },
										"You are now a member of the team.",
									);
								}}
							>
								Step down
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			) : null}
		</li>
	);
}

/** A destructive change behind a confirm that says what goes with it. */
function Confirm({
	open,
	title,
	action,
	run,
	fail,
	onClose,
	onDone,
	children,
}: {
	open: boolean;
	title: string;
	action: string;
	run: () => Promise<void>;
	fail: (e: unknown) => string;
	onClose: () => void;
	onDone: () => void;
	children: ReactNode;
}) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	// Set once done: what opened it is gone, so the page places focus instead.
	const done = useRef(false);
	const wasOpen = useRef(open);
	if (open && !wasOpen.current) done.current = false;
	wasOpen.current = open;
	// Kept while the dialog fades out, so its words don't empty mid-animation.
	const shown = useRef({ title, children });
	if (open) shown.current = { title, children };

	const go = async () => {
		if (busy) return;
		setBusy(true);
		try {
			await run();
			setError(null);
			done.current = true;
			onDone();
		} catch (e) {
			setError(fail(e));
		} finally {
			setBusy(false);
		}
	};

	return (
		<AlertDialog
			open={open}
			onOpenChange={(o) => {
				if (!o) {
					setError(null);
					onClose();
				}
			}}
		>
			<AlertDialogContent
				className="w-[420px]"
				finalFocus={() => !done.current}
			>
				<AlertDialogHeader>
					<AlertDialogTitle className="[overflow-wrap:anywhere]">
						{shown.current.title}
					</AlertDialogTitle>
					<AlertDialogDescription>
						{shown.current.children}
					</AlertDialogDescription>
				</AlertDialogHeader>
				{error ? (
					<p role="alert" className="m-0 text-[12.5px] text-danger-foreground">
						{error}
					</p>
				) : null}
				<AlertDialogFooter>
					<AlertDialogCancel>Keep</AlertDialogCancel>
					<AlertDialogAction variant="destructive" disabled={busy} onClick={go}>
						{action}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}

/** Create or rename: one name field, which takes focus when it opens. */
function NameDialog({
	title,
	description,
	submit,
	initial,
	onClose,
	save,
	onSaved,
}: {
	title: string;
	description?: string;
	submit: string;
	initial: string;
	onClose: () => void;
	save: (name: string) => Promise<TeamDetail>;
	onSaved: (t: TeamDetail) => void;
}) {
	const [name, setName] = useState(initial);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const go = async (e: FormEvent) => {
		e.preventDefault();
		if (!name.trim()) {
			setError("Give the team a name of 1 to 64 characters.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			onSaved(await save(name));
		} catch (err) {
			setBusy(false);
			setError(nameError(err, name));
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className="w-[420px]">
				<DialogBody>
					<DialogHeader>
						<DialogTitle className="[overflow-wrap:anywhere]">
							{title}
						</DialogTitle>
						{description ? (
							<DialogDescription>{description}</DialogDescription>
						) : null}
					</DialogHeader>
					<form
						id="team-name-form"
						onSubmit={go}
						className="flex flex-col gap-2"
					>
						<label htmlFor="team-name" className="font-semibold text-[12.5px]">
							Team name
						</label>
						<Input
							id="team-name"
							value={name}
							maxLength={64}
							autoComplete="off"
							aria-invalid={error ? true : undefined}
							aria-describedby={error ? "team-name-error" : undefined}
							onChange={(e) => setName(e.target.value)}
							className="h-10"
						/>
						{error ? (
							<p
								id="team-name-error"
								role="alert"
								className="m-0 text-[12.5px] text-danger-foreground"
							>
								{error}
							</p>
						) : null}
					</form>
					<DialogFooter className="justify-end">
						<Button type="button" variant="outline" onClick={onClose}>
							Cancel
						</Button>
						<Button type="submit" form="team-name-form" disabled={busy}>
							{submit}
						</Button>
					</DialogFooter>
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}

/** Pick someone in the org who isn't in the team yet. */
function AddDialog({
	team,
	onClose,
	onAdded,
}: {
	team: TeamDetail;
	onClose: () => void;
	onAdded: (m: Member) => void;
}) {
	const [query, setQuery] = useState("");
	const [people, setPeople] = useState<Member[] | null>(null);
	// More people than the first page: the list says to search rather than "no one".
	const [more, setMore] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [picked, setPicked] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		let live = true;
		// a short pause, so each keystroke doesn't ask the core
		const t = setTimeout(async () => {
			try {
				const page = await api.org.members(query.trim() || undefined);
				if (!live) return;
				setPeople(page.items);
				setMore(page.next !== null);
				setLoadError(null);
			} catch (e) {
				if (!live) return;
				setPeople([]);
				setMore(false);
				setLoadError(message(e));
			}
		}, 200);
		return () => {
			live = false;
			clearTimeout(t);
		};
	}, [query]);

	const inTeam = new Set(team.members.map((m) => m.id));
	const shown = (people ?? []).filter((p) => !inTeam.has(p.id));

	const go = async (e: FormEvent) => {
		e.preventDefault();
		const who = shown.find((p) => p.id === picked);
		if (!who) {
			setError("Choose who to add.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await api.org.team.addMember(team.id, who.id);
			onAdded(who);
		} catch (err) {
			setBusy(false);
			setError(addError(err, who.name));
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className="w-[440px]">
				<DialogBody>
					<DialogHeader>
						<DialogTitle className="[overflow-wrap:anywhere]">
							Add people to {team.name}
						</DialogTitle>
						<DialogDescription>
							They join as members. You can make them team admins or approvers
							after.
						</DialogDescription>
					</DialogHeader>
					<form
						id="team-add-form"
						onSubmit={go}
						className="flex flex-col gap-2"
					>
						<label
							htmlFor="team-add-search"
							className="font-semibold text-[12.5px]"
						>
							Who
						</label>
						<Input
							id="team-add-search"
							placeholder="Search people"
							autoComplete="off"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							className="h-10"
						/>
						<RadioGroup
							aria-label="Who"
							value={picked}
							onValueChange={(v) => setPicked(String(v))}
							className="max-h-56 gap-0.5 overflow-y-auto rounded-[14px] p-1 shadow-[inset_0_0_0_1px_var(--border-quiet)]"
						>
							{loadError ? (
								<p
									role="alert"
									className="m-0 px-2.5 py-2 text-[12.5px] text-danger-foreground"
								>
									{loadError}
								</p>
							) : people === null ? (
								<p className="m-0 px-2.5 py-2 text-[12.5px] text-muted-foreground">
									Loading…
								</p>
							) : shown.length === 0 && !more ? (
								<p className="m-0 px-2.5 py-2 text-[12.5px] text-muted-foreground">
									No one else matches.
								</p>
							) : null}
							{shown.map((p) => (
								// biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
								<label
									key={p.id}
									className="flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-[13px] hover:bg-hover has-data-checked:bg-hover"
								>
									<RadioGroupItem value={p.id} />
									<span className="flex min-w-0 flex-1 flex-col">
										<span className="truncate">{p.name}</span>
										<span className="truncate text-[11.5px] text-muted-foreground">
											{p.email}
										</span>
									</span>
								</label>
							))}
						</RadioGroup>
						{more ? (
							<p className="m-0 text-[12px] text-muted-foreground">
								Showing the first people only. Search to find more people.
							</p>
						) : null}
						{error ? (
							<p
								role="alert"
								className="m-0 text-[12.5px] text-danger-foreground"
							>
								{error}
							</p>
						) : null}
					</form>
					<DialogFooter className="justify-end">
						<Button type="button" variant="outline" onClick={onClose}>
							Cancel
						</Button>
						<Button type="submit" form="team-add-form" disabled={busy}>
							Add
						</Button>
					</DialogFooter>
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}
