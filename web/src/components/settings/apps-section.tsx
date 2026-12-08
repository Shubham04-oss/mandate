import { Link } from "@tanstack/react-router";
import {
	type CSSProperties,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { BusyButton, InlineError } from "#/components/app/form.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { PresetPicker } from "#/components/settings/parts.tsx";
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
import { Skeleton } from "#/components/ui/skeleton.tsx";
import {
	ApiError,
	api,
	type ToolAction,
	type ToolApp,
	type ToolAppAccess,
	type ToolAppDetail,
	type ToolAppMode,
	type ToolAppPage,
} from "#/lib/api/index.ts";
import { actionsLabel, appTiles } from "#/lib/apps.ts";
import { brand } from "#/lib/brand.ts";
import { errorText } from "#/lib/errors.ts";
import {
	actionColumns,
	logoUrl,
	toggled,
	unaskedSummary,
} from "#/lib/grants.ts";
import { scrollBehavior } from "#/lib/preferences.ts";

/** How many actions a column shows before "Show all". */
const FOLD = 6;
/** Composio may take a moment to report a fresh connection active. */
const CONFIRM_TRIES = 5;
const CONFIRM_WAIT_MS = 1500;

type Availability = "off" | ToolAppMode;

/** How people connect an app: Off disables it, the others turn it on that way. */
const availability: readonly (readonly [Availability, string, string])[] = [
	["off", "Off", "No agent can use it."],
	["member", "Each member", "Everyone connects their own account."],
	[
		"org",
		"One shared account",
		"An admin connects it, and every agent needs a grant.",
	],
];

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
			className="grid flex-none place-items-center overflow-hidden bg-[image:var(--tile-face)] font-label text-gold-ink shadow-app-tile"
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

/** The tile's size and squircle corners; its face and edge come from `--tile-face` and `shadow-app-tile`. */
export function appTile(size: number): CSSProperties {
	return {
		width: size,
		height: size,
		borderRadius: Math.round(size * 0.224),
	};
}

function Chip({ tone, children }: { tone: "on" | "off"; children: ReactNode }) {
	return (
		<span
			className={`inline-flex h-[22px] items-center gap-1 whitespace-nowrap rounded-full px-2 font-label text-meta tabular-nums leading-none [&>svg]:size-3.5 ${tone === "on" ? "bg-sea-soft text-sea-text shadow-ring-sea" : "bg-state-selected text-soft-foreground shadow-hair"}`}
		>
			{children}
		</span>
	);
}

function StateChips({ state }: { state: ToolApp["state"] }) {
	if (!state) return <Chip tone="off">Off</Chip>;
	return (
		<span className="flex flex-wrap gap-1.5">
			<Chip tone="on">
				{state.mode === "member" ? "On · each member" : "On · shared"}
			</Chip>
			{state.connected ? (
				<Chip tone="on">
					<Icon name="check" size={14} strokeWidth={2.2} />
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
 * Composio's catalogue (docs/tools.md 18): the org's apps first, then our curated ones; search
 * reaches the rest. Choosing one opens its panel under its row. The core decides everything;
 * `admin` only spares a member controls that would fail.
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
	/** The search the page answers, which trails the box while typing pauses. */
	const [query, setQuery] = useState("");
	const [more, setMore] = useState<ToolApp[]>([]);
	const [error, setError] = useState<unknown>(null);
	const [search, setSearch] = useState("");
	const [chosen, setChosen] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const load = useCallback(async (q: string) => {
		try {
			setPage(await api.tools.apps(q || undefined));
			setQuery(q);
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
			.catch((e) => setNotice(errorText(e)))
			.finally(() => void load(search.trim()));
	}, []);

	// ?settings=tools&app=<slug> opens that app's panel, which scrolls itself into view.
	// ponytail: only an app in the grid opens (curated or on); one found only by search doesn't.
	useEffect(() => {
		const slug = new URLSearchParams(window.location.search).get("app");
		if (slug) setChosen(slug);
	}, []);

	const refresh = () => load(search.trim());

	if (error instanceof ApiError && error.code === "unavailable" && !page) {
		return (
			<section aria-labelledby="apps-h" className="flex flex-col gap-2.5">
				<h4 id="apps-h" className="m-0 font-label text-soft-foreground text-ui">
					Apps
				</h4>
				<p className="m-0 rounded-section bg-raised px-4 py-3.5 text-muted-foreground text-ui shadow-ring">
					{errorText(error)}
				</p>
			</section>
		);
	}

	const shown = page
		? appTiles(
				{ enabled: page.enabled, items: [...page.items, ...more] },
				query !== "",
			)
		: [];
	// Only a search pages on: without one the curated list is the whole view.
	const cursor = query && !more.length ? page?.next_cursor : null;

	return (
		<section aria-labelledby="apps-h" className="flex flex-col gap-2.5">
			<div className="flex items-baseline gap-2">
				<h4 id="apps-h" className="m-0 font-label text-soft-foreground text-ui">
					Apps
				</h4>
				<span className="text-meta text-muted-foreground">via Composio</span>
			</div>
			<div className="relative">
				<Icon
					name="search"
					size={14}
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
				<output className="m-0 block text-soft-foreground text-ui">
					{notice}
				</output>
			) : null}
			{error && !page ? (
				<div className="rim flex flex-wrap items-center gap-3 rounded-card px-5 py-4">
					<StatusMark mark="error" size={18} />
					<p role="alert" className="m-0 flex-1 text-soft-foreground text-ui">
						{errorText(error)}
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
					<Skeleton className="h-[104px] rounded-section" />
					<Skeleton className="h-[104px] rounded-section" />
					<Skeleton className="h-[104px] rounded-section" />
				</div>
			) : shown.length === 0 ? (
				<p className="m-0 text-muted-foreground text-ui">No app matches.</p>
			) : (
				// Dense flow lets the tiles after an open panel fill its row, so it opens under that row.
				<ul className="m-0 grid list-none grid-flow-row-dense grid-cols-1 gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
					{shown.flatMap((app) => {
						const on = app.slug === chosen;
						const tile = (
							<li key={app.slug}>
								<button
									type="button"
									aria-pressed={on}
									onClick={() => setChosen(on ? null : app.slug)}
									className={`flex min-h-[104px] w-full cursor-pointer flex-col justify-between gap-3 rounded-section border-0 bg-raised p-3.5 text-left transition-[box-shadow] duration-140 ease-finish ${on ? "shadow-ring-on" : "shadow-ring hover:shadow-ring-strong"}`}
								>
									<span className="flex items-center gap-3">
										<AppLogo slug={app.slug} name={app.name} />
										<span className="flex min-w-0 flex-col">
											<span className="truncate font-label text-foreground text-ui">
												{app.name}
											</span>
											{app.about ? (
												<span className="line-clamp-2 text-meta text-muted-foreground">
													{app.about}
												</span>
											) : null}
										</span>
									</span>
									{/* wraps when two chips leave no room, so the count never leaves the tile */}
									<span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
										<StateChips state={app.state} />
										<span className="flex-none text-meta text-muted-foreground tabular-nums">
											{actionsLabel(app.actions)}
										</span>
									</span>
								</button>
							</li>
						);
						if (!on) return [tile];
						return [
							tile,
							<li key={`${app.slug}-panel`} className="col-span-full">
								<AppPanel
									slug={app.slug}
									admin={admin}
									whoCanUse={whoCanUse}
									onChanged={refresh}
								/>
							</li>,
						];
					})}
				</ul>
			)}
			{cursor ? (
				<div className="flex justify-center">
					<Button
						variant="outline"
						onClick={async () => {
							try {
								const next = await api.tools.apps(query, cursor);
								setMore(next.items);
								setPage({
									...next,
									enabled: page?.enabled ?? [],
									items: page?.items ?? [],
								});
							} catch (e) {
								setNotice(errorText(e));
							}
						}}
					>
						Show more apps
					</Button>
				</div>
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
			setError(errorText(e));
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
			setError(errorText(e));
			// What the core holds, so an optimistic tick that failed goes back.
			await load();
		} finally {
			setBusy(false);
		}
	};

	if (!detail) {
		return (
			<section ref={box} className="rim rounded-card p-5" aria-busy={!error}>
				{error ? (
					<div className="flex flex-wrap items-center gap-3">
						<StatusMark mark="error" size={18} />
						<p role="alert" className="m-0 flex-1 text-soft-foreground text-ui">
							{error}
						</p>
						<Button
							variant="outline"
							onClick={() => {
								setError(null);
								void load();
							}}
						>
							Try again
						</Button>
					</div>
				) : (
					<Skeleton className="h-24 rounded-row" />
				)}
			</section>
		);
	}

	const { app, mode } = detail;
	const headingId = `app-${slug}-h`;
	const connection = mode === "org" ? detail.org_connection : detail.connection;
	const mayConnect = mode === "member" || (mode === "org" && admin);
	const divider = "border-border border-t-[0.5px] px-5 py-4";
	// What the core holds, so the summary lines match the ticks below them.
	const unasked = unaskedSummary(detail.actions, detail.allowed);

	return (
		<section
			ref={box}
			aria-labelledby={headingId}
			className="rim overflow-hidden rounded-card"
		>
			<div className="flex flex-wrap items-center gap-3 p-4">
				<AppLogo slug={app.slug} name={app.name} />
				<div className="flex min-w-[200px] flex-1 flex-col gap-0.5">
					<h4 id={headingId} className="m-0 font-label text-body">
						{app.name}
					</h4>
					<span className="flex items-center gap-1 text-meta text-muted-foreground">
						<Icon name="lock" size={14} />
						Credentials held by Composio, a third party
					</span>
				</div>
				<span className="text-meta text-muted-foreground tabular-nums">
					{detail.actions.length} actions
				</span>
			</div>

			{slug === "slack" ? (
				<p className="m-0 border-border border-t-[0.5px] px-5 py-3 text-meta text-muted-foreground">
					This lets agents read and post in Slack as the connected account. To
					talk to your agent in Slack, add {brand.name} to your workspace in{" "}
					<Link
						to="."
						search={(prev) => ({ ...prev, settings: "slack" as const })}
						className="text-soft-foreground underline underline-offset-3 hover:text-foreground"
					>
						Slack settings
					</Link>
					.
				</p>
			) : null}

			{/* a member sees why there's nothing to do here, rather than an empty panel */}
			{!admin && !mode ? (
				<p className={`m-0 ${divider} text-muted-foreground text-ui`}>
					{app.connectable
						? `${app.name} is off. Ask an admin to turn it on.`
						: `This app can't be connected through ${brand.name} yet.`}
				</p>
			) : null}

			<InlineError className="border-border border-t-[0.5px] px-5 py-3">
				{error}
			</InlineError>

			{admin ? (
				<div className={divider}>
					<div className="flex flex-col gap-0.5">
						<b className="font-label text-foreground text-ui">
							How people connect
						</b>
						<span className="text-meta text-muted-foreground">
							{mode
								? "Switching removes the connections made the other way."
								: app.connectable
									? "Choose how people connect to turn it on."
									: `This app can't be connected through ${brand.name} yet.`}
						</span>
					</div>
					{/* an app that's on keeps its presets, so it can still be turned off */}
					{app.connectable || mode ? (
						<div className="mt-3">
							<PresetPicker
								label="How people connect"
								presets={availability}
								value={mode ?? "off"}
								disabled={busy}
								onChoose={(next) => {
									// turning on asks nothing; off and switching confirm, as they remove connections
									if (!mode && next !== "off")
										void act(() => api.tools.enable(slug, next));
									else setConfirm(next);
								}}
							/>
						</div>
					) : null}
				</div>
			) : null}

			{mode ? (
				<div className={divider}>
					<b className="font-label text-foreground text-ui">
						{mode === "org" ? "Shared account" : "Your connection"}
					</b>
					<div className="mt-2.5 flex flex-wrap items-center gap-3 rounded-row px-3.5 py-3 shadow-ring">
						<StatusMark mark={connection ? "done" : "idle"} size={18} />
						<span className="flex min-w-[180px] flex-1 flex-col">
							<span className="font-label text-foreground text-ui">
								{connection
									? mode === "org"
										? `Connected for ${app.name}`
										: `Connected as your ${app.name}`
									: "Not connected"}
							</span>
							<span className="text-meta text-muted-foreground">
								{connection
									? mode === "org"
										? "Agents with a grant use this account."
										: "Your own agent can use it."
									: mayConnect
										? `You'll sign in to ${app.name} on a Composio page.`
										: "An admin connects the shared account."}
							</span>
						</span>
						{connection && (mode === "member" || admin) ? (
							<BusyButton
								variant="outline"
								size="sm"
								busy={busy}
								onClick={() => act(() => api.tools.disconnect(connection.id))}
							>
								Disconnect
							</BusyButton>
						) : !connection && mayConnect ? (
							<BusyButton
								size="sm"
								busy={busy}
								saving="Connecting…"
								onClick={() =>
									act(async () => {
										const { redirect_url } = await api.tools.connect(slug);
										window.location.assign(redirect_url);
									})
								}
							>
								Connect {app.name}
							</BusyButton>
						) : null}
					</div>
				</div>
			) : null}

			{mode ? (
				<AccessPicker
					detail={detail}
					admin={admin}
					busy={busy}
					onChoose={(access) => act(() => api.tools.setAccess(slug, access))}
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
				<p className="m-0 border-border border-t-[0.5px] px-5 py-3 text-meta text-muted-foreground leading-normal">
					Agents can look up Composio's skills for {app.name}: tested plans with
					their steps and pitfalls. Each step is still one of the actions above.
				</p>
			) : null}

			{mode ? (
				<div className={divider}>
					<b className="font-label text-foreground text-ui">Who can use it</b>
					<p className="m-0 mt-0.5 text-meta text-muted-foreground">
						{mode === "member"
							? `Each member's own agent can use their own ${app.name}${unasked ? `. ${unasked}` : ", asking each time."} Team bots and other agents need a grant.`
							: `Every agent needs a grant to use the shared ${app.name} account.${unasked ? ` ${unasked}` : ""}`}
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

type Preset = Exclude<ToolAppAccess, "custom">;

/** The three presets people choose from (docs/tools.md 18.1), in the order shown. */
const presets: readonly (readonly [Preset, string, string])[] = [
	["ask", "Ask every time", "Every action asks first."],
	["read", "Read", "Reading runs on its own. Changes ask first."],
	[
		"read_write",
		"Read and write",
		"Reading and changes run on their own. Deletes always ask.",
	],
];

/**
 * What agents may do without asking: one of three presets, with the per-action ticks folded
 * under Customize. Ticking by hand leaves the presets, and the app shows Custom.
 */
function AccessPicker({
	detail,
	admin,
	busy,
	onChoose,
	onSave,
}: {
	detail: ToolAppDetail;
	admin: boolean;
	busy: boolean;
	onChoose: (access: Preset) => void;
	onSave: (tools: string[]) => void;
}) {
	const access = detail.access ?? "ask";
	const [custom, setCustom] = useState(access === "custom");
	// The single actions follow what the core holds: open while custom, folded once a preset
	// took, and still open when a preset failed.
	useEffect(() => setCustom(access === "custom"), [access]);
	const [pending, setPending] = useState<Preset | null>(null);
	const name = detail.app.name;
	const chosen = presets.find(([v]) => v === access);
	return (
		<div className="border-border border-t px-4 py-4">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="flex flex-col gap-0.5">
					<b className="font-label text-foreground text-ui">
						What agents can do on their own
					</b>
					<span className="text-meta text-muted-foreground">
						{admin
							? `Choose how much ${name} work runs without asking you first.`
							: `Admins choose how much ${name} work runs without asking.`}
					</span>
				</div>
				{access === "custom" ? <Chip tone="on">Custom</Chip> : null}
			</div>
			{admin ? (
				// Buttons, not radios: a radio saves on each arrow key, and each save replaces ticks.
				<fieldset
					aria-label="What agents can do on their own"
					className="m-0 mt-3 grid min-w-0 grid-cols-1 gap-2 border-0 p-0 sm:grid-cols-3"
				>
					{presets.map(([value, title, about]) => (
						<button
							key={value}
							type="button"
							aria-pressed={access === value}
							aria-disabled={busy || undefined}
							onClick={() => {
								if (busy || value === access) return;
								// Choosing a preset replaces hand-picked ticks, so that asks first.
								if (access === "custom") setPending(value);
								else onChoose(value);
							}}
							className="flex cursor-pointer flex-col items-start gap-0.5 rounded-row border-0 bg-transparent p-3 text-left shadow-ring transition-[box-shadow] duration-140 ease-finish aria-pressed:shadow-[inset_0_0_0_1.5px_var(--text)] aria-disabled:cursor-default"
						>
							<span className="font-label text-foreground text-ui">
								{title}
							</span>
							<span className="text-meta text-muted-foreground">{about}</span>
						</button>
					))}
				</fieldset>
			) : (
				<p className="m-0 mt-2 text-ui">
					{chosen ? (
						<>
							<b className="font-label">{chosen[1]}.</b> {chosen[2]}
						</>
					) : (
						"Some actions run on their own, picked one by one."
					)}
				</p>
			)}
			{admin ? (
				<button
					type="button"
					aria-expanded={custom}
					onClick={() => setCustom(!custom)}
					className="mt-3 cursor-pointer border-0 bg-transparent p-0 font-label text-meta text-soft-foreground"
				>
					{custom ? "Hide single actions" : "Customize single actions"}
				</button>
			) : null}
			{custom ? (
				<AllowList detail={detail} admin={admin} busy={busy} onSave={onSave} />
			) : null}
			<AlertDialog
				open={pending !== null}
				onOpenChange={(open) => {
					if (!open) setPending(null);
				}}
			>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>Replace your custom choices?</AlertDialogTitle>
						<AlertDialogDescription>
							The actions you ticked one by one are replaced by what “
							{presets.find(([v]) => v === pending)?.[1]}” covers.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel variant="outline">Keep them</AlertDialogCancel>
						<AlertDialogAction
							disabled={busy}
							onClick={() => {
								const p = pending;
								setPending(null);
								if (p) onChoose(p);
							}}
						>
							Replace
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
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
	// While a save is on its way the ticks keep focus but take no change, as BusyButton does.
	const save = (next: string[]) => {
		if (busy) return;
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
		return (
			<div className="flex flex-col gap-1 rounded-section p-3 shadow-ring">
				<div className="mb-1 flex items-center justify-between gap-2">
					<span className="font-label text-ui">
						{title}{" "}
						<span className="font-normal text-muted-foreground tabular-nums">
							{items.length}
						</span>
					</span>
				</div>
				{visible.length === 0 ? (
					<span className="text-meta text-muted-foreground">None.</span>
				) : null}
				{visible.map((a) => {
					const locked = a.column === "destructive";
					const on = !locked && allowed.includes(a.id);
					if (locked)
						return (
							<div
								key={a.id}
								title={a.description}
								className="flex items-center gap-2.5 rounded-item px-1 py-1 text-muted-foreground text-ui"
							>
								<Icon name="lock" size={14} className="flex-none" />
								<span className="min-w-0 flex-1 truncate">{a.name}</span>
								<span className="inline-flex h-[18px] items-center rounded-full bg-state-selected px-1.5 font-label text-meta text-soft-foreground leading-none shadow-hair">
									Always asks
								</span>
							</div>
						);
					return (
						<label
							key={a.id}
							title={a.description}
							className={`flex items-center gap-2.5 rounded-item px-1 py-1 text-ui transition-[background-color] duration-140 ease-finish ${admin ? "cursor-pointer hover:bg-state-hover" : ""}`}
						>
							<input
								type="checkbox"
								checked={on}
								disabled={!admin}
								aria-disabled={busy || undefined}
								onChange={(e) => save(toggled(allowed, a.id, e.target.checked))}
								className="size-3.5 flex-none accent-[var(--text)] aria-disabled:opacity-50"
							/>
							<span className="min-w-0 flex-1 truncate">{a.name}</span>
							{on ? (
								<span className="text-meta text-muted-foreground">No ask</span>
							) : null}
						</label>
					);
				})}
				{!all && items.length > FOLD ? (
					<button
						type="button"
						onClick={() => setOpen({ ...open, [key]: true })}
						className="mt-1 cursor-pointer self-start border-0 bg-transparent p-0 text-meta text-soft-foreground tabular-nums"
					>
						Show all {items.length}
					</button>
				) : null}
			</div>
		);
	};

	return (
		<div className="mt-3">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="flex flex-col gap-0.5">
					<b className="font-label text-foreground text-ui">
						Runs without asking
					</b>
					<span className="text-meta text-muted-foreground">
						{admin
							? `Tick single ${name} actions. Doing so replaces the preset.`
							: `The ${name} actions admins picked to run without asking.`}
					</span>
				</div>
				<span className="text-meta text-muted-foreground tabular-nums">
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
