import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { getRouteApi } from "@tanstack/react-router";
import {
	type FormEvent,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import { AgentAvatar, avatarName } from "#/components/agent/agent-avatar.tsx";
import { BusyButton, FormField, InlineError } from "#/components/app/form.tsx";
import {
	SettingRow,
	SettingsCard,
	SettingsGroup,
	SettingsHeader,
	Toggle,
} from "#/components/settings/parts.tsx";
import { useSettings } from "#/components/settings/use-settings.ts";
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
import { Input } from "#/components/ui/input.tsx";
import { MAX_AGENT_NAME, ownAgent, renameError } from "#/lib/agent-name.ts";
import {
	type Agent,
	ApiError,
	api,
	type Memory,
	type Schedule,
} from "#/lib/api/index.ts";
import { AVATARS, type AvatarId, avatarFor } from "#/lib/avatars.ts";
import { errorText, waitFor } from "#/lib/errors.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";
import { runModeLabel, whenText } from "#/lib/schedules.ts";

const appRoute = getRouteApi("/_app");

/** Your agent's own settings: who may ask you through it, what it remembers, and what it runs. */
export function AgentSection() {
	const { me, agents } = appRoute.useLoaderData();
	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow="You" title="Your agent">
				What your agent keeps about you and does on its own.{" "}
				{me.is_admin
					? "As an admin, you also see and can change everyone's schedules in the org."
					: "Changes here are yours alone."}
			</SettingsHeader>
			<AgentName viewer={me.person.id} seed={agents} />
			<AskMe />
			<Remembers />
			<Schedules viewer={me.person.id} />
		</div>
	);
}

/**
 * Your agent's name, "Atlas" until you give it one, and the character it's drawn as; the core
 * decides who may change either. `seed` is the app's loaded agents, so the page opens filled in.
 */
