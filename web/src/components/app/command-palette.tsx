import { useNavigate } from "@tanstack/react-router";
import {
	type KeyboardEvent,
	type Ref,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { Icon, type IconName } from "#/components/icons/icon.tsx";
import {
	isSettingsSection,
	type SettingsSection,
	settingsGroups,
} from "#/components/settings/settings-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Dialog, DialogContent, DialogTitle } from "#/components/ui/dialog.tsx";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupInput,
} from "#/components/ui/input-group.tsx";
import { Kbd } from "#/components/ui/kbd.tsx";
import { type SearchResultType, track } from "#/lib/analytics.ts";
import {
	api,
	type Conversation,
	type DirectoryNode,
	type Team,
} from "#/lib/api/index.ts";
import { titleTags } from "#/lib/conversation.ts";
import { nodeHint, nodeName } from "#/lib/directory.ts";
import { kindLabel } from "#/lib/grants.ts";
import { roleLabel } from "#/lib/people.ts";
import { clock, formatTime, usePref } from "#/lib/preferences.ts";
import { useShortcut } from "#/lib/shortcuts.ts";

/** What the palette searches, said the same on its box and on every button that opens it. */
export const SEARCH_LABEL = "Search chats, teams, people and agents";

/** The directory's longest mention (core/src/directory `Mention`). */
const MAX_QUERY = 64;
/** Chats shown, recent or found; the Chats page lists the rest. */
const CHATS = 6;

/** Where a result goes: a page, a settings section, or the directory card for what has no page. */
type Go =
	| { to: "/" | "/needs-you" | "/agent/chats" | "/activity" | "/agent" }
	| { to: "/agent/$conversationId"; params: { conversationId: string } }
	| { to: "/teams/$teamId"; params: { teamId: string } }
	| { to: "/agent"; search: { with: string } }
	| { settings: SettingsSection }
	| { card: DirectoryNode };

type Result = {
	key: string;
	type: SearchResultType;
	label: string;
	hint?: string;
	icon: IconName;
	go: Go;
};

type Group = { id: string; label: string; items: Result[] };

/** What the core found for one query; `q` is null until the first answer. */
type Found = {
	q: string | null;
	chats: Conversation[];
	people: DirectoryNode[];
	failed: boolean;
};
const nothing: Found = { q: null, chats: [], people: [], failed: false };

const page = (
	key: string,
	label: string,
	icon: IconName,
	to: "/" | "/needs-you" | "/agent/chats" | "/activity",
): Result => ({ key: `page:${key}`, type: "page", label, icon, go: { to } });

const places: Result[] = [
	page("home", "Home", "home", "/"),
	page("needs-you", "Needs you", "shield-check", "/needs-you"),
	page("chats", "Chats", "chat", "/agent/chats"),
	page("activity", "Activity", "activity", "/activity"),
];

/** The built settings sections, each a page that opens Settings on it. */
const settingsPages = (org: string): Result[] =>
	settingsGroups(org).flatMap((g) =>
		g.sections.flatMap((s): Result[] => {
			const section = s.id;
			return isSettingsSection(section)
				? [
						{
							key: `settings:${section}`,
							type: "page",
							label: s.label,
							hint: "Settings",
							icon: s.icon,
							go: { settings: section },
						},
					]
				: [];
		}),
	);

const matches = (text: string | undefined, q: string) =>
	text?.toLowerCase().includes(q.toLowerCase()) ?? false;

/** `tag` tells it from another chat of the same name (titleTags). */
const chatResult = (c: Conversation, tag?: string): Result => ({
	key: `chat:${c.id}`,
	type: "chat",
	label: c.title,
	hint: [tag, c.pinned && "Pinned"].filter(Boolean).join(" · ") || undefined,
	icon: "chat",
	go: { to: "/agent/$conversationId", params: { conversationId: c.id } },
});

