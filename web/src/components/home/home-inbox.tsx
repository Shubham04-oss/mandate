import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { DirectoryPicker } from "#/components/app/directory-picker.tsx";
import { BusyButton } from "#/components/app/form.tsx";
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
	ApiError,
	api,
	type DirectoryNode,
	type HomeInbox,
	type HomeInboxApp,
	type HomeInboxItem,
} from "#/lib/api/index.ts";
import { errorText } from "#/lib/errors.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";

const appName: Record<HomeInboxApp, string> = {
	slack: "Slack",
	gmail: "Gmail",
	linear: "Linear",
	github: "GitHub",
};
const apps = Object.keys(appName) as HomeInboxApp[];

const focusRing =
	"outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-0";
const rowRule = "shadow-[0_-0.5px_0_var(--hair)] first:shadow-none";
// how long a settled row takes to fold away
const EXIT_MS = 160;

/** The open items, held by the feed so switching tabs doesn't bring settled ones back. */
export function useHomeInbox(initial: HomeInbox | null) {
	const [items, setItems] = useState(initial?.items ?? null);
	const [retrying, setRetrying] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const retry = async () => {
		setRetrying(true);
		try {
			setItems((await api.homeInbox.list()).items);
			setError(null);
		} catch (e) {
			setError(errorText(e));
		}
		setRetrying(false);
	};
	const remove = (id: string) =>
		setItems((is) => is?.filter((i) => i.id !== id) ?? null);
	return { items, retrying, error, retry, remove };
}

/**
 * What came in from the person's apps (ORY-243): filter by app, mark one done, or hand it to an
 * agent in a new chat. A settled row folds away.
 */
