import { cn } from "cn";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { BusyButton, InlineError } from "#/components/app/form.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import {
	Quiet,
	SettingsCard,
	SettingsHeader,
	Toggle,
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
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "#/components/ui/dropdown-menu.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import {
	type Agent,
	agentControl,
	agentOn,
	aiAppsBridge,
	bridgeError,
	type CatalogEntry,
	controlLabel,
	type MandateAgents,
	type RuntimeState,
	runtimeLine,
	signedIn,
	statusLine,
} from "#/lib/ai-apps.ts";
import { brand } from "#/lib/brand.ts";

/** How long typing pauses before the catalog is searched. */
const SEARCH_PAUSE_MS = 300;

type Run = (b: MandateAgents, id: string) => Promise<unknown>;

/** What a row can ask the engine to do, and what its status line says meanwhile. */
const steps = {
	on: { doing: "Turning on…", go: (b, id) => b.setEnabled(id, true) },
	off: { doing: "Turning off…", go: (b, id) => b.setEnabled(id, false) },
	install: { doing: "Installing…", go: (b, id) => b.install(id) },
	// an update installs the new version over the old one
	update: { doing: "Updating…", go: (b, id) => b.install(id) },
	sign_in: { doing: "Signing in…", go: (b, id) => b.signIn(id) },
	sign_out: { doing: "Signing out…", go: (b, id) => b.signOut(id) },
	// asks every app again, so its answer is the whole fresh list
	check: { doing: "Checking…", go: (b) => b.list(true) },
	retry: { doing: "Checking…", go: (b) => b.list(true) },
	remove: { doing: "Removing…", go: (b, id) => b.remove(id) },
} satisfies Record<string, { doing: string; go: Run }>;

type Step = keyof typeof steps;

/**
 * The AI coding apps on this Mac. The Mac app runs them and hands the page its bridge, so in a
 * plain browser there is nothing to manage here.
 */
export function AiAppsSection() {
	// Read once mounted: the bridge lives only in the Mac app's window, never on the server.
	const [bridge, setBridge] = useState<MandateAgents | null>();
	useEffect(() => setBridge(aiAppsBridge() ?? null), []);
	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow="On this device" title="AI apps">
				The AI coding apps on this computer, and whether each one is on.
			</SettingsHeader>
			{bridge === null ? (
				<Quiet>
					AI apps on this computer are managed in {brand.name} for Mac.
				</Quiet>
			) : bridge ? (
				<AiApps bridge={bridge} />
			) : null}
		</div>
	);
}