const teamResult = (t: Team): Result => ({
	key: `team:${t.id}`,
	type: "team",
	label: t.name,
	icon: "users",
	go: { to: "/teams/$teamId", params: { teamId: t.id } },
});

/** A person opens the directory card; an agent, yours or anyone's, opens its profile. */
function nodeResult(n: DirectoryNode, viewer: string): Result {
	const base = {
		key: `${n.kind}:${n.id}`,
		label: nodeName(n),
		hint: nodeHint(n) || undefined,
	};
	if (n.kind === "member")
		return { ...base, type: "person", icon: "user", go: { card: n } };
	const own = n.agent_kind === "personal" && n.owner?.id === viewer;
	// agents have no page: yours and team bots open a chat; someone else's agent shows its card
	return {
		...base,
		type: "agent",
		icon: own ? "agent" : "bot",
		go: own
			? { to: "/agent" }
			: n.agent_kind === "team"
				? { to: "/agent", search: { with: n.id } }
				: { card: n },
	};
}

/** Chats, Teams, People and agents, then Pages; with nothing typed, recent chats and the main pages. */
function resultGroups(
	q: string,
	found: Found,
	teams: Team[],
	viewer: string,
	org: string,
	when: (iso: string) => string,
): Group[] {
	const chats = found.chats.slice(0, CHATS);
	const tags = titleTags(chats, when);
	const groups: Group[] = [
		{
			id: "chats",
			label: q ? "Chats" : "Recent chats",
			items: chats.map((c) => chatResult(c, tags.get(c.id))),
		},
		{
			id: "teams",
			label: "Teams",
			items: q ? teams.filter((t) => matches(t.name, q)).map(teamResult) : [],
		},
		{
			id: "people",
			label: "People and agents",
			// teams come from the org's list above, so none is listed twice
			items: q
				? found.people
						.filter((n) => n.kind !== "team")
						.map((n) => nodeResult(n, viewer))
				: [],
		},
		{
			id: "pages",
			label: "Pages",
			items: q
				? [...places, ...settingsPages(org)].filter(
						(p) => matches(p.label, q) || matches(p.hint, q),
					)
				: places,
		},
	];
	return groups.filter((g) => g.items.length > 0);
}

const plural = (n: number) =>
	n === 0 ? "No results" : n === 1 ? "1 result" : `${n} results`;

/** The palette's open state, toggled by ⌘K or Ctrl+K anywhere in the app. */
export function useCommandPalette() {
	const [open, setOpen] = useState(false);
	useShortcut("k", () => setOpen((o) => !o));
	return { open, onOpenChange: setOpen };
}

/**
 * Search across chats, teams, people, agents and pages, opened with ⌘K or the sidebar's Search.
 * Arrow keys move, Enter opens, Esc closes. Its events carry the result's type, never the query.
 */
