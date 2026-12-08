import { cn } from "cn";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { BusyButton, FormField } from "#/components/app/form.tsx";
import { Confirm } from "#/components/settings/teams-section.tsx";
import { plain, quietLink, rowLine } from "#/components/team/look.ts";
import { Block } from "#/components/team/team-people.tsx";
import { LoadFailed, Locked } from "#/components/team/team-space.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import {
	ApiError,
	api,
	type TeamMemory as Entry,
	type TeamDetail,
} from "#/lib/api/index.ts";
import { errorText } from "#/lib/errors.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";

/** The core's longest entry, in characters (core/src/tools/memory.rs). */
const MAX_CHARS = 2000;

const READ_ONLY =
	"Only this team's admins and org admins can add to or forget its memory.";

/**
 * The Memory tab (ORY-187): what the team's bots remember. Members read it; its admins and org
 * admins add and forget, and the core decides each change (`can_manage` only spares others the form).
 */
export function TeamMemory({ team }: { team: TeamDetail }) {
	const timeFormat = usePref(clock);
	const [load, setLoad] = useState<Entry[] | { error: unknown } | null>(null);
	// The core may refuse a change even when the page offered it; from then on, read-only.
	const [refused, setRefused] = useState(false);
	const [text, setText] = useState("");
	const [adding, setAdding] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [forgetting, setForgetting] = useState<Entry | null>(null);
	const manage = team.can_manage && !refused;

	const refresh = useCallback(
		() =>
			api.org.team.memory.list(team.id).then(
				(r) => setLoad(r.memories),
				(e: unknown) => setLoad({ error: e }),
			),
		[team.id],
	);
	useEffect(() => {
		void refresh();
	}, [refresh]);

	const failed = (e: unknown) => {
		if (e instanceof ApiError && e.status === 403) setRefused(true);
		return errorText(e);
	};

	const add = async (e: FormEvent) => {
		e.preventDefault();
		if (adding) return;
		if (!text.trim()) {
			setError("Write what its bots should remember.");
			return;
		}
		setAdding(true);
		setError(null);
		try {
			const r = await api.org.team.memory.add(team.id, { text: text.trim() });
			setText("");
			toast(r.duplicate ? "Already remembered" : "Remembered");
			await refresh();
		} catch (err) {
			setError(failed(err));
		} finally {
			setAdding(false);
		}
	};

	if (load === null) return <p className={plain}>Loading…</p>;
	if ("error" in load) {
		if (load.error instanceof ApiError && load.error.status === 403)
			return (
				<Locked>
					Only this team's members and org admins can see its memory.
				</Locked>
			);
		return (
			<LoadFailed
				error={load.error}
				onRetry={() => {
					setLoad(null);
					void refresh();
				}}
			/>
		);
	}

	return (
		<>
			{manage ? null : <Locked>{READ_ONLY}</Locked>}
			<Block id="team-memory-h" title="What its bots remember">
				<p className={cn(plain, "mb-4")}>
					This team's bots use these when they answer, for anyone they work for.
				</p>
				{manage ? (
					<form
						onSubmit={add}
						aria-label="Add to memory"
						className="mb-6 flex flex-col gap-3"
					>
						<FormField
							id="team-memory-text"
							label="Something to remember"
							hint="No passwords or private details: everyone on the team can read it."
							error={error}
						>
							{(control) => (
								<Textarea
									{...control}
									value={text}
									maxLength={MAX_CHARS}
									placeholder="Launch posts go in #launch, and the team lead signs them off."
									onChange={(e) => setText(e.target.value)}
								/>
							)}
						</FormField>
						<BusyButton
							type="submit"
							size="sm"
							busy={adding}
							saving="Saving…"
							className="self-end"
						>
							Remember
						</BusyButton>
					</form>
				) : null}
				{load.length === 0 ? (
					<p className={plain}>
						{manage
							? "Nothing yet. Add what its bots should know about how this team works."
							: "Nothing yet. Team admins add what its bots should know."}
					</p>
				) : (
					<ul className="m-0 flex list-none flex-col p-0">
						{load.map((m) => (
							<li
								key={m.id}
								className={cn("flex min-h-13 items-start gap-3 py-3", rowLine)}
							>
								<div className="flex min-w-0 flex-1 flex-col gap-0.5">
									<span className="whitespace-pre-line text-foreground text-ui [overflow-wrap:anywhere]">
										{m.text}
									</span>
									<small className="text-meta text-muted-foreground">
										Saved {formatWhen(m.saved_at, timeFormat)}
									</small>
								</div>
								{manage ? (
									<button
										type="button"
										aria-label={`Forget "${m.text}"`}
										onClick={() => setForgetting(m)}
										className={cn(quietLink, "mt-0.5 flex-none text-meta")}
									>
										Forget
									</button>
								) : null}
							</li>
						))}
					</ul>
				)}
			</Block>
			<Confirm
				open={forgetting !== null}
				title="Forget this memory?"
				action="Forget"
				run={() =>
					forgetting
						? api.org.team.memory.forget(team.id, forgetting.id)
						: Promise.resolve()
				}
				fail={failed}
				onClose={() => setForgetting(null)}
				onDone={() => {
					setForgetting(null);
					toast("Forgotten");
					// its row is going, so focus goes to the list's heading rather than the page
					document.getElementById("team-memory-h")?.focus();
					void refresh();
				}}
			>
				This team's bots stop using it right away. This can't be undone.
			</Confirm>
		</>
	);
}