function AiApps({ bridge }: { bridge: MandateAgents }) {
	const [runtime, setRuntime] = useState<RuntimeState | null>(null);
	const [agents, setAgents] = useState<Agent[] | null>(null);
	const [listError, setListError] = useState<string | null>(null);
	/** The engine's latest words on a step under way, by app. */
	const [progress, setProgress] = useState<Record<string, string>>({});
	const [adding, setAdding] = useState(false);
	const addButton = useRef<HTMLButtonElement>(null);

	const start = useCallback(async () => {
		try {
			const next = await bridge.start();
			// an event may already have said it's ready; a late "starting" answer mustn't undo that
			setRuntime((now) => (now?.state === "ready" ? now : next));
		} catch (e) {
			setRuntime({ state: "failed", message: bridgeError(e) });
		}
	}, [bridge]);

	const load = useCallback(async () => {
		try {
			setAgents(await bridge.list());
			setListError(null);
		} catch (e) {
			setListError(bridgeError(e));
		}
	}, [bridge]);

	// Listen before starting, so no word from the engine is missed in between.
	useEffect(() => {
		const stop = bridge.onEvent((e) => {
			if (e.type === "runtime") {
				setRuntime(e.state);
			} else if (e.type === "progress") {
				setProgress((p) => ({ ...p, [e.id]: e.message }));
			} else {
				setAgents(e.agents);
				// a fresh list says where each step got to
				setProgress({});
			}
		});
		void start();
		return stop;
	}, [bridge, start]);

	const ready = runtime?.state === "ready";
	useEffect(() => {
		if (ready) void load();
	}, [ready, load]);

	// After a change: a failed re-read keeps what's shown.
	const refresh = () => bridge.list().then(setAgents);

	// A step's own answer (a fresh check) wins over a re-read. False when the list couldn't be read
	// again, so the row can say so rather than show a state that may be old.
	const settled = async (
		id: string,
		step: Step,
		fresh: unknown,
	): Promise<boolean> => {
		setProgress((p) =>
			Object.fromEntries(Object.entries(p).filter(([k]) => k !== id)),
		);
		// a removed row is gone: keep focus in the section
		if (step === "remove") addButton.current?.focus();
		if (Array.isArray(fresh)) {
			setAgents(fresh);
			return true;
		}
		return refresh().then(
			() => true,
			() => false,
		);
	};

	const failure =
		runtime?.state === "failed"
			? runtime.message || "AI apps couldn't start."
			: listError;
	if (failure) {
		return (
			<div className="flex flex-wrap items-center gap-3">
				<InlineError className="flex-1">{failure}</InlineError>
				<Button
					variant="outline"
					size="sm"
					onClick={() => {
						setListError(null);
						if (runtime?.state === "failed") {
							setRuntime(null);
							void start();
						} else {
							void load();
						}
					}}
				>
					Try again
				</Button>
			</div>
		);
	}

	if (!agents) {
		return (
			<div className="flex flex-col gap-3" aria-busy="true">
				<output className="block text-muted-foreground text-ui tabular-nums">
					{runtimeLine(runtime)}
				</output>
				<div className="flex flex-col gap-2">
					<Skeleton className="h-[60px] rounded-row" />
					<Skeleton className="h-[60px] rounded-row" />
					<Skeleton className="h-[60px] rounded-row" />
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-2.5">
			{agents.length ? (
				<SettingsCard>
					{agents.map((agent) => (
						<AppRow
							key={agent.id}
							agent={agent}
							bridge={bridge}
							note={progress[agent.id]}
							onSettled={settled}
						/>
					))}
				</SettingsCard>
			) : (
				<Quiet>No AI apps on this computer yet.</Quiet>
			)}
			<Button
				ref={addButton}
				variant="ghost"
				size="sm"
				className="self-start"
				onClick={() => setAdding(true)}
			>
				<Icon name="plus" />
				Add an AI app
			</Button>
			{adding ? (
				<AddDialog
					bridge={bridge}
					onClose={() => setAdding(false)}
					onAdded={() => void refresh().catch(() => undefined)}
				/>
			) : null}
		</div>
	);
}

/** One app: its name, its state in a line, one control, and the rare steps in a menu. */
function AppRow({
	agent,
	bridge,
	note,
	onSettled,
}: {
	agent: Agent;
	bridge: MandateAgents;
	/** The engine's latest words on a step under way. */
	note?: string;
	onSettled: (id: string, step: Step, fresh: unknown) => Promise<boolean>;
}) {
	const statusId = useId();
	const [busy, setBusy] = useState<Step | null>(null);
	const [error, setError] = useState<string | null>(null);

	const run = async (step: Step) => {
		if (busy) return;
		setBusy(step);
		setError(null);
		let fresh: unknown;
		let failed = false;
		try {
			fresh = await steps[step].go(bridge, agent.id);
		} catch (e) {
			failed = true;
			setError(bridgeError(e));
		}
		// busy until the list is read again, so the switch doesn't flick back to the old state
		const current = await onSettled(agent.id, step, fresh);
		if (!current && !failed)
			setError(
				"Couldn't refresh this list. Check again to see where it got to.",
			);
		setBusy(null);
	};

	const control = agentControl(agent);
	// the switch shows where it's going while the engine gets there
	const on = busy === "on" ? true : busy === "off" ? false : agentOn(agent);
	const line = note ?? (busy ? steps[busy].doing : statusLine(agent));
	// the rare steps, in a menu so the row keeps one control
	const menu: [Step, string][] = [];
	if (signedIn(agent)) menu.push(["sign_out", "Sign out"]);
	// Try again and Check again already check
	if (control !== "retry" && control !== "check")
		menu.push(["check", "Check again"]);
	if (!agent.builtIn) menu.push(["remove", "Remove"]);

	return (
		<li className="flex min-h-[60px] flex-col justify-center gap-2.5 border-border border-t-[0.5px] px-5 py-3 first:border-t-0">
			<div className="flex items-center gap-3">
				<span
					aria-hidden="true"
					className="grid size-9 flex-none place-items-center rounded-row bg-state-selected text-soft-foreground shadow-hair"
				>
					<Icon name="code" size={18} strokeWidth={1.8} />
				</span>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="truncate font-medium text-body">{agent.name}</span>
					<span
						id={statusId}
						aria-live="polite"
						className={cn(
							"truncate text-meta tabular-nums",
							agent.status === "error" && !busy
								? "text-danger-text"
								: "text-muted-foreground",
						)}
					>
						{line}
					</span>
				</div>
				{control === "switch" ? (
					<Toggle
						aria-label={`Use ${agent.name}`}
						aria-describedby={statusId}
						checked={on}
						// read-only rather than disabled while a step runs, so focus stays on it
						readOnly={busy !== null}
						onCheckedChange={(next) => void run(next ? "on" : "off")}
					/>
				) : control ? (
					<BusyButton
						variant="outline"
						size="sm"
						busy={busy !== null}
						aria-label={`${controlLabel[control]} ${agent.name}`}
						aria-describedby={statusId}
						onClick={() => void run(control)}
					>
						{controlLabel[control]}
					</BusyButton>
				) : null}
				{menu.length ? (
					<DropdownMenu>
						{/* stays focusable while a step runs; a step started meanwhile is ignored */}
						<DropdownMenuTrigger
							render={
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={`More for ${agent.name}`}
								/>
							}
						>
							<Icon name="ellipsis" />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="w-40">
							{menu.map(([step, label]) => (
								<DropdownMenuItem
									key={step}
									variant={step === "remove" ? "destructive" : "default"}
									onClick={() => void run(step)}
								>
									{label}
								</DropdownMenuItem>
							))}
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
			</div>
			<InlineError>{error}</InlineError>
		</li>
	);
}

/** The catalog of agents, searched as the person types, each added with one press. */
function AddDialog({
	bridge,
	onClose,
	onAdded,
}: {
	bridge: MandateAgents;
	onClose: () => void;
	onAdded: () => void;
}) {
	const [query, setQuery] = useState("");
	const [results, setResults] = useState<CatalogEntry[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [adding, setAdding] = useState<string | null>(null);
	/** Added while the dialog is open, so the results show it before the catalog says so. */
	const [added, setAdded] = useState<string[]>([]);

	// Typing searches after a short pause, so each key doesn't ask the catalog; a late answer to
	// an older search is dropped.
	useEffect(() => {
		let current = true;
		const search = async () => {
			try {
				const found = await bridge.search(query.trim());
				if (current) {
					setResults(found);
					setError(null);
				}
			} catch (e) {
				if (current) setError(bridgeError(e));
			}
		};
		const t = setTimeout(search, query ? SEARCH_PAUSE_MS : 0);
		return () => {
			current = false;
			clearTimeout(t);
		};
	}, [bridge, query]);

	// a new search drops the last one's error
	const search = (next: string) => {
		setQuery(next);
		setError(null);
	};

	const add = async (entry: CatalogEntry) => {
		if (adding) return;
		setAdding(entry.id);
		setError(null);
		try {
			await bridge.add(entry.id);
			setAdded((a) => [...a, entry.id]);
			onAdded();
		} catch (e) {
			setError(bridgeError(e));
		} finally {
			setAdding(null);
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
						<DialogTitle>Add an AI app</DialogTitle>
						<DialogDescription>
							Search coding agents to add to this computer.
						</DialogDescription>
					</DialogHeader>
					<div className="relative">
						<Icon
							name="search"
							size={14}
							className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3.5 text-muted-foreground"
						/>
						<Input
							value={query}
							onChange={(e) => search(e.target.value)}
							placeholder="Search AI apps"
							aria-label="Search AI apps"
							maxLength={100}
							className="h-10 pl-10"
						/>
					</div>
					<InlineError>{error}</InlineError>
					{!results ? (
						// a failed search shows its error alone, not a search that never ends
						!error && <Quiet>Searching…</Quiet>
					) : results.length === 0 ? (
						<Quiet>No AI app matches.</Quiet>
					) : (
						<ul className="m-0 flex max-h-72 list-none flex-col overflow-y-auto p-0">
							{results.map((r) => (
								<li
									key={r.id}
									className="flex items-center gap-3 border-border border-t-[0.5px] py-2.5 first:border-t-0"
								>
									<span className="flex min-w-0 flex-1 flex-col gap-0.5">
										<span className="truncate font-label text-foreground text-ui">
											{r.name}
										</span>
										{r.description ? (
											<span className="line-clamp-1 text-meta text-muted-foreground">
												{r.description}
											</span>
										) : null}
									</span>
									{/* one button that turns into "Added", so focus never drops out of the dialog */}
									<BusyButton
										variant="outline"
										size="sm"
										busy={adding !== null || r.added || added.includes(r.id)}
										saving={
											adding === r.id
												? "Adding…"
												: r.added || added.includes(r.id)
													? "Added"
													: undefined
										}
										aria-label={`${
											adding === r.id
												? "Adding"
												: r.added || added.includes(r.id)
													? "Added"
													: "Add"
										} ${r.name}`}
										onClick={() => void add(r)}
									>
										Add
									</BusyButton>
								</li>
							))}
						</ul>
					)}
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}