export function CommandPalette({
	open,
	onOpenChange,
	viewer,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	viewer: { person: { id: string }; org: { name: string } };
}) {
	const navigate = useNavigate();
	const id = useId();
	const [query, setQuery] = useState("");
	const [found, setFound] = useState<Found>(nothing);
	const [teams, setTeams] = useState<Team[]>([]);
	const [active, setActive] = useState(0);
	const [card, setCard] = useState<DirectoryNode | null>(null);
	const box = useRef<HTMLInputElement>(null);
	const back = useRef<HTMLButtonElement>(null);
	const timeFormat = usePref(clock);
	const q = query.trim();

	// Each opening starts empty, before it paints, so the last search never flashes up.
	const [shown, setShown] = useState(open);
	if (open !== shown) {
		setShown(open);
		if (open) {
			setQuery("");
			setFound(nothing);
			setActive(0);
			setCard(null);
		}
	}

	useEffect(() => {
		if (!open) return;
		track("search_opened");
		let live = true;
		api.org.teams().then(
			(r) => {
				if (live) setTeams(r.items);
			},
			// the Teams group stays empty; the rest still searches
			() => {
				if (live) setTeams([]);
			},
		);
		return () => {
			live = false;
		};
	}, [open]);

	// ponytail: a stale answer is dropped, not aborted; the api client takes no AbortSignal.
	useEffect(() => {
		if (!open) return;
		let live = true;
		// a short pause while typing, so each key doesn't ask the core
		const t = setTimeout(
			async () => {
				const [chats, people] = await Promise.allSettled([
					api.conversations.list({ q: q || undefined }),
					q ? api.directory.search(q) : Promise.resolve({ items: [] }),
				]);
				if (!live) return;
				setFound({
					q,
					chats: chats.status === "fulfilled" ? chats.value.items : [],
					people: people.status === "fulfilled" ? people.value.items : [],
					failed: chats.status === "rejected" || people.status === "rejected",
				});
			},
			q ? 200 : 0,
		);
		return () => {
			live = false;
			clearTimeout(t);
		};
	}, [open, q]);

	// focus follows the view: the card's Back, or the search box again
	useEffect(() => {
		(card ? back : box).current?.focus();
	}, [card]);

	const groups = resultGroups(
		q,
		found,
		teams,
		viewer.person.id,
		viewer.org.name,
		(iso) => formatTime(iso, timeFormat),
	);
	const items = groups.flatMap((g) => g.items);
	const current = items.length ? Math.min(active, items.length - 1) : -1;
	const optionId = (i: number) => `${id}-option-${i}`;
	const searching = found.q !== q;

	useEffect(() => {
		if (current >= 0)
			document
				.getElementById(optionId(current))
				?.scrollIntoView?.({ block: "nearest" });
	});

	const choose = (r: Result) => {
		track("search_result_opened", { type: r.type });
		const go = r.go;
		if ("card" in go) {
			setCard(go.card);
			return;
		}
		onOpenChange(false);
		if ("settings" in go)
			void navigate({
				to: ".",
				search: (prev) => ({ ...prev, settings: go.settings }),
			});
		else void navigate(go);
	};

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			if (!items.length) return;
			const step = e.key === "ArrowDown" ? 1 : -1;
			setActive((current + step + items.length) % items.length);
		} else if (e.key === "Enter" && current >= 0) {
			e.preventDefault();
			choose(items[current]);
		}
	};

	let index = 0;
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				showCloseButton={false}
				// opened from the keyboard many times a day, so it appears at once
				instant
				initialFocus={box}
				className="top-[12dvh] w-[560px] translate-y-0 rounded-[20px]"
			>
				<DialogTitle className="sr-only">Search</DialogTitle>
				{card ? (
					<DirectoryCard
						node={card}
						backRef={back}
						onBack={() => setCard(null)}
					/>
				) : (
					<>
						<div className="flex-none p-2">
							<InputGroup>
								<InputGroupAddon>
									<Icon name="search" size={16} />
								</InputGroupAddon>
								<InputGroupInput
									ref={box}
									role="combobox"
									aria-label={SEARCH_LABEL}
									aria-autocomplete="list"
									aria-expanded={items.length > 0}
									aria-controls={`${id}-list`}
									aria-activedescendant={
										current >= 0 ? optionId(current) : undefined
									}
									autoComplete="off"
									spellCheck={false}
									maxLength={MAX_QUERY}
									placeholder={SEARCH_LABEL}
									value={query}
									onChange={(e) => {
										setQuery(e.target.value);
										setActive(0);
									}}
									onKeyDown={onKeyDown}
								/>
								<InputGroupAddon align="inline-end" className="max-sm:hidden">
									<Kbd>Esc</Kbd>
								</InputGroupAddon>
							</InputGroup>
						</div>
						{/* the fade says there is more below; the bottom padding keeps the last row clear of it */}
						<div className="max-h-[min(420px,60dvh)] scroll-pt-2 scroll-pb-6 overflow-y-auto px-2 pb-6 [mask-image:linear-gradient(to_bottom,#000_calc(100%-24px),transparent)]">
							<div
								id={`${id}-list`}
								role="listbox"
								aria-label="Results"
								className="flex flex-col gap-2"
							>
								{groups.map((g) => (
									// biome-ignore lint/a11y/useSemanticElements: a listbox's group of options; a fieldset can't sit in one
									<div
										key={g.id}
										role="group"
										aria-labelledby={`${id}-${g.id}`}
										className="flex flex-col gap-0.5"
									>
										<div
											id={`${id}-${g.id}`}
											className="px-2.5 pt-1 pb-0.5 text-meta text-muted-foreground"
										>
											{g.label}
										</div>
										{g.items.map((r) => {
											const i = index++;
											return (
												// biome-ignore lint/a11y/useKeyWithClickEvents: keys reach options through the combobox (aria-activedescendant)
												<div
													key={r.key}
													id={optionId(i)}
													role="option"
													aria-selected={i === current}
													tabIndex={-1}
													// keeps focus in the search box
													onMouseDown={(e) => e.preventDefault()}
													onMouseMove={() => {
														if (i !== current) setActive(i);
													}}
													onClick={() => choose(r)}
													className="flex min-h-9 cursor-pointer items-center gap-2.5 rounded-item px-2.5 py-1.5 text-ui transition-[background-color] duration-120 ease-finish aria-selected:bg-state-selected [&_svg]:text-muted-foreground"
												>
													<Icon
														name={r.icon}
														size={16}
														strokeWidth={1.8}
														className="flex-none"
													/>
													<span
														data-slot="result-label"
														className="min-w-0 flex-1 truncate"
													>
														{r.label}
													</span>
													{r.hint ? (
														<span className="max-w-[45%] flex-none truncate text-meta text-muted-foreground">
															{r.hint}
														</span>
													) : null}
												</div>
											);
										})}
									</div>
								))}
							</div>
							{items.length === 0 ? (
								<p className="m-0 px-2.5 py-6 text-center text-ui text-muted-foreground">
									{searching
										? "Searching…"
										: found.failed
											? "Search isn't working right now. Try again in a moment."
											: "No results"}
								</p>
							) : found.failed && !searching ? (
								<p className="m-0 px-2.5 pt-2 text-meta text-muted-foreground">
									Some results couldn't load.
								</p>
							) : null}
						</div>
						<output className="sr-only">
							{searching ? "" : plural(items.length)}
						</output>
					</>
				)}
			</DialogContent>
		</Dialog>
	);
}

