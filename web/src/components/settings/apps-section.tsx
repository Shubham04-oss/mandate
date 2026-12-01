import {
	type CSSProperties,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { TriggersSection } from "#/components/settings/triggers-section.tsx";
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
import { RadioGroup, RadioGroupItem } from "#/components/ui/radio-group.tsx";
import { Skeleton } from "#/components/ui/skeleton.tsx";
import {
	ApiError,
	api,
	type ToolAction,
	type ToolApp,
	type ToolAppDetail,
	type ToolAppMode,
	type ToolAppPage,
} from "#/lib/api/index.ts";
import { actionColumns, logoUrl, toggled } from "#/lib/grants.ts";
import { scrollBehavior } from "#/lib/preferences.ts";

const message = (e: unknown) =>
	e instanceof ApiError ? e.message : "Something went wrong. Try again.";

/** How many actions a column shows before "Show all". */
const FOLD = 6;
/** Composio may take a moment to report a fresh connection active. */
const CONFIRM_TRIES = 5;
const CONFIRM_WAIT_MS = 1500;

const modeLabel: Record<ToolAppMode, string> = {
	member: "each member connects",
	org: "shared account",
};

/**
 * A Composio app's logo as an app icon: a squircle tile (corners at 22.4% of its size, as iOS
 * draws them) with a soft white face, a bright top edge, a hairline and a shadow that grows with
 * the tile; its first letter if the CDN has none. Composio's logo itself is shown unaltered.
 */
export function AppLogo({
	slug,
	name,
	size = 40,
}: {
	slug: string;
	name: string;
	size?: number;
}) {
	const [failed, setFailed] = useState(false);
	const mark = Math.round(size * 0.6);
	return (
		<span
			style={appTile(size)}
			className="grid flex-none place-items-center overflow-hidden font-semibold text-[#111111]"
		>
			{failed ? (
				<span style={{ fontSize: Math.max(8, Math.round(size * 0.42)) }}>
					{name[0]?.toUpperCase()}
				</span>
			) : (
				<img
					src={logoUrl(slug)}
					alt=""
					width={mark}
					height={mark}
					loading="lazy"
					// the CDN needn't learn which page asked
					referrerPolicy="no-referrer"
					onError={() => setFailed(true)}
					className="object-contain"
					style={{ width: mark, height: mark }}
				/>
			)}
		</span>
	);
}

/** The tile's look at a size: small tiles keep a lighter shadow so they don't smudge. */
export function appTile(size: number): CSSProperties {
	const lift = size >= 24;
	return {
		width: size,
		height: size,
		borderRadius: Math.round(size * 0.224),
		background: "linear-gradient(180deg, #ffffff 0%, #ececef 100%)",
		boxShadow: [
			"inset 0 0 0 0.5px rgb(0 0 0 / 0.1)",
			"inset 0 1px 0 rgb(255 255 255 / 0.9)",
			lift
				? "0 1px 2px rgb(0 0 0 / 0.3), 0 4px 10px -4px rgb(0 0 0 / 0.45)"
				: "0 1px 1.5px rgb(0 0 0 / 0.35)",
		].join(", "),
	};
}

function Chip({ tone, children }: { tone: "on" | "off"; children: ReactNode }) {
	return (
		<span
			className={`inline-flex h-[22px] items-center gap-1 whitespace-nowrap rounded-full px-2 text-[11.5px] ${tone === "on" ? "bg-sky-soft text-sea" : "bg-hover text-muted-foreground"}`}
		>
			{children}
		</span>
	);
}

function StateChips({ app }: { app: ToolApp }) {
	if (!app.state) return <Chip tone="off">Off</Chip>;
	return (
		<span className="flex flex-wrap gap-1.5">
			<Chip tone="on">
				{app.state.mode === "member" ? "On · each member" : "On · shared"}
			</Chip>
			{app.state.connected ? (
				<Chip tone="on">
					<Icon name="check" size={12} strokeWidth={2.2} />
					Connected
				</Chip>
			) : null}
		</span>
	);
}

/** Sends the browser back here from Composio's page: `?connection=<id>` is confirmed, then dropped. */
function takeConnectionParam(): string | null {
	const url = new URL(window.location.href);
	const id = url.searchParams.get("connection");
	if (!id) return null;
	url.searchParams.delete("connection");
	window.history.replaceState(window.history.state, "", url);
	return id;
}

async function confirmConnection(id: string): Promise<void> {
	for (let i = 0; ; i++) {
		try {
			await api.tools.confirm(id);
			return;
		} catch (e) {
			// Not active at Composio yet: wait and ask again, a few times.
			if (
				e instanceof ApiError &&
				e.code === "conflict" &&
				i + 1 < CONFIRM_TRIES
			) {
				await new Promise((r) => setTimeout(r, CONFIRM_WAIT_MS));
				continue;
			}
			throw e;
		}
	}
}

/**
 * Composio's catalogue (docs/tools.md 18): the org's apps first, then a searchable page of the
 * rest; choosing one opens its panel. The core decides everything; `admin` only spares a member
 * controls that would fail.
 */
export function AppsSection({
	admin,
	whoCanUse,
}: {
	admin: boolean;
	/** The grants for an app, shown to admins at the panel's foot. */
	whoCanUse: (app: ToolAppDetail) => ReactNode;
}) {
	const [page, setPage] = useState<ToolAppPage | null>(null);
	const [more, setMore] = useState<ToolApp[]>([]);
	const [error, setError] = useState<unknown>(null);
	const [search, setSearch] = useState("");
	const [chosen, setChosen] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const load = useCallback(async (q: string) => {
		try {
			setPage(await api.tools.apps(q || undefined));
			setMore([]);
			setError(null);
		} catch (e) {
			setError(e);
		}
	}, []);

	// Typing searches after a short pause, so each key doesn't ask Composio.
	useEffect(() => {
		const t = setTimeout(() => void load(search.trim()), search ? 300 : 0);
		return () => clearTimeout(t);
	}, [search, load]);

	// Back from Composio's page: confirm the connection the address names.
	// biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival
	useEffect(() => {
		const id = takeConnectionParam();
		if (!id) return;
		setNotice("Finishing the connection…");
		confirmConnection(id)
			.then(() => setNotice("Connected."))
			.catch((e) => setNotice(message(e)))
			.finally(() => void load(search.trim()));
	}, []);

	const refresh = () => load(search.trim());

	if (error instanceof ApiError && error.code === "unavailable" && !page) {
		return (
			<section aria-labelledby="apps-h" className="flex flex-col gap-2.5">
				<h4
					id="apps-h"
					className="m-0 font-semibold text-[12.5px] text-soft-foreground"
				>
					Apps
				</h4>
				<p className="m-0 rounded-[18px] bg-raised px-4 py-3.5 text-[12.5px] text-muted-foreground shadow-[inset_0_0_0_1px_var(--border-quiet)]">
					{message(error)}
				</p>
			</section>
		);
	}

	// The org's apps lead, and are not repeated in the page below them.
	const enabled = search ? [] : (page?.enabled ?? []);
	const seen = new Set(enabled.map((a) => a.slug));
	const rest = [...(page?.items ?? []), ...more].filter(
		(a) => !seen.has(a.slug),
	);
	const shown = [...enabled, ...rest];
	const cursor = more.length ? null : page?.next_cursor;

	return (
		<section aria-labelledby="apps-h" className="flex flex-col gap-2.5">
			<div className="flex items-baseline gap-2">
				<h4
					id="apps-h"
					className="m-0 font-semibold text-[12.5px] text-soft-foreground"
				>
					Apps
				</h4>
				<span className="text-[11.5px] text-muted-foreground">
					via Composio
				</span>
			</div>
			<div className="relative">
				<Icon
					name="search"
					size={15}
					className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3.5 text-muted-foreground"
				/>
				<Input
					value={search}
					onChange={(e) => setSearch(e.target.value)}
					placeholder={page ? `Search ${page.total}+ apps` : "Search apps"}
					aria-label="Search apps"
					maxLength={100}
					className="h-10 pl-10"
				/>
			</div>
			{notice ? (
				<output className="m-0 block text-[12.5px] text-soft-foreground">
					{notice}
				</output>
			) : null}
			{error && !page ? (
				<div className="rim flex flex-wrap items-center gap-3 rounded-window bg-raised px-5 py-4">
					<StatusMark mark="error" size={18} />
					<p
						role="alert"
						className="m-0 flex-1 text-[13px] text-soft-foreground"
					>
						{message(error)}
					</p>
					<Button variant="outline" onClick={refresh}>
						Try again
					</Button>
				</div>
			) : !page ? (
				<div
					className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
					aria-busy="true"
				>
					<Skeleton className="h-[104px] rounded-[18px]" />
					<Skeleton className="h-[104px] rounded-[18px]" />
					<Skeleton className="h-[104px] rounded-[18px]" />
				</div>
			) : shown.length === 0 ? (
				<p className="m-0 text-[12.5px] text-muted-foreground">
					No app matches.
				</p>
			) : (
				<ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
					{shown.map((app) => {
						const on = app.slug === chosen;
						return (
							<li key={app.slug}>
								<button
									type="button"
									aria-pressed={on}
									onClick={() => setChosen(on ? null : app.slug)}
									className={`flex min-h-[104px] w-full cursor-pointer flex-col justify-between gap-3 rounded-[18px] border-0 bg-raised p-3.5 text-left transition-[box-shadow,background-color] duration-150 ${on ? "shadow-[inset_0_0_0_1.5px_var(--text)]" : "shadow-[inset_0_0_0_1px_var(--border-quiet)] hover:bg-hover"}`}
								>
									<span className="flex items-center gap-3">
										<AppLogo slug={app.slug} name={app.name} />
										<span className="flex min-w-0 flex-col">
											<span className="truncate font-semibold text-[13.5px]">
												{app.name}
											</span>
											<span className="line-clamp-1 text-[11.5px] text-muted-foreground">
												{app.description}
											</span>
										</span>
									</span>
									<span className="flex items-end justify-between gap-2">
										<StateChips app={app} />
										<span className="flex-none text-[11.5px] text-muted-foreground tabular-nums">
											{app.actions} actions
										</span>
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			)}
			{cursor ? (
				<div className="flex justify-center">
					<Button
						variant="outline"
						onClick={async () => {
							try {
								const next = await api.tools.apps(
									search.trim() || undefined,
									cursor,
								);
								setMore(next.items);
								setPage({
									...next,
									enabled: page?.enabled ?? [],
									items: page?.items ?? [],
								});
							} catch (e) {
								setNotice(message(e));
							}
						}}
					>
						Show more apps
					</Button>
				</div>
			) : null}
			{chosen ? (
				<AppPanel
					key={chosen}
					slug={chosen}
					admin={admin}
					whoCanUse={whoCanUse}
					onChanged={refresh}
				/>
			) : null}
		</section>
	);
}

function AppPanel({
	slug,
	admin,
	whoCanUse,
	onChanged,
}: {
	slug: string;
	admin: boolean;
	whoCanUse: (app: ToolAppDetail) => ReactNode;
	onChanged: () => Promise<void>;
}) {
	const box = useRef<HTMLElement>(null);
	const [detail, setDetail] = useState<ToolAppDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [confirm, setConfirm] = useState<"off" | ToolAppMode | null>(null);

	const load = useCallback(async () => {
		try {
			setDetail(await api.tools.app(slug));
			setError(null);
		} catch (e) {
			setError(message(e));
		}
	}, [slug]);

	useEffect(() => {
		void load();
		box.current?.scrollIntoView({
			block: "nearest",
			behavior: scrollBehavior(),
		});
	}, [load]);

	// Every change reloads the panel and the grid, so both show what the core now holds.
	const act = async (run: () => Promise<unknown>) => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await run();
			await Promise.all([load(), onChanged()]);
		} catch (e) {
			setError(message(e));
			// What the core holds, so an optimistic tick that failed goes back.
			await load();
		} finally {
			setBusy(false);
		}
	};

	if (!detail) {
		return (
			<section
				ref={box}
				className="rim rounded-window bg-raised p-4"
				aria-busy={!error}
			>
				{error ? (
					<p role="alert" className="m-0 text-[13px] text-soft-foreground">
						{error}
					</p>
				) : (
					<Skeleton className="h-24 rounded-[14px]" />
				)}
			</section>
		);
	}

	const { app, mode } = detail;
	const headingId = `app-${slug}-h`;
	const connection = mode === "org" ? detail.org_connection : detail.connection;
	const mayConnect = mode === "member" || (mode === "org" && admin);
	const divider = "border-border border-t px-4 py-4";

	return (
		<section
			ref={box}
			aria-labelledby={headingId}
			className="rim overflow-hidden rounded-window bg-raised"
		>
			<div className="flex flex-wrap items-center gap-3 p-4">
				<AppLogo slug={app.slug} name={app.name} />
				<div className="flex min-w-[200px] flex-1 flex-col gap-0.5">
					<span className="flex flex-wrap items-center gap-2">
						<h4 id={headingId} className="m-0 font-semibold text-[14px]">
							{app.name}
						</h4>
						{mode ? (
							<Chip tone="on">On · {modeLabel[mode]}</Chip>
						) : (
							<Chip tone="off">Off</Chip>
						)}
					</span>
					<span className="flex items-center gap-1 text-[12px] text-muted-foreground">
						<Icon name="lock" size={12} />
						Credentials held by Composio, a third party
					</span>
				</div>
				<span className="text-[12px] text-muted-foreground tabular-nums">
					{detail.actions.length} actions
				</span>
			</div>

			{error ? (
				<p
					role="alert"
					className="m-0 border-border border-t px-4 py-3 text-[12.5px] text-danger-foreground"
				>
					{error}
				</p>
			) : null}

			{admin ? (
				<div className={divider}>
					<div className="flex flex-wrap items-start justify-between gap-2">
						<div className="flex flex-col gap-0.5">
							<b className="font-semibold text-[13px]">Availability</b>
							<span className="text-[12px] text-muted-foreground">
								{mode
									? "Switching removes the connections made the other way."
									: app.connectable
										? "Off. Choose how people connect, then turn it on."
										: "This app can't be connected through Mandate yet."}
							</span>
						</div>
						{mode ? (
							<Button
								variant="outline"
								size="sm"
								className="text-danger-foreground"
								disabled={busy}
								onClick={() => setConfirm("off")}
							>
								Turn off
							</Button>
						) : null}
					</div>
					{app.connectable ? (
						<RadioGroup
							aria-label="How people connect"
							value={mode ?? ""}
							onValueChange={(v) => {
								const next = String(v) as ToolAppMode;
								if (!mode) void act(() => api.tools.enable(slug, next));
								else if (next !== mode) setConfirm(next);
							}}
							className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2"
						>
							{(
								[
									[
										"member",
										"Each member connects their own account",
										"Each member's own agent uses their account. Others need a grant.",
									],
									[
										"org",
										"One shared account for the org",
										"An admin connects one account. Every agent needs a grant.",
									],
								] as const
							).map(([value, title, about]) => (
								// biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
								<label
									key={value}
									className="flex cursor-pointer items-start gap-2.5 rounded-[14px] p-3 shadow-[inset_0_0_0_1px_var(--border-quiet)] has-data-checked:shadow-[inset_0_0_0_1.5px_var(--text)]"
								>
									<RadioGroupItem
										value={value}
										disabled={busy}
										className="mt-0.5"
									/>
									<span className="flex flex-col gap-0.5">
										<span className="font-semibold text-[13px]">{title}</span>
										<span className="text-[12px] text-muted-foreground leading-normal">
											{about}
										</span>
									</span>
								</label>
							))}
						</RadioGroup>
					) : null}
				</div>
			) : null}

			{mode ? (
				<div className={divider}>
					<b className="font-semibold text-[13px]">
						{mode === "org" ? "Shared account" : "Your connection"}
					</b>
					<div className="mt-2.5 flex flex-wrap items-center gap-3 rounded-[14px] px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--border-quiet)]">
						<StatusMark mark={connection ? "done" : "idle"} size={16} />
						<span className="flex min-w-[180px] flex-1 flex-col">
							<span className="font-medium text-[13px]">
								{connection
									? mode === "org"
										? `Connected for ${app.name}`
										: `Connected as your ${app.name}`
									: "Not connected"}
							</span>
							<span className="text-[11.5px] text-muted-foreground">
								{connection
									? mode === "org"
										? "Agents with a grant use this account."
										: "Your own agent can use it, asking each time."
									: mayConnect
										? `You'll sign in to ${app.name} on a Composio page.`
										: "An admin connects the shared account."}
							</span>
						</span>
						{connection && (mode === "member" || admin) ? (
							<Button
								variant="outline"
								size="sm"
								disabled={busy}
								onClick={() => act(() => api.tools.disconnect(connection.id))}
							>
								Disconnect
							</Button>
						) : !connection && mayConnect ? (
							<Button
								size="sm"
								disabled={busy}
								onClick={() =>
									act(async () => {
										const { redirect_url } = await api.tools.connect(slug);
										window.location.assign(redirect_url);
									})
								}
							>
								Connect {app.name}
							</Button>
						) : null}
					</div>
				</div>
			) : null}

			{mode ? (
				<AllowList
					detail={detail}
					admin={admin}
					busy={busy}
					onSave={(tools) => act(() => api.tools.setAllowed(slug, tools))}
				/>
			) : null}

			{mode ? (
				<TriggersSection
					slug={slug}
					appName={app.name}
					mode={mode}
					admin={admin}
					connected={Boolean(connection)}
				/>
			) : null}

			{mode ? (
				<p className="m-0 border-border border-t px-4 py-3 text-[12px] text-muted-foreground leading-normal">
					Agents can look up Composio's skills for {app.name}: tested plans with
					their steps and pitfalls. Each step is still one of the actions above.
				</p>
			) : null}

			{mode ? (
				<div className={divider}>
					<b className="font-semibold text-[13px]">Who can use it</b>
					<p className="m-0 mt-0.5 text-[12px] text-muted-foreground leading-normal">
						{mode === "member"
							? `Each member's own agent can use their own ${app.name}, asking each time. Team bots and other agents need a grant.`
							: `Every agent needs a grant to use the shared ${app.name} account.`}
						{admin ? "" : " Ask an admin if a team bot needs it too."}
					</p>
					{admin ? whoCanUse(detail) : null}
				</div>
			) : null}

			<AlertDialog
				open={confirm !== null}
				onOpenChange={(open) => {
					if (!open) setConfirm(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{confirm === "off"
								? `Turn ${app.name} off?`
								: confirm === "org"
									? "Switch to one shared account?"
									: "Switch to each member connecting?"}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{confirm === "off"
								? `Turning ${app.name} off disconnects everyone and removes its allow list. Grants that name it stop working at once.`
								: confirm === "org"
									? "Members' own connections are removed. An admin then connects the shared account."
									: "The shared account is disconnected. Each member then connects their own."}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel variant="outline">Keep it</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							disabled={busy}
							onClick={() => {
								const c = confirm;
								setConfirm(null);
								if (c === "off") void act(() => api.tools.disable(slug));
								else if (c) void act(() => api.tools.enable(slug, c));
							}}
						>
							{confirm === "off" ? "Turn off" : "Switch"}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</section>
	);
}

/** The actions that run without asking: reads and writes in two columns, destructive ones locked. */
function AllowList({
	detail,
	admin,
	busy,
	onSave,
}: {
	detail: ToolAppDetail;
	admin: boolean;
	busy: boolean;
	onSave: (tools: string[]) => void;
}) {
	const [filter, setFilter] = useState("");
	const [open, setOpen] = useState({ read: false, write: false });
	// Ticks show at once; the panel reloads from the core after each save, and a failure reverts.
	const [allowed, setAllowed] = useState(detail.allowed);
	useEffect(() => setAllowed(detail.allowed), [detail.allowed]);
	const save = (next: string[]) => {
		setAllowed(next);
		onSave(next);
	};
	const cols = actionColumns(detail.actions, filter);
	const name = detail.app.name;

	const column = (
		key: "read" | "write",
		title: string,
		items: ToolAction[],
	) => {
		const all = open[key] || filter.trim() !== "";
		const visible = all ? items : items.slice(0, FOLD);
		const reads = key === "read" ? items.map((a) => a.id) : [];
		return (
			<div className="flex flex-col gap-1 rounded-[14px] p-3 shadow-[inset_0_0_0_1px_var(--border-quiet)]">
				<div className="mb-1 flex items-center justify-between gap-2">
					<span className="font-semibold text-[12.5px]">
						{title}{" "}
						<span className="font-normal text-muted-foreground tabular-nums">
							{items.length}
						</span>
					</span>
					{admin && key === "read" && reads.length ? (
						<button
							type="button"
							disabled={busy}
							onClick={() =>
								onSave([...new Set([...allowed, ...reads])].sort())
							}
							className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-sea"
						>
							Allow all reads
						</button>
					) : null}
				</div>
				{visible.length === 0 ? (
					<span className="text-[12px] text-muted-foreground">None.</span>
				) : null}
				{visible.map((a) => {
					const locked = a.column === "destructive";
					const on = !locked && allowed.includes(a.id);
					if (locked)
						return (
							<div
								key={a.id}
								title={a.description}
								className="flex items-center gap-2.5 rounded-[8px] px-1 py-1 text-[13px] text-muted-foreground"
							>
								<Icon name="lock" size={14} className="flex-none" />
								<span className="min-w-0 flex-1 truncate">{a.name}</span>
								<span className="rounded-full bg-hover px-2 py-0.5 text-[11px]">
									Always asks
								</span>
							</div>
						);
					return (
						<label
							key={a.id}
							title={a.description}
							className={`flex items-center gap-2.5 rounded-[8px] px-1 py-1 text-[13px] ${admin ? "cursor-pointer hover:bg-hover" : ""}`}
						>
							<input
								type="checkbox"
								checked={on}
								disabled={!admin || busy}
								onChange={(e) => save(toggled(allowed, a.id, e.target.checked))}
								className="size-[15px] flex-none accent-[var(--text)]"
							/>
							<span className="min-w-0 flex-1 truncate">{a.name}</span>
							{on ? (
								<span className="text-[11px] text-muted-foreground">
									No ask
								</span>
							) : null}
						</label>
					);
				})}
				{!all && items.length > FOLD ? (
					<button
						type="button"
						onClick={() => setOpen({ ...open, [key]: true })}
						className="mt-1 cursor-pointer self-start border-0 bg-transparent p-0 text-[12px] text-soft-foreground"
					>
						Show all {items.length}
					</button>
				) : null}
			</div>
		);
	};

	return (
		<div className="border-border border-t px-4 py-4">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="flex flex-col gap-0.5">
					<b className="font-semibold text-[13px]">Runs without asking</b>
					<span className="text-[12px] text-muted-foreground leading-normal">
						Every {name} action asks first.{" "}
						{admin
							? "Tick the ones agents may run without asking."
							: "Admins choose the ones agents may run without asking."}
					</span>
				</div>
				<span className="text-[12px] text-muted-foreground tabular-nums">
					{allowed.length} of {detail.actions.length} ticked
				</span>
			</div>
			<Input
				value={filter}
				onChange={(e) => setFilter(e.target.value)}
				placeholder="Filter actions"
				aria-label="Filter actions"
				className="mt-3 h-9"
			/>
			<div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
				{column("read", "Read", cols.read)}
				{column("write", "Write", cols.write)}
			</div>
		</div>
	);
}
