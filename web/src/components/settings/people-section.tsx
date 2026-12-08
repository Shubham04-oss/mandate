import { getRouteApi, useRouter } from "@tanstack/react-router";
import {
	type FormEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { BusyButton, FormField, InlineError } from "#/components/app/form.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { groupHeading, SettingsHeader } from "#/components/settings/parts.tsx";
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
import {
	ApiError,
	api,
	type Invite,
	type Me,
	type Member,
	type Role,
} from "#/lib/api/index.ts";
import { errorText } from "#/lib/errors.ts";
import {
	day,
	focusAfter,
	grantableRoles,
	invitable,
	inviteActionError,
	inviteError,
	lowers,
	manages,
	removable,
	removeError,
	roleAbout,
	roleChoices,
	roleError,
	roleLabel,
	selfLoss,
} from "#/lib/people.ts";

const appRoute = getRouteApi("/_app");

const rowId = (kind: "person" | "invite", id: string) => `${kind}-${id}`;

/** Settings › People, for the signed-in member. */
export function PeopleSection() {
	const { me } = appRoute.useLoaderData();
	const router = useRouter();
	// A change to the viewer's own role reloads who they are, so the rest of the app follows.
	return <People me={me} onSelfChanged={() => void router.invalidate()} />;
}

/** The members list, invite dialog and pending invites; separate from the route for its tests. */
export function People({
	me,
	onSelfChanged,
}: {
	me: Me;
	onSelfChanged?: () => void;
}) {
	const viewer = me.role;
	const admin = manages(viewer);
	const [members, setMembers] = useState<Member[] | null>(null);
	const [next, setNext] = useState<string | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [more, setMore] = useState(false);
	const [moreError, setMoreError] = useState<string | null>(null);
	const [invites, setInvites] = useState<Invite[] | null>(null);
	const [invitesError, setInvitesError] = useState<unknown>(null);
	const [inviting, setInviting] = useState(false);
	const [removing, setRemoving] = useState<Member | null>(null);
	// Read out after a change that has no other visible place to say so.
	const [status, setStatus] = useState("");
	// The row (or heading) to focus once a removal has re-rendered the list.
	const focusNext = useRef<string | null>(null);

	const loadMembers = useCallback(async () => {
		try {
			const page = await api.org.members();
			setMembers(page.items);
			setNext(page.next);
			setError(null);
		} catch (e) {
			setError(e);
		}
	}, []);

	const loadInvites = useCallback(async () => {
		if (!admin) return;
		try {
			setInvites((await api.org.invites.list()).items);
			setInvitesError(null);
		} catch (e) {
			setInvitesError(e);
		}
	}, [admin]);

	useEffect(() => {
		void loadMembers();
		void loadInvites();
	}, [loadMembers, loadInvites]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: runs after each list change
	useEffect(() => {
		const id = focusNext.current;
		if (!id) return;
		focusNext.current = null;
		document.getElementById(id)?.focus();
	}, [members, invites]);

	const showMore = async () => {
		if (!next || more) return;
		setMore(true);
		setMoreError(null);
		try {
			const page = await api.org.members(undefined, next);
			setMembers((m) => [...(m ?? []), ...page.items]);
			setNext(page.next);
		} catch (e) {
			setMoreError(errorText(e));
		} finally {
			setMore(false);
		}
	};

	const changed = (m: Member) => {
		setMembers(
			(all) => all?.map((x) => (x.id === m.id ? { ...x, ...m } : x)) ?? null,
		);
		setStatus(`${m.name} is now ${roleLabel[m.role].toLowerCase()}.`);
		if (m.id === me.person.id) onSelfChanged?.();
	};

	const removed = (m: Member) => {
		const ids = (members ?? []).map((x) => x.id);
		const to = focusAfter(ids, m.id);
		focusNext.current = to ? rowId("person", to) : "people-h";
		setMembers((all) => all?.filter((x) => x.id !== m.id) ?? null);
		setStatus(`${m.name} was removed.`);
	};

	const revoked = (i: Invite) => {
		const ids = (invites ?? []).map((x) => x.id);
		const to = focusAfter(ids, i.id);
		focusNext.current = to ? rowId("invite", to) : "invites-h";
		setInvites((all) => all?.filter((x) => x.id !== i.id) ?? null);
		setStatus(`The invitation to ${i.email} was revoked.`);
	};

	// A 403 here means the viewer is no longer an admin; the section then has nothing to show.
	const invitesHidden =
		!admin || (invitesError instanceof ApiError && invitesError.status === 403);

	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow={me.org.name} title="People">
				{admin
					? `Everyone in ${me.org.name}. Invite people, choose what each may do, and see who is still to join.`
					: `Everyone in ${me.org.name}. Owners and admins invite people and change roles.`}
			</SettingsHeader>

			<output className="sr-only">{status}</output>

			<section aria-labelledby="people-h" className="flex flex-col gap-2.5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3 id="people-h" tabIndex={-1} className={groupHeading}>
						Members
					</h3>
					{admin ? (
						<Button onClick={() => setInviting(true)}>Invite people</Button>
					) : null}
				</div>
				{error ? (
					<Failed error={error} onRetry={loadMembers} />
				) : !members ? (
					<Loading />
				) : (
					<>
						<ul className="rim m-0 flex list-none flex-col rounded-card p-0">
							{members.map((m) => (
								<MemberRow
									key={m.id}
									member={m}
									viewer={viewer}
									you={m.id === me.person.id}
									onChanged={changed}
									onRemove={() => setRemoving(m)}
								/>
							))}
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

			{/* after the members, so the invites never sit where the members are about to land */}
			{invitesHidden || (!members && !error) ? null : (
				<section aria-labelledby="invites-h" className="flex flex-col gap-2.5">
					<h3 id="invites-h" tabIndex={-1} className={groupHeading}>
						Pending invites
					</h3>
					{invitesError ? (
						<Failed error={invitesError} onRetry={loadInvites} />
					) : !invites ? (
						<Skeleton className="h-20 rounded-card" aria-busy="true" />
					) : invites.length === 0 ? (
						<p className="rim m-0 rounded-card px-5 py-3.5 text-muted-foreground text-ui">
							No one is waiting to join.
						</p>
					) : (
						<ul className="rim m-0 flex list-none flex-col rounded-card p-0">
							{invites.map((i) => (
								<InviteRow
									key={i.id}
									invite={i}
									viewer={viewer}
									onResent={(sent) => {
										setInvites(
											(all) =>
												all?.map((x) => (x.id === sent.id ? sent : x)) ?? null,
										);
										setStatus(`Sent the invitation to ${sent.email} again.`);
									}}
									onRevoked={() => revoked(i)}
								/>
							))}
						</ul>
					)}
				</section>
			)}

			{inviting ? (
				<InviteDialog
					viewer={viewer}
					onClose={() => setInviting(false)}
					onSent={(i) => {
						setInviting(false);
						setInvites((all) => [
							i,
							...(all ?? []).filter((x) => x.id !== i.id),
						]);
						setStatus(`Invited ${i.email}.`);
					}}
				/>
			) : null}

			<RemoveDialog
				member={removing}
				onClose={() => setRemoving(null)}
				onRemoved={(m) => {
					setRemoving(null);
					removed(m);
				}}
			/>
		</div>
	);
}

/** Six rows at a loaded row's height, so the list doesn't jump when it arrives. */
function Loading() {
	return (
		<ul
			aria-busy="true"
			className="rim m-0 flex list-none flex-col rounded-card p-0"
		>
			{[0, 1, 2, 3, 4, 5].map((i) => (
				<li
					key={i}
					className="flex h-[60px] items-center gap-3 border-border border-t-[0.5px] px-5 first:border-t-0"
				>
					<Skeleton className="size-8 rounded-full" />
					<div className="flex flex-col gap-1.5">
						<Skeleton className="h-3.5 w-32" />
						<Skeleton className="h-3 w-48" />
					</div>
				</li>
			))}
		</ul>
	);
}

function Failed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
	return (
		<div className="rim flex flex-wrap items-center gap-3 rounded-card px-5 py-4">
			<StatusMark mark="error" size={18} />
			<p role="alert" className="m-0 flex-1 text-soft-foreground text-ui">
				{errorText(error)}
			</p>
			<Button variant="outline" onClick={onRetry}>
				Try again
			</Button>
		</div>
	);
}

const row =
	"flex flex-wrap items-center gap-x-3 gap-y-2 border-border border-t-[0.5px] px-5 py-3 outline-none first:border-t-0 focus-visible:ring-3 focus-visible:ring-ring/50";

/** The trailing Remove or Revoke, the same width on every row. */
const actionSlot = "flex w-[76px] flex-none justify-end";

function Initial({ name }: { name: string }) {
	return (
		<span
			aria-hidden="true"
			className="grid size-8 flex-none place-items-center rounded-full bg-selected font-label text-foreground text-meta shadow-ring"
		>
			{name[0]?.toUpperCase()}
		</span>
	);
}

function MemberRow({
	member,
	viewer,
	you,
	onChanged,
	onRemove,
}: {
	member: Member;
	viewer: Role;
	you: boolean;
	onChanged: (m: Member) => void;
	onRemove: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// The lower role you picked for yourself, waiting on the confirm.
	const [lowering, setLowering] = useState<Role | null>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const choices = roleChoices(viewer, member);

	const pick = (to: Role) => {
		if (to === member.role || busy) return;
		if (you && lowers(member.role, to)) setLowering(to);
		else void setRole(to);
	};

	const setRole = async (to: Role) => {
		setBusy(true);
		setError(null);
		try {
			onChanged(await api.org.setRole(member.id, to));
		} catch (e) {
			setError(roleError(e, member, to));
		} finally {
			setBusy(false);
		}
	};

	const errorId = `${rowId("person", member.id)}-error`;
	return (
		<li id={rowId("person", member.id)} tabIndex={-1} className={row}>
			<Initial name={member.name} />
			{/* A read-only role stays on the name's line; controls wrap under it on a phone. */}
			<span
				className={`flex min-w-0 flex-1 flex-col gap-0.5 ${choices || removable(viewer, member) ? "basis-[200px]" : "basis-0"}`}
			>
				<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
					<b className="font-label text-foreground text-ui">{member.name}</b>
					{you ? (
						<span className="text-meta text-muted-foreground">You</span>
					) : null}
					{member.directory ? (
						<Badge variant="outline">
							<Icon name="building" strokeWidth={1.8} />
							Managed by your directory
						</Badge>
					) : null}
				</span>
				<span className="text-meta text-muted-foreground tabular-nums [overflow-wrap:anywhere]">
					{member.email ?? "No email"}
					{member.joined_at ? ` · Joined ${day(member.joined_at)}` : ""}
				</span>
			</span>
			<span className="ml-auto flex items-center gap-1">
				{choices ? (
					<DropdownMenu>
						<DropdownMenuTrigger
							ref={trigger}
							disabled={busy}
							aria-describedby={error ? errorId : undefined}
							render={
								<Button
									variant="outline"
									size="sm"
									aria-label={`Role for ${member.name}: ${roleLabel[member.role]}`}
								/>
							}
						>
							{roleLabel[member.role]}
							<Icon name="chevron-down" aria-hidden="true" />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-72">
							<DropdownMenuGroup>
								<DropdownMenuLabel>Role for {member.name}</DropdownMenuLabel>
								<DropdownMenuRadioGroup
									value={member.role}
									onValueChange={(v) => pick(v as Role)}
								>
									{choices.map((r) => (
										<DropdownMenuRadioItem
											key={r}
											value={r}
											// closed at once, so a refusal under the row isn't hidden by the menu
											closeOnClick
											className="h-auto items-start py-2"
										>
											<span className="flex flex-col gap-0.5">
												<span className="font-label text-foreground">
													{roleLabel[r]}
												</span>
												<span className="text-meta text-muted-foreground">
													{roleAbout[r]}
												</span>
											</span>
										</DropdownMenuRadioItem>
									))}
								</DropdownMenuRadioGroup>
							</DropdownMenuGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				) : (
					<span className="px-1 text-soft-foreground text-ui">
						{roleLabel[member.role]}
					</span>
				)}
				{/* a fixed slot, so the role menus line up whether or not a row can be removed */}
				{manages(viewer) ? (
					<span className={actionSlot}>
						{removable(viewer, member) ? (
							<Button
								variant="ghost"
								size="sm"
								aria-label={`Remove ${member.name}`}
								onClick={onRemove}
							>
								Remove
							</Button>
						) : null}
					</span>
				) : null}
			</span>
			{lowering ? (
				<AlertDialog
					open
					onOpenChange={(open) => {
						if (!open) setLowering(null);
					}}
				>
					<AlertDialogContent className="w-[400px]" finalFocus={trigger}>
						<AlertDialogHeader>
							<AlertDialogTitle>
								Make yourself {roleLabel[lowering].toLowerCase()}?
							</AlertDialogTitle>
							<AlertDialogDescription>
								{selfLoss(member.role, lowering)}
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Keep my role</AlertDialogCancel>
							<AlertDialogAction
								variant="destructive"
								onClick={() => {
									const to = lowering;
									setLowering(null);
									void setRole(to);
								}}
							>
								Make me {roleLabel[lowering].toLowerCase()}
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			) : null}
			{error ? (
				<p
					id={errorId}
					role="alert"
					className="m-0 basis-full text-danger-text text-ui"
				>
					{error}
				</p>
			) : null}
		</li>
	);
}

function InviteRow({
	invite,
	viewer,
	onResent,
	onRevoked,
}: {
	invite: Invite;
	viewer: Role;
	onResent: (i: Invite) => void;
	onRevoked: () => void;
}) {
	const [busy, setBusy] = useState<"resend" | "revoke" | null>(null);
	const [error, setError] = useState<string | null>(null);

	const act = async (action: "resend" | "revoke") => {
		if (busy) return;
		setBusy(action);
		setError(null);
		try {
			if (action === "resend")
				onResent(await api.org.invites.resend(invite.id));
			else {
				await api.org.invites.revoke(invite.id);
				onRevoked();
			}
		} catch (e) {
			setError(inviteActionError(e, action, invite));
		} finally {
			setBusy(null);
		}
	};

	return (
		<li id={rowId("invite", invite.id)} tabIndex={-1} className={row}>
			<span
				aria-hidden="true"
				className="grid size-8 flex-none place-items-center rounded-full bg-selected text-muted-foreground shadow-ring"
			>
				<Icon name="mail" size={14} strokeWidth={1.8} />
			</span>
			<span className="flex min-w-0 flex-1 basis-[200px] flex-col gap-0.5">
				<b className="font-label text-foreground text-ui [overflow-wrap:anywhere]">
					{invite.email}
				</b>
				<span className="text-meta text-muted-foreground tabular-nums">
					{roleLabel[invite.role]} · invited
					{invite.inviter ? ` by ${invite.inviter.name}` : ""} on{" "}
					{day(invite.created_at)}
				</span>
			</span>
			{invitable(viewer, invite) ? (
				<span className="ml-auto flex items-center gap-1">
					<Button
						variant="outline"
						size="sm"
						disabled={busy !== null}
						aria-label={`Resend the invitation to ${invite.email}`}
						onClick={() => act("resend")}
					>
						Resend
					</Button>
					<span className={actionSlot}>
						<Button
							variant="ghost"
							size="sm"
							disabled={busy !== null}
							aria-label={`Revoke the invitation to ${invite.email}`}
							onClick={() => act("revoke")}
						>
							Revoke
						</Button>
					</span>
				</span>
			) : null}
			{error ? (
				<p role="alert" className="m-0 basis-full text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</li>
	);
}

/** Email and role; the email field takes focus when it opens, and focus returns to Invite people. */
function InviteDialog({
	viewer,
	onClose,
	onSent,
}: {
	viewer: Role;
	onClose: () => void;
	onSent: (i: Invite) => void;
}) {
	const roles = grantableRoles(viewer);
	const emailRef = useRef<HTMLInputElement>(null);
	const [email, setEmail] = useState("");
	const [role, setRole] = useState<Role>("member");
	// An error about the address shows under it and takes focus there; a rate limit isn't its fault.
	const [emailError, setEmailError] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		const to = email.trim();
		setEmailError(null);
		setError(null);
		if (!to) {
			setEmailError("Enter their email address.");
			emailRef.current?.focus();
			return;
		}
		setBusy(true);
		try {
			onSent(await api.org.invites.send(to, role));
		} catch (err) {
			setBusy(false);
			if (
				err instanceof ApiError &&
				(err.status === 409 || err.code === "invalid_input")
			) {
				setEmailError(inviteError(err, to, role));
				emailRef.current?.focus();
			} else setError(inviteError(err, to, role));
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
						<DialogTitle>Invite people</DialogTitle>
						<DialogDescription>
							They get an email with a link to join. It works for 7 days.
						</DialogDescription>
					</DialogHeader>
					<form
						id="invite-form"
						onSubmit={submit}
						className="flex flex-col gap-5"
					>
						<FormField id="invite-email" label="Email" error={emailError}>
							{(control) => (
								<Input
									{...control}
									ref={emailRef}
									type="email"
									autoComplete="off"
									placeholder="name@company.com"
									value={email}
									onChange={(e) => setEmail(e.target.value)}
									className="h-10"
								/>
							)}
						</FormField>
						<FormField id="invite-role" label="Role" group>
							{(control) => (
								<RadioGroup
									{...control}
									value={role}
									onValueChange={(v) => setRole(v as Role)}
									className="gap-0.5 rounded-row p-1 shadow-ring"
								>
									{roles.map((r) => (
										// biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
										<label
											key={r}
											className="flex cursor-pointer items-start gap-2.5 rounded-item px-2.5 py-2 text-ui transition-[background-color] duration-140 ease-finish hover:bg-state-hover has-data-checked:bg-state-selected"
										>
											<RadioGroupItem value={r} className="mt-0.5" />
											<span className="flex flex-col gap-0.5">
												<span className="font-label text-foreground">
													{roleLabel[r]}
												</span>
												<span className="text-meta text-muted-foreground">
													{roleAbout[r]}
												</span>
											</span>
										</label>
									))}
								</RadioGroup>
							)}
						</FormField>
						<InlineError id="invite-error">{error}</InlineError>
					</form>
					<DialogFooter className="justify-end">
						<Button type="button" variant="outline" onClick={onClose}>
							Cancel
						</Button>
						<BusyButton
							type="submit"
							form="invite-form"
							busy={busy}
							saving="Sending…"
						>
							Send invite
						</BusyButton>
					</DialogFooter>
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}

/** Says what leaves with them, so no one removes a person thinking it's only a seat. */
function RemoveDialog({
	member,
	onClose,
	onRemoved,
}: {
	member: Member | null;
	onClose: () => void;
	onRemoved: (m: Member) => void;
}) {
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	// Set once removed: the row and its Remove button are gone, so the page places focus instead.
	const done = useRef(false);
	// Kept while the dialog fades out, so its words don't empty mid-animation.
	const shown = useRef(member);
	if (member && member !== shown.current) {
		shown.current = member;
		done.current = false;
	}
	const m = shown.current;

	const remove = async () => {
		if (!member || busy) return;
		setBusy(true);
		try {
			await api.org.remove(member.id);
			setError(null);
			done.current = true;
			onRemoved(member);
		} catch (e) {
			setError(removeError(e, member));
		} finally {
			setBusy(false);
		}
	};

	return (
		<AlertDialog
			open={member !== null}
			onOpenChange={(open) => {
				if (!open) {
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
					<AlertDialogTitle>Remove {m?.name}?</AlertDialogTitle>
					<AlertDialogDescription>
						They leave the organization at once. Everything that acted for them
						goes with them:
					</AlertDialogDescription>
				</AlertDialogHeader>
				<ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-soft-foreground text-ui marker:text-muted-foreground">
					<li>the tools they were allowed to use</li>
					<li>the approvals they asked for or were asked to give</li>
					<li>their Slack and other channel links</li>
					<li>their schedules</li>
					<li>what their agent remembers</li>
				</ul>
				<p className="m-0 text-meta text-muted-foreground">
					To bring them back, invite them again.
				</p>
				{error ? (
					<p role="alert" className="m-0 text-danger-text text-ui">
						{error}
					</p>
				) : null}
				<AlertDialogFooter>
					<AlertDialogCancel>Keep</AlertDialogCancel>
					<AlertDialogAction
						variant="destructive"
						disabled={busy}
						onClick={remove}
					>
						Remove
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	);
}