// ponytail: people have no page yet, so the card shows what the directory knows about them.
function DirectoryCard({
	node,
	backRef,
	onBack,
}: {
	node: DirectoryNode;
	backRef: Ref<HTMLButtonElement>;
	onBack: () => void;
}) {
	const hint = nodeHint(node);
	const kind =
		node.kind === "member" && node.role
			? `${kindLabel.member} · ${roleLabel[node.role]}`
			: kindLabel[node.kind];
	return (
		<section aria-label={nodeName(node)} className="flex flex-col gap-4 p-5">
			<div className="flex items-center gap-3">
				<span className="grid size-10 flex-none place-items-center rounded-full bg-selected shadow-ring">
					<Icon
						name={node.kind === "member" ? "user" : "bot"}
						size={20}
						strokeWidth={1.8}
					/>
				</span>
				<div className="flex min-w-0 flex-col">
					<p className="m-0 truncate font-label text-body">{nodeName(node)}</p>
					<p className="m-0 text-meta text-muted-foreground">{kind}</p>
				</div>
			</div>
			{hint ? (
				<p className="m-0 text-ui text-soft-foreground">
					<span className="text-muted-foreground">
						{node.kind === "member" ? "Teams: " : "Belongs to: "}
					</span>
					{hint}
				</p>
			) : null}
			<Button
				ref={backRef}
				type="button"
				variant="outline"
				className="self-start"
				onClick={onBack}
			>
				<Icon name="arrow-left" size={16} />
				Back to results
			</Button>
		</section>
	);
}
