import {
	type KeyboardEvent,
	type RefObject,
	type SyntheticEvent,
	useEffect,
	useState,
} from "react";
import { track } from "#/lib/analytics.ts";
import { type Agent, api, type DirectoryNode } from "#/lib/api/index.ts";
import { nodeHint, nodeKey, nodeName } from "#/lib/directory.ts";
import { errorText } from "#/lib/errors.ts";
import { insertPick, mentionAt, type Pick, pickable } from "#/lib/mention.ts";

type Found =
	| { state: "idle" }
	| { state: "searching" }
	| { state: "found"; items: DirectoryNode[] }
	| { state: "failed"; message: string };

/**
 * The @ picker of a one-line box: typing `@` and a name lists the people and team bots the viewer
 * may ask, from the directory search and the core's own list of usable agents. Arrow keys move,
 * Enter or Tab picks, Escape closes. Returns what the input spreads and the list to show under it.
 */
export function useMentionPicker({
	id,
	inputRef,
	value,
	onChange,
	onPick,
	picked,
}: {
	/** The list's id; options build theirs from it. */
	id: string;
	inputRef: RefObject<HTMLInputElement | null>;
	value: string;
	onChange: (value: string) => void;
	onPick: (pick: Pick) => void;
	/** Names already picked, so a finished mention doesn't reopen the list. */
	picked: string[];
}) {
	const [caret, setCaret] = useState(0);
	// Escape, a blur or a pick closes the list until the next keystroke.
	const [closed, setClosed] = useState(false);
	const [found, setFound] = useState<Found>({ state: "idle" });
	const [usable, setUsable] = useState<Agent[] | null>(null);
	const [active, setActive] = useState(0);
	const token = closed ? null : mentionAt(value, caret, picked);
	const open = token !== null;
	const q = token?.query.trim() ?? "";

	// The core's list of agents the viewer may use, asked once; until it answers no bot is offered.
	useEffect(() => {
		if (!open || usable !== null) return;
		let live = true;
		api
			.agents()
			.then((r) => live && setUsable(r.items))
			// ponytail: people stay offered; bots come back on the next page load
			.catch(() => live && setUsable([]));
		return () => {
			live = false;
		};
	}, [open, usable]);

	useEffect(() => {
		setActive(0);
		if (!q) {
			setFound({ state: "idle" });
			return;
		}
		setFound({ state: "searching" });
		let live = true;
		// a short pause, so each keystroke doesn't ask the core
		const t = setTimeout(async () => {
			try {
				const { items } = await api.directory.search(q);
				if (live) setFound({ state: "found", items });
			} catch (e) {
				if (live) setFound({ state: "failed", message: errorText(e) });
			}
		}, 150);
		return () => {
			live = false;
			clearTimeout(t);
		};
	}, [q]);

	const shown =
		open && found.state === "found" ? pickable(found.items, usable ?? []) : [];
	const optionId = (i: number) => `${id}-option-${i}`;
	const activeId = shown[active] ? optionId(active) : undefined;

	const choose = (n: DirectoryNode) => {
		if (!token) return;
		const name = nodeName(n);
		const next = insertPick(value, token.start, caret, name);
		onChange(next.text);
		onPick({ kind: n.kind === "agent" ? "agent" : "member", id: n.id, name });
		track("mention_picked", { kind: n.kind === "agent" ? "bot" : "person" });
		setCaret(next.caret);
		setClosed(true);
		// after React writes the new value, so the caret lands after the name
		requestAnimationFrame(() =>
			inputRef.current?.setSelectionRange(next.caret, next.caret),
		);
	};

	const readCaret = (e: SyntheticEvent<HTMLInputElement>) =>
		setCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);

	/** True when the key was the picker's, so the box does nothing more with it. */
	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): boolean => {
		// an IME's Enter confirms the composed name, not a pick
		if (!open || e.nativeEvent.isComposing) return false;
		if (e.key === "Escape") {
			e.preventDefault();
			setClosed(true);
			return true;
		}
		if (shown.length === 0) return false;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const step = e.key === "ArrowDown" ? 1 : -1;
			setActive((i) => (i + step + shown.length) % shown.length);
			return true;
		}
		if ((e.key === "Enter" || e.key === "Tab") && shown[active]) {
			// picks rather than sending the form or leaving the box
			e.preventDefault();
			choose(shown[active]);
			return true;
		}
		return false;
	};

	const inputProps = {
		role: "combobox",
		"aria-autocomplete": "list",
		"aria-expanded": open,
		"aria-controls": open ? `${id}-list` : undefined,
		"aria-activedescendant": activeId,
		autoComplete: "off",
		onSelect: readCaret,
		onBlur: () => setClosed(true),
		onInput: (e: SyntheticEvent<HTMLInputElement>) => {
			readCaret(e);
			setClosed(false);
		},
	} as const;

	const note = "m-0 px-2.5 py-2 text-ui text-muted-foreground";
	const list = open ? (
		<div className="absolute inset-x-0 top-full z-30 mt-2 max-h-72 overflow-y-auto rounded-card bg-popover p-1 text-popover-foreground rim-glass">
			<div
				id={`${id}-list`}
				role="listbox"
				aria-label="People and bots to ask"
				className="flex flex-col gap-0.5"
			>
				{shown.map((n, i) => {
					const hint = nodeHint(n);
					return (
						// biome-ignore lint/a11y/useKeyWithClickEvents: keys reach options through the combobox (aria-activedescendant)
						<div
							key={nodeKey(n)}
							id={optionId(i)}
							role="option"
							aria-selected={i === active}
							tabIndex={-1}
							// keeps focus in the box
							onMouseDown={(e) => e.preventDefault()}
							onClick={() => choose(n)}
							className="tap-target flex cursor-pointer items-center gap-2.5 rounded-item px-2.5 py-2 text-ui transition-[background-color] duration-140 ease-finish hover:bg-state-hover aria-selected:bg-state-hover"
						>
							<span className="flex min-w-0 flex-1 flex-col">
								<span className="truncate">{nodeName(n)}</span>
								{hint ? (
									<span className="truncate text-meta text-muted-foreground">
										{hint}
									</span>
								) : null}
							</span>
							<span className="text-meta text-muted-foreground">
								{n.kind === "agent" ? "Bot" : "Person"}
							</span>
						</div>
					);
				})}
			</div>
			{found.state === "idle" ? (
				<p className={note}>Type a name to ask a teammate or a team bot.</p>
			) : found.state === "searching" ? (
				<p className={note}>Searching…</p>
			) : found.state === "found" && shown.length === 0 ? (
				<p className={note}>No one you can ask matches.</p>
			) : found.state === "failed" ? (
				<p
					role="alert"
					className="m-0 px-2.5 py-2 text-danger-foreground text-ui"
				>
					{found.message}
				</p>
			) : null}
		</div>
	) : null;

	return { inputProps, onKeyDown, list };
}