export function InboxPanel({
	inbox,
	now,
}: {
	inbox: ReturnType<typeof useHomeInbox>;
	now: Date;
}) {
	const timeFormat = usePref(clock);
	const navigate = useNavigate();
	const [app, setApp] = useState<HomeInboxApp | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [leaving, setLeaving] = useState<string[]>([]);
	const [handing, setHanding] = useState<HomeInboxItem | null>(null);
	const list = useRef<HTMLUListElement>(null);

	if (!inbox.items)
		return (
			<div className="flex flex-wrap items-center gap-3 py-4">
				<p role="alert" className="m-0 flex-1 text-muted-foreground text-ui">
					{inbox.error ?? "Your inbox didn't load."}
				</p>
				<BusyButton
					variant="outline"
					size="sm"
					busy={inbox.retrying}
					saving="Trying…"
					onClick={() => void inbox.retry()}
				>
					Try again
				</BusyButton>
			</div>
		);

	const present = apps.filter((a) => inbox.items?.some((i) => i.app === a));
	// a filter whose last item was settled falls back to all
	const shown = app && present.includes(app) ? app : null;
	const items = inbox.items.filter((i) => !shown || i.app === shown);

	const leave = (id: string) => {
		const rows = [
			...(list.current?.querySelectorAll<HTMLElement>("li[data-item]") ?? []),
		];
		const k = rows.findIndex((r) => r.dataset.item === id);
		const had = rows[k]?.contains(document.activeElement) ?? false;
		const free = (r: HTMLElement) => !r.hasAttribute("inert");
		const next =
			rows.slice(k + 1).find(free) ?? rows.slice(0, k).reverse().find(free);
		setLeaving((l) => [...l, id]);
		setTimeout(() => {
			inbox.remove(id);
			setLeaving((l) => l.filter((x) => x !== id));
			// focus stays in the list rather than falling to the page
			if (had) next?.querySelector("button")?.focus();
		}, EXIT_MS);
	};

	const done = async (item: HomeInboxItem) => {
		setBusy(item.id);
		try {
			await api.homeInbox.done(item.id);
			toast("Marked done.");
			leave(item.id);
		} catch (e) {
			// settled elsewhere already: it leaves all the same
			if (e instanceof ApiError && e.status === 409) leave(item.id);
			else toast.error(errorText(e));
		}
		setBusy(null);
	};

	const handed = (item: HomeInboxItem, conversation: string, to: string) => {
		setHanding(null);
		toast(`Handed to ${to}.`, {
			action: {
				label: "Open the chat",
				onClick: () =>
					void navigate({
						to: "/agent/$conversationId",
						params: { conversationId: conversation },
					}),
			},
		});
		leave(item.id);
	};

	return (
		<>
			{present.length > 1 ? (
				<fieldset className="m-0 flex flex-wrap gap-x-4 gap-y-1 border-0 p-0 pt-3 pb-1">
					<legend className="sr-only">Show</legend>
					{[null, ...present].map((a) => (
						<button
							key={a ?? "all"}
							type="button"
							aria-pressed={shown === a}
							onClick={() => setApp(a)}
							className={`h-7 cursor-pointer border-0 bg-transparent p-0 font-label text-ui transition-[color] duration-140 ease-finish ${shown === a ? "text-foreground" : "text-muted-foreground hover:text-soft-foreground"} ${focusRing}`}
						>
							{a ? appName[a] : "All"}
						</button>
					))}
				</fieldset>
			) : null}
			{items.length ? (
				<ul ref={list} className="m-0 list-none p-0">
					{items.map((item) => {
						const out = leaving.includes(item.id);
						const title = item.subject ?? item.text;
						const line = item.note ?? (item.subject ? item.text : null);
						return (
							<li
								key={item.id}
								data-item={item.id}
								inert={out}
								className={`grid transition-[grid-template-rows,opacity] duration-160 ease-finish ${out ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]"} ${rowRule}`}
							>
								<div className="min-h-0 overflow-hidden">
									<div className="flex flex-col gap-3 py-3.5 sm:flex-row sm:items-center sm:gap-4">
										<div className="min-w-0 flex-1">
											<p className="m-0 flex gap-1.5 text-meta text-muted-foreground">
												<span className="min-w-0 truncate">
													{appName[item.app]}
													{item.from ? ` · ${item.from}` : ""}
												</span>
												<span className="ml-auto flex-none tabular-nums">
													{formatWhen(item.received_at, timeFormat, now)}
												</span>
											</p>
											{item.url ? (
												<a
													href={item.url}
													target="_blank"
													rel="noreferrer"
													title={title}
													className={`mt-0.5 block truncate font-medium text-[14px] text-foreground no-underline hover:underline ${focusRing}`}
												>
													{title}
												</a>
											) : (
												<p className="m-0 mt-0.5 truncate font-medium text-[14px] text-foreground">
													{title}
												</p>
											)}
											{line ? (
												<p className="m-0 mt-0.5 line-clamp-2 text-meta text-muted-foreground">
													{line}
												</p>
											) : null}
										</div>
										<div className="flex flex-none gap-2">
											<BusyButton
												variant="outline"
												size="sm"
												busy={busy === item.id}
												onClick={() => void done(item)}
											>
												Done<span className="sr-only">: {title}</span>
											</BusyButton>
											<Button
												variant="ghost"
												size="sm"
												onClick={() => setHanding(item)}
											>
												Hand to…<span className="sr-only"> {title}</span>
											</Button>
										</div>
									</div>
								</div>
							</li>
						);
					})}
				</ul>
			) : (
				<p className="m-0 py-4 text-muted-foreground text-ui">
					You're all caught up.
				</p>
			)}
			{handing ? (
				<HandDialog
					item={handing}
					onClose={() => setHanding(null)}
					onHanded={(conversation, to) => handed(handing, conversation, to)}
				/>
			) : null}
		</>
	);
}

/** Picks the agent to take an item over; none picked hands it to your own. */
function HandDialog({
	item,
	onClose,
	onHanded,
}: {
	item: HomeInboxItem;
	onClose: () => void;
	onHanded: (conversation: string, to: string) => void;
}) {
	const id = useId();
	const [who, setWho] = useState<DirectoryNode | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const submit = async (e: FormEvent) => {
		e.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const r = await api.homeInbox.hand(item.id, who?.id);
			onHanded(r.conversation, who?.name ?? "your agent");
		} catch (err) {
			setBusy(false);
			setError(errorText(err));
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
						<DialogTitle>Hand to an agent</DialogTitle>
						<DialogDescription>
							It picks up “{item.subject ?? item.text}” in a new chat.
						</DialogDescription>
					</DialogHeader>
					<form id={`${id}-form`} onSubmit={submit}>
						<DirectoryPicker
							id={`${id}-agent`}
							label="Agent"
							placeholder="Search agents"
							kind="agent"
							value={who}
							onChange={(n) => {
								setWho(n);
								setError(null);
							}}
							error={error}
						/>
					</form>
					<DialogFooter className="justify-end">
						<Button type="button" variant="outline" onClick={onClose}>
							Cancel
						</Button>
						<BusyButton
							type="submit"
							form={`${id}-form`}
							busy={busy}
							saving="Handing over…"
						>
							{who ? `Hand to ${who.name}` : "Hand to your agent"}
						</BusyButton>
					</DialogFooter>
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}