export function AgentName({
	viewer,
	seed = [],
}: {
	viewer: string;
	seed?: Agent[];
}) {
	const [seeded] = useState(() => ownAgent(seed, viewer));
	// undefined while loading, null when there's no agent of yours to name
	const [agent, setAgent] = useState<Agent | null | undefined>(seeded);
	const [name, setName] = useState(seeded?.name ?? "");
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState("");
	const [busy, setBusy] = useState(false);
	// bumped by Try again, to ask for the agents once more
	const [tries, setTries] = useState(0);
	useEffect(() => {
		// asked only when the app's load didn't bring it, so a typed name isn't overwritten
		if (seeded) return;
		void tries;
		api.agents().then(
			(r) => {
				const own = ownAgent(r.items, viewer) ?? null;
				setAgent(own);
				setName(own?.name ?? "");
			},
			() => setAgent(null),
		);
	}, [viewer, seeded, tries]);
	// Save waits for a change, so it never sends the name already saved
	const unchanged = name.trim() === agent?.name;
	const save = async (e: FormEvent) => {
		e.preventDefault();
		if (!agent || busy || unchanged) return;
		setSaved("");
		setBusy(true);
		setError(null);
		try {
			const renamed = await api.agent.rename(agent.id, name);
			setAgent(renamed);
			setName(renamed.name);
			setSaved(`Saved. Your agent is called ${renamed.name}.`);
		} catch (err) {
			setError(renameError(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<SettingsGroup id="name-h" title="Name and look">
			<SettingsCard>
				{agent === undefined ? (
					<Quiet>Loading…</Quiet>
				) : agent === null ? (
					<li className="flex flex-wrap items-center gap-3 px-5 py-3.5">
						<Quiet>Your agent couldn't be loaded.</Quiet>
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								setAgent(undefined);
								setTries((n) => n + 1);
							}}
						>
							Try again
						</Button>
					</li>
				) : (
					<li className="px-5 py-3.5">
						<form onSubmit={save} className="flex flex-col gap-2">
							<FormField
								id="agent-name"
								label="Name"
								hint="What you and your teammates call your agent."
								error={error}
							>
								{(control) => (
									<div className="flex gap-2">
										<Input
											{...control}
											value={name}
											maxLength={MAX_AGENT_NAME}
											autoComplete="off"
											onChange={(e) => {
												setName(e.target.value);
												setSaved("");
											}}
											className="h-10"
										/>
										<Button
											type="submit"
											disabled={busy || unchanged}
											// stays focusable, so focus isn't lost when a save makes it unchanged again
											focusableWhenDisabled
											className="h-10 aria-disabled:cursor-default aria-disabled:opacity-50"
										>
											{busy ? "Saving…" : "Save"}
										</Button>
									</div>
								)}
							</FormField>
							<output className="text-meta text-muted-foreground">
								{saved}
							</output>
						</form>
					</li>
				)}
				{agent ? <AgentCharacter agent={agent} onSaved={setAgent} /> : null}
			</SettingsCard>
		</SettingsGroup>
	);
}

/** Why an agent's character wasn't changed. */
function avatarError(e: unknown): string {
	if (!(e instanceof ApiError)) return errorText(e);
	if (e.code === "invalid_input") return "Pick one of the characters shown.";
	if (e.status === 403)
		return "Only its owner, or an org owner or admin, can change this agent's character.";
	if (e.status === 404) return "This agent no longer exists.";
	if (e.status === 429)
		return `Too many changes. Try again ${waitFor(e.retryAfter)}.`;
	return errorText(e);
}

/** The character your agent is drawn as, one of 30: two rows of the name's card. */
export function AgentCharacter({
	agent,
	onSaved,
}: {
	agent: Agent;
	onSaved: (agent: Agent) => void;
}) {
	const [pick, setPick] = useState<AvatarId>(() => avatarFor(agent));
	// the 30 characters stay folded until asked for, so memory and schedules aren't pushed down
	const [open, setOpen] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState("");
	const [busy, setBusy] = useState(false);
	const change = useRef<HTMLButtonElement>(null);
	const picker = useRef<HTMLLIElement>(null);
	const wasOpen = useRef(false);
	// focus follows the fold: into the checked character on Change, back to Change on Save or Cancel
	useEffect(() => {
		if (open)
			picker.current
				?.querySelector<HTMLElement>("[role=radio][aria-checked=true]")
				?.focus();
		else if (wasOpen.current) change.current?.focus();
		wasOpen.current = open;
	}, [open]);
	const save = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		setSaved("");
		setBusy(true);
		setError(null);
		try {
			const updated = await api.agent.setAvatar(agent.id, pick);
			onSaved(updated);
			setSaved(`Saved. ${updated.name} is drawn as ${avatarName(pick)}.`);
			setOpen(false);
		} catch (err) {
			setError(avatarError(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<>
			{/* hidden, not removed, while the picker is open, so its live region keeps announcing */}
			<li
				className={
					open
						? "hidden"
						: "flex items-center gap-3 border-border border-t-[0.5px] px-5 py-3"
				}
			>
				<AgentAvatar
					character={avatarFor(agent)}
					size={40}
					className="flex-none"
				/>
				<span className="flex min-w-0 flex-1 flex-col">
					<span className="text-foreground">
						{avatarName(avatarFor(agent))}
					</span>
					<output className="text-meta text-muted-foreground empty:hidden">
						{saved}
					</output>
				</span>
				<Button
					ref={change}
					size="sm"
					variant="outline"
					onClick={() => {
						setSaved("");
						setOpen(true);
					}}
				>
					Change
				</Button>
			</li>
			<li
				ref={picker}
				className={
					open ? "border-border border-t-[0.5px] px-5 py-3.5" : "hidden"
				}
			>
				<form onSubmit={save} className="flex flex-col gap-3">
					<FormField
						id="agent-character"
						label="How your agent looks"
						hint="It floats when idle, gets busy while it works and sleeps while paused."
						error={error}
						group
					>
						{(control) => (
							<RadioGroup
								{...control}
								value={pick}
								onValueChange={(value) => {
									const next = AVATARS.find((a) => a === value);
									if (!next) return;
									setPick(next);
									setSaved("");
								}}
								className="grid grid-cols-[repeat(auto-fill,minmax(52px,1fr))] gap-1.5"
							>
								{AVATARS.map((id) => (
									<Radio.Root
										key={id}
										value={id}
										// named once: a title equal to the label is read again as its description
										aria-label={avatarName(id)}
										className="grid aspect-square place-items-center rounded-card outline-none transition-[box-shadow,background-color] duration-140 ease-finish g2 hover:bg-state-hover focus-visible:ring-3 focus-visible:ring-ring/50 data-checked:bg-glass-on data-checked:shadow-[inset_0_0_0_0.5px_var(--hair-strong)]"
									>
										<AgentAvatar character={id} size={40} />
									</Radio.Root>
								))}
							</RadioGroup>
						)}
					</FormField>
					<div className="flex items-center gap-3">
						<BusyButton
							type="submit"
							busy={busy}
							saving="Saving…"
							className="h-10"
						>
							Save
						</BusyButton>
						<Button
							variant="ghost"
							className="h-10"
							onClick={() => {
								setPick(avatarFor(agent));
								setError(null);
								setOpen(false);
							}}
						>
							Cancel
						</Button>
					</div>
				</form>
			</li>
		</>
	);
}

function AskMe() {
	const { values, error, change } = useSettings("member");
	const on = values?.["ask_member.accept"] !== "off";
	return (
		<SettingsGroup id="ask-h" title="Teammates">
			<SettingsCard>
				<SettingRow
					title="Teammates can ask me"
					description="Their agents may send you questions, which wait in Requests until you answer, decline or hand them to your agent."
					control={
						<Toggle
							aria-label="Teammates can ask me"
							checked={on}
							disabled={values === null}
							onCheckedChange={(next) =>
								void change("ask_member.accept", next ? "on" : "off")
							}
						/>
					}
					note={error ?? undefined}
				/>
			</SettingsCard>
		</SettingsGroup>
	);
}

/** Loaded rows, or why there are none: not set up on this workspace, or a failed load. */
type Load<T> = { rows: T[] } | { off: true } | { failed: true } | null;

/** How long a Forget waits for Undo before the core hears of it. */
export const UNDO_MS = 5000;

/** How long the core keeps a retired memory that can be restored. */
const RESTORE_DAYS = 30;

const retiredWhy: Record<NonNullable<Memory["retired_reason"]>, string> = {
	retired: "No longer needed",
	superseded: "Replaced by a newer memory",
	merged: "Merged into another memory",
};

/** "Replaced by a newer memory · 24 days left to restore", from when it was retired. */
export function retiredText(m: Memory, now = Date.now()): string {
	const gone = Math.floor((now - Date.parse(m.retired_at ?? "")) / 86_400_000);
	const left = Math.max(0, RESTORE_DAYS - (Number.isNaN(gone) ? 0 : gone));
	const why = m.retired_reason ? retiredWhy[m.retired_reason] : "Set aside";
	const when =
		left === 0
			? "Last day to restore"
			: `${left} ${left === 1 ? "day" : "days"} left to restore`;
	return `${why} · ${when}`;
}

function Remembers() {
	const timeFormat = usePref(clock);
	const [load, setLoad] = useState<Load<Memory>>(null);
	const [problem, setProblem] = useState<string | null>(null);
	// the memory being forgotten: every Forget waits for the core, as schedules' buttons do
	const [forgetting, setForgetting] = useState<string | null>(null);
	// a Forget waiting out its Undo; the core hears of it only once the time is up
	const [held, setHeld] = useState<string | null>(null);
	const waiting = useRef<{
		id: string;
		timer: ReturnType<typeof setTimeout>;
	} | null>(null);
	const [restoring, setRestoring] = useState<string | null>(null);
	// the retired memory to confirm stays set while the dialog closes, so its title doesn't empty mid-fade
	const [dropping, setDropping] = useState<Memory | null>(null);
	const [confirming, setConfirming] = useState(false);
	useEffect(() => {
		api.memory.list().then(
			(r) => setLoad({ rows: r.memories }),
			// the core mounts memory only where it's set up
			(e) =>
				setLoad(
					e instanceof ApiError && e.status === 404
						? { off: true }
						: { failed: true },
				),
		);
	}, []);
	// Settings closing before the time is up still forgets, and says so if that fails
	useEffect(
		() => () => {
			const w = waiting.current;
			if (!w) return;
			clearTimeout(w.timer);
			api.memory.forget(w.id).catch((e) => toast(errorText(e)));
		},
		[],
	);
	const send = async (id: string) => {
		setForgetting(id);
		setProblem(null);
		try {
			await api.memory.forget(id);
			setLoad((l) =>
				l && "rows" in l ? { rows: l.rows.filter((x) => x.id !== id) } : l,
			);
			// its row is going, so focus on it goes to the list's heading rather than the page
			if (document.activeElement?.getAttribute("data-memory") === id)
				document.getElementById("memory-h")?.focus();
		} catch (e) {
			setProblem(errorText(e));
		} finally {
			setForgetting(null);
		}
	};
	// the waiting one goes to the core now: its time is up, or another Forget came first
	const flush = () => {
		const w = waiting.current;
		if (!w) return;
		clearTimeout(w.timer);
		waiting.current = null;
		setHeld(null);
		void send(w.id);
	};
	const forget = (m: Memory) => {
		if (forgetting) return;
		flush();
		setProblem(null);
		waiting.current = { id: m.id, timer: setTimeout(flush, UNDO_MS) };
		setHeld(m.id);
	};
	const undo = () => {
		if (waiting.current) clearTimeout(waiting.current.timer);
		waiting.current = null;
		setHeld(null);
	};
	const restore = async (m: Memory) => {
		setRestoring(m.id);
		setProblem(null);
		try {
			await api.memory.restore(m.id);
			setLoad((l) =>
				l && "rows" in l
					? {
							rows: l.rows.map((x) =>
								x.id === m.id
									? {
											...x,
											state: "live",
											retired_at: undefined,
											retired_reason: undefined,
										}
									: x,
							),
						}
					: l,
			);
			toast("Restored. Your agent will use it again.");
			// its row moved up into the list, so focus follows it there
			document.getElementById("memory-h")?.focus();
		} catch (e) {
			if (e instanceof ApiError && e.status === 404) {
				setLoad((l) =>
					l && "rows" in l ? { rows: l.rows.filter((x) => x.id !== m.id) } : l,
				);
				setProblem("That memory is past 30 days and can't be restored.");
				document.getElementById("memory-h")?.focus();
			} else setProblem(errorText(e));
		} finally {
			setRestoring(null);
		}
	};
	const rows = load && "rows" in load ? load.rows : [];
	const live = rows.filter((m) => m.state !== "retired");
	const retired = rows.filter((m) => m.state === "retired");
	return (
		<>
			<SettingsGroup id="memory-h" title="What it remembers">
				<SettingsCard>
					<Learning />
					{load === null ? (
						<Quiet>Loading…</Quiet>
					) : "off" in load ? (
						<Quiet>Memory isn't set up on this workspace yet.</Quiet>
					) : "failed" in load ? (
						<Quiet>What your agent remembers couldn't be loaded.</Quiet>
					) : live.length === 0 ? (
						<Quiet>
							Nothing yet. When you tell your agent to remember something, it
							shows here.
						</Quiet>
					) : (
						live.map((m) => (
							<SettingRow
								key={m.id}
								title={
									<span
										className={
											held === m.id
												? "font-normal text-muted-foreground line-through"
												: "font-normal"
										}
									>
										{m.text}
									</span>
								}
								description={
									// each row is its own live region, so "Forgotten" is said of this memory only
									<output>
										{held === m.id
											? "Forgotten. Undo keeps it."
											: `${m.source === "learned" ? "Learned" : "Saved"} ${formatWhen(m.saved_at, timeFormat)}`}
									</output>
								}
								control={
									// one button for Forget and Undo, so focus stays on it
									<BusyButton
										size="sm"
										variant="outline"
										data-memory={m.id}
										busy={forgetting !== null && held !== m.id}
										saving={forgetting === m.id ? "Forgetting…" : undefined}
										onClick={() => (held === m.id ? undo() : forget(m))}
										// every row's button says which memory it acts on
										aria-label={`${forgetting === m.id ? "Forgetting" : held === m.id ? "Undo forgetting" : "Forget"} "${m.text}"`}
									>
										{held === m.id ? "Undo" : "Forget"}
									</BusyButton>
								}
							/>
						))
					)}
				</SettingsCard>
				<InlineError>{problem}</InlineError>
				<AlertDialog open={confirming} onOpenChange={setConfirming}>
					<AlertDialogContent className="w-[400px]">
						<AlertDialogHeader>
							<AlertDialogTitle>Forget “{dropping?.text}”?</AlertDialogTitle>
							<AlertDialogDescription>
								It can't be restored after this.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Keep it</AlertDialogCancel>
							<AlertDialogAction
								variant="destructive"
								onClick={() => {
									setConfirming(false);
									if (dropping) void send(dropping.id);
								}}
							>
								Forget
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</SettingsGroup>
			{retired.length > 0 ? (
				<SettingsGroup id="retired-h" title="Set aside by your agent">
					<SettingsCard>
						{retired.map((m) => (
							<SettingRow
								key={m.id}
								title={<span className="font-normal">{m.text}</span>}
								description={retiredText(m)}
								control={
									<div className="flex flex-none gap-1.5">
										<BusyButton
											size="sm"
											variant="outline"
											busy={restoring !== null || forgetting !== null}
											saving={restoring === m.id ? "Restoring…" : undefined}
											onClick={() => void restore(m)}
											aria-label={`Restore "${m.text}"`}
										>
											Restore
										</BusyButton>
										<BusyButton
											size="sm"
											variant="ghost"
											data-memory={m.id}
											busy={restoring !== null || forgetting !== null}
											saving={forgetting === m.id ? "Forgetting…" : undefined}
											onClick={() => {
												setDropping(m);
												setConfirming(true);
											}}
											aria-label={`Forget "${m.text}"`}
										>
											Forget
										</BusyButton>
									</div>
								}
							/>
						))}
					</SettingsCard>
				</SettingsGroup>
			) : null}
		</>
	);
}

/** Whether your agent saves what it learns about you from your chats; the org's off wins in the core. */
function Learning() {
	const { values, error, change } = useSettings("member");
	return (
		<SettingRow
			title="Learn from my chats"
			description="Your agent saves lasting facts about you from your chats. You can forget any of them here."
			control={
				<Toggle
					aria-label="Learn from my chats"
					checked={values?.["memory.learning"] !== "off"}
					disabled={values === null}
					onCheckedChange={(next) =>
						void change("memory.learning", next ? "on" : "off")
					}
				/>
			}
			note={error ?? undefined}
		/>
	);
}

/** The schedules the viewer may manage; `viewer` is their member id, to tell theirs from others'. */
export function Schedules({ viewer }: { viewer: string }) {
	const timeFormat = usePref(clock);
	const [load, setLoad] = useState<Load<Schedule>>(null);
	const [problem, setProblem] = useState<string | null>(null);
	// a change on its way: Pause and Remove wait for it, and for the list it brings back
	const [busy, setBusy] = useState(false);
	// the schedule to confirm stays set while the dialog closes, so its title doesn't empty mid-fade
	const [removing, setRemoving] = useState<Schedule | null>(null);
	const [confirming, setConfirming] = useState(false);
	const refresh = useCallback(async () => {
		try {
			const { schedules } = await api.schedules.list();
			setLoad({ rows: schedules });
		} catch (e) {
			// the core mounts schedules only where they're set up
			setLoad(
				e instanceof ApiError && e.status === 404
					? { off: true }
					: { failed: true },
			);
		}
	}, []);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	const act = async (go: () => Promise<void>) => {
		setBusy(true);
		setProblem(null);
		let done = true;
		try {
			await go();
		} catch (e) {
			setProblem(errorText(e));
			done = false;
		}
		await refresh();
		setBusy(false);
		return done;
	};
	const creator = (s: Schedule) =>
		s.created_by.id === viewer
			? null
			: `Created by ${s.created_by.name ?? "someone else"}`;
	return (
		<SettingsGroup id="schedules-h" title="Schedules">
			<SettingsCard>
				{load === null ? (
					<Quiet>Loading…</Quiet>
				) : "off" in load ? (
					<Quiet>Schedules aren't set up on this workspace yet.</Quiet>
				) : "failed" in load ? (
					<Quiet>Schedules couldn't be loaded.</Quiet>
				) : load.rows.length === 0 ? (
					<Quiet>
						None yet. Ask your agent to do something every morning, or once next
						week, and it shows here.
					</Quiet>
				) : (
					load.rows.map((s) => {
						const paused = s.state === "paused";
						return (
							<SettingRow
								key={s.id}
								title={s.title}
								description={[
									creator(s),
									whenText(s.when, timeFormat),
									paused
										? "Paused"
										: s.next_run_at
											? `Next ${formatWhen(s.next_run_at, timeFormat)}`
											: "Won't run again",
									runModeLabel[s.effective_run_mode],
									s.target === "slack" ? "In Slack" : "On the web",
								]
									.filter(Boolean)
									.join(" · ")}
								control={
									<div className="flex flex-none gap-1.5">
										<BusyButton
											size="sm"
											variant="outline"
											busy={busy}
											onClick={() =>
												act(() =>
													api.schedules.update(s.id, {
														state: paused ? "active" : "paused",
													}),
												)
											}
										>
											{paused ? "Resume" : "Pause"}
										</BusyButton>
										<BusyButton
											size="sm"
											variant="ghost"
											busy={busy}
											onClick={() => {
												setRemoving(s);
												setConfirming(true);
											}}
										>
											Remove
										</BusyButton>
									</div>
								}
							/>
						);
					})
				)}
			</SettingsCard>
			<InlineError>{problem}</InlineError>
			<AlertDialog open={confirming} onOpenChange={setConfirming}>
				<AlertDialogContent className="w-[400px]">
					<AlertDialogHeader>
						<AlertDialogTitle>Remove “{removing?.title}”?</AlertDialogTitle>
						<AlertDialogDescription>
							It won't run again, and this can't be undone. To stop it for a
							while, pause it instead.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Keep it</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								setConfirming(false);
								if (!removing) return;
								void act(() => api.schedules.remove(removing.id)).then(
									// its row is gone, so focus goes to the list's heading rather than the page
									(done) => {
										if (done) document.getElementById("schedules-h")?.focus();
									},
								);
							}}
						>
							Remove
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</SettingsGroup>
	);
}

function Quiet({ children }: { children: React.ReactNode }) {
	return (
		<li className="border-border border-t-[0.5px] px-5 py-3.5 text-muted-foreground text-ui first:border-t-0">
			{children}
		</li>
	);
}
