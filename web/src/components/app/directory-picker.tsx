import { type KeyboardEvent, type Ref, useEffect, useState } from "react";
import { InlineError } from "#/components/app/form.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import {
	api,
	type DirectoryKind,
	type DirectoryNode,
} from "#/lib/api/index.ts";
import { nodeHint, nodeKey, nodeName } from "#/lib/directory.ts";
import { errorText } from "#/lib/errors.ts";
import { kindLabel } from "#/lib/grants.ts";

type Found =
	| { state: "idle" }
	| { state: "searching" }
	| { state: "found"; items: DirectoryNode[] }
	| { state: "failed"; message: string };

/** The core's longest mention (core/src/directory `Mention`). */
const MAX_QUERY = 64;

const plural = (n: number) =>
	n === 0 ? "No results" : n === 1 ? "1 result" : `${n} results`;

/**
 * Finds a person, team or agent anywhere in the org through the directory search: a combobox whose
 * results list stays in view below it. Arrow keys move, Enter or a click chooses; the choice stays
 * listed first whatever is searched next.
 */
export function DirectoryPicker({
	ref,
	id,
	label,
	placeholder,
	kind,
	exclude,
	value,
	onChange,
	error,
}: {
	/** The search box, for a form that puts focus back on it after an error. */
	ref?: Ref<HTMLInputElement>;
	/** The search box's id; the list and options build theirs from it. */
	id: string;
	label: string;
	placeholder: string;
	/** Only this kind; every kind when left out. */
	kind?: DirectoryKind;
	/** `kind:id` keys not to offer, such as people already in the team. */
	exclude?: ReadonlySet<string>;
	value: DirectoryNode | null;
	onChange: (node: DirectoryNode) => void;
	/** What's wrong with the choice, said under the picker as a form field's error is. */
	error?: string | null;
}) {
	const [query, setQuery] = useState("");
	const [found, setFound] = useState<Found>({ state: "idle" });
	const [active, setActive] = useState(-1);
	// Bumped by Try again, so the same query is searched once more.
	const [attempt, setAttempt] = useState(0);
	const q = query.trim();

	// biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` re-runs the search on Try again
	useEffect(() => {
		setActive(-1);
		if (!q) {
			setFound({ state: "idle" });
			return;
		}
		setFound({ state: "searching" });
		let live = true;
		// a short pause, so each keystroke doesn't ask the core
		const t = setTimeout(async () => {
			try {
				const { items } = await api.directory.search(q, kind);
				if (live) setFound({ state: "found", items });
			} catch (e) {
				if (live)
					setFound({
						state: "failed",
						message: errorText(e),
					});
			}
		}, 200);
		return () => {
			live = false;
			clearTimeout(t);
		};
	}, [q, kind, attempt]);

	const results =
		found.state === "found"
			? found.items.filter((n) => !exclude?.has(nodeKey(n)))
			: [];
	const chosen = value ? nodeKey(value) : null;
	const shown =
		value && !results.some((n) => nodeKey(n) === chosen)
			? [value, ...results]
			: results;
	const optionId = (i: number) => `${id}-option-${i}`;
	const activeId =
		active >= 0 && active < shown.length ? optionId(active) : undefined;

	useEffect(() => {
		if (activeId)
			document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
	}, [activeId]);

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (shown.length === 0) return;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const step = e.key === "ArrowDown" ? 1 : -1;
			setActive((i) =>
				i < 0 || i >= shown.length
					? step > 0
						? 0
						: shown.length - 1
					: (i + step + shown.length) % shown.length,
			);
		} else if (e.key === "Enter" && activeId) {
			// chooses rather than sending the form
			e.preventDefault();
			onChange(shown[active]);
		}
	};

	const note = "m-0 px-2.5 py-2 text-[12.5px] text-muted-foreground";
	return (
		<div className="flex flex-col gap-2">
			<label
				id={`${id}-label`}
				htmlFor={id}
				className="font-semibold text-[12.5px]"
			>
				{label}
			</label>
			<Input
				ref={ref}
				id={id}
				aria-invalid={error ? true : undefined}
				aria-describedby={error ? `${id}-error` : undefined}
				role="combobox"
				aria-autocomplete="list"
				aria-expanded={shown.length > 0}
				aria-controls={`${id}-list`}
				aria-activedescendant={activeId}
				autoComplete="off"
				maxLength={MAX_QUERY}
				placeholder={placeholder}
				value={query}
				onChange={(e) => setQuery(e.target.value)}
				onKeyDown={onKeyDown}
				className="h-10"
			/>
			<div className="max-h-44 overflow-y-auto rounded-[14px] p-1 shadow-[inset_0_0_0_1px_var(--border-quiet)]">
				<div
					id={`${id}-list`}
					role="listbox"
					aria-labelledby={`${id}-label`}
					className="flex flex-col gap-0.5"
				>
					{shown.map((n, i) => {
						const hint = nodeHint(n);
						const selected = nodeKey(n) === chosen;
						return (
							// biome-ignore lint/a11y/useKeyWithClickEvents: keys reach options through the combobox (aria-activedescendant)
							<div
								key={nodeKey(n)}
								id={optionId(i)}
								role="option"
								aria-selected={selected}
								// focus stays in the search box; never a tab stop of its own
								tabIndex={-1}
								// keeps focus in the search box
								onMouseDown={(e) => e.preventDefault()}
								onClick={() => {
									setActive(i);
									onChange(n);
								}}
								className={`flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-[13px] hover:bg-hover aria-selected:bg-hover ${i === active ? "bg-hover ring-2 ring-ring/50 ring-inset" : ""}`}
							>
								<span className="flex min-w-0 flex-1 flex-col">
									<span className="truncate">{nodeName(n)}</span>
									{hint ? (
										<span className="truncate text-[11.5px] text-muted-foreground">
											{hint}
										</span>
									) : null}
								</span>
								<span className="text-[11.5px] text-muted-foreground">
									{kindLabel[n.kind]}
								</span>
								{selected ? <Icon name="check" size={14} /> : null}
							</div>
						);
					})}
				</div>
				{found.state === "idle" && shown.length === 0 ? (
					<p className={note}>Type a name to search.</p>
				) : found.state === "searching" ? (
					<p className={note}>Searching…</p>
				) : found.state === "found" && results.length === 0 ? (
					<p className={note}>
						{exclude?.size ? "No one else matches." : "No one matches."}
					</p>
				) : found.state === "failed" ? (
					<div className="flex flex-wrap items-center gap-2 px-2.5 py-2">
						<p
							role="alert"
							className="m-0 flex-1 text-[12.5px] text-danger-foreground"
						>
							{found.message}
						</p>
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={() => setAttempt((n) => n + 1)}
						>
							Try again
						</Button>
					</div>
				) : null}
			</div>
			<output className="sr-only">
				{found.state === "found" ? plural(results.length) : ""}
			</output>
			<InlineError id={`${id}-error`}>{error}</InlineError>
		</div>
	);
}
