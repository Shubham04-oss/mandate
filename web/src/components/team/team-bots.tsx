import { Link, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { BusyButton, FormField } from "#/components/app/form.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Toggle } from "#/components/settings/parts.tsx";
import { Confirm } from "#/components/settings/teams-section.tsx";
import { quietLink, rowLine } from "#/components/team/look.ts";
import { Block } from "#/components/team/team-people.tsx";
import {
	BotsUnavailable,
	Locked,
	type TeamSpaceData,
} from "#/components/team/team-space.tsx";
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
import { Input } from "#/components/ui/input.tsx";
import { Textarea } from "#/components/ui/textarea.tsx";
import { agentName } from "#/lib/activity.ts";
import {
	type Agent,
	ApiError,
	api,
	type BotChange,
	type TeamDetail,
} from "#/lib/api/index.ts";
import { avatarFor } from "#/lib/avatars.ts";
import {
	botAvatarState,
	botChangeError,
	botStatus,
	botStatusLabel,
} from "#/lib/team-space.ts";

/** Pauses and resumes a team's bots; a refusal of any change turns the team's bot controls off. */
export function useBotChanges(team: TeamDetail) {
	const router = useRouter();
	// The core may refuse a change even when the page offered it; from then on, read-only.
	const [refused, setRefused] = useState(false);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const failed = (e: unknown) => {
		if (e instanceof ApiError && e.status === 403) setRefused(true);
		return botChangeError(e);
	};
	const change = async (b: Agent, to: BotChange) => {
		setBusy(b.id);
		setError(null);
		try {
			await api.org.team.agents.update(team.id, b.id, to);
			await router.invalidate();
		} catch (e) {
			setError(failed(e));
		} finally {
			setBusy(null);
		}
	};
	return {
		manage: team.can_manage && !refused,
		busy,
		error,
		failed,
		change,
		/** Pauses a bot that's on, resumes one its team paused. */
		toggle: (b: Agent) => void change(b, { paused: botStatus(b) === "active" }),
	};
}

/** What went wrong with the last change, said once above the list. */
export function ChangeError({ error }: { error: string | null }) {
	if (!error) return null;
	return (
		<p role="alert" className="m-0 mb-3 text-[13px] text-[var(--tp-gold)]">
			{error}
		</p>
	);
}

/**
 * One bot as a quiet row: its character (asleep while off), name, what it does, and its switch for
 * those who may pause it. A bot turned off outside its team has no switch: the team can't resume it.
 */
export function BotRow({
	bot,
	manage,
	busy,
	onToggle,
	chat,
	children,
}: {
	bot: Agent;
	manage: boolean;
	busy: boolean;
	onToggle: () => void;
	/** The name opens a chat with the bot. */
	chat?: boolean;
	/** Further actions, under its description. */
	children?: ReactNode;
}) {
	const name = agentName(bot);
	const status = botStatus(bot);
	const title = (
		<b className="block font-medium text-[13.5px] text-[var(--tp-ink)] [overflow-wrap:anywhere]">
			{name}
		</b>
	);
	return (
		<li className={cn("flex min-h-[72px] items-center gap-3.5 py-2", rowLine)}>
			<AgentAvatar
				character={avatarFor(bot)}
				state={botAvatarState(bot)}
				size={40}
			/>
			<div className="flex min-w-0 flex-1 flex-col">
				{chat ? (
					<Link
						// a bot opens a chat with it; agents have no page of their own
						to="/agent"
						search={{ with: bot.id }}
						className="self-start no-underline outline-none hover:underline focus-visible:underline"
					>
						{title}
					</Link>
				) : (
					title
				)}
				{bot.description ? (
					<small className="block text-[12.5px] text-[var(--tp-task)] [overflow-wrap:anywhere]">
						{bot.description}
					</small>
				) : null}
				{/* the artboard's "when" line; the core has no schedule yet, so it says only a bot that's off */}
				{status === "active" ? null : (
					<small className="block text-[12.5px] text-[var(--tp-th)]">
						{botStatusLabel[status]}
					</small>
				)}
				{children}
			</div>
			{manage && status !== "off" ? (
				<Toggle
					aria-label={name}
					checked={status === "active"}
					disabled={busy}
					onCheckedChange={onToggle}
					className="data-checked:bg-[var(--tp-tab-on)] data-unchecked:bg-[var(--tp-hair)]"
				/>
			) : null}
		</li>
	);
}

/**
 * The Team bots tab (ORY-204): the team's bots, which its admins and org admins create, change, pause
 * and remove. The core decides each change (ORY-193); `can_manage` only spares others the controls.
 */
export function TeamBots({
	team,
	data,
}: {
	team: TeamDetail;
	data: TeamSpaceData;
}) {
	const router = useRouter();
	const changes = useBotChanges(team);
	const { manage } = changes;
	const [editing, setEditing] = useState<Agent | "new" | null>(null);
	const [removing, setRemoving] = useState<Agent | null>(null);

	if ("error" in data.bots) return <BotsUnavailable error={data.bots.error} />;

	const bots = data.bots.items;
	const on = bots.filter((b) => b.enabled).length;

	return (
		<>
			{manage ? null : (
				<Locked>
					Only this team's admins and org admins can add or change its bots.
				</Locked>
			)}
			<Block
				id="team-bots-h"
				title="Team bots"
				count={bots.length ? `${on} of ${bots.length} on` : null}
				action={
					<>
						<Link
							to="."
							search={(prev) => ({ ...prev, tab: "mandates" as const })}
							className={quietLink}
						>
							Mandates
						</Link>
						{manage ? <AddBot onClick={() => setEditing("new")} /> : null}
					</>
				}
			>
				{manage ? (
					<p className="m-0 mb-2 text-[13px] text-[var(--tp-task)]">
						A new bot starts with no tools.{" "}
						<Link
							to="."
							search={(prev) => ({ ...prev, tab: "mandates" as const })}
							className="text-[var(--tp-ink)] underline underline-offset-3"
						>
							Give it tools in Mandates
						</Link>
					</p>
				) : null}
				<ChangeError error={changes.error} />
				{bots.length === 0 ? (
					<p className="m-0 text-[13px] text-[var(--tp-task)]">No bots yet.</p>
				) : (
					<ul className="m-0 flex list-none flex-col p-0">
						{bots.map((b) => {
							const name = agentName(b);
							return (
								<BotRow
									key={b.id}
									bot={b}
									manage={manage}
									busy={changes.busy === b.id}
									onToggle={() => changes.toggle(b)}
								>
									{manage ? (
										<div className="flex flex-wrap gap-3 pt-1">
											<button
												type="button"
												aria-label={`Edit ${name}`}
												onClick={() => setEditing(b)}
												className={cn(quietLink, "text-[12.5px]")}
											>
												Edit
											</button>
											<button
												type="button"
												aria-label={`Remove ${name}`}
												onClick={() => setRemoving(b)}
												className={cn(quietLink, "text-[12.5px]")}
											>
												Remove
											</button>
										</div>
									) : null}
								</BotRow>
							);
						})}
					</ul>
				)}
			</Block>

			{editing ? (
				<BotDialog
					bot={editing === "new" ? null : editing}
					save={(bot) =>
						editing === "new"
							? api.org.team.agents.create(team.id, {
									name: bot.name,
									...(bot.description ? { description: bot.description } : {}),
								})
							: api.org.team.agents.update(team.id, editing.id, bot)
					}
					failed={changes.failed}
					onClose={() => setEditing(null)}
					onSaved={async () => {
						setEditing(null);
						await router.invalidate();
					}}
				/>
			) : null}
			<Confirm
				open={removing !== null}
				title={`Remove ${removing ? agentName(removing) : ""}?`}
				action="Remove bot"
				run={() =>
					removing
						? api.org.team.agents.remove(team.id, removing.id)
						: Promise.resolve()
				}
				fail={changes.failed}
				onClose={() => setRemoving(null)}
				onDone={() => {
					setRemoving(null);
					void router.invalidate();
				}}
			>
				Its pending approvals are cancelled and its mandates are revoked. Its
				chats and history stay.
			</Confirm>
		</>
	);
}

/** The quiet "+ Add a bot" in a Team bots head. */
export function AddBot(props: { onClick: () => void } | { to: "bots" }) {
	const inner = (
		<>
			<Icon name="plus" size={14} strokeWidth={2} />
			Add a bot
		</>
	);
	return "to" in props ? (
		<Link
			to="."
			search={(prev) => ({ ...prev, tab: "bots" as const })}
			className={quietLink}
		>
			{inner}
		</Link>
	) : (
		<button type="button" onClick={props.onClick} className={quietLink}>
			{inner}
		</button>
	);
}

/** Creates a bot, or renames and describes one; the core trims and checks both. */
function BotDialog({
	bot,
	save,
	failed,
	onClose,
	onSaved,
}: {
	/** The bot to change, or null for a new one. */
	bot: Agent | null;
	save: (bot: { name: string; description: string }) => Promise<Agent>;
	/** The words for a refusal; a 403 also turns the tab read-only. */
	failed: (e: unknown) => string;
	onClose: () => void;
	onSaved: () => Promise<void>;
}) {
	const nameRef = useRef<HTMLInputElement>(null);
	const [name, setName] = useState(bot ? agentName(bot) : "");
	const [description, setDescription] = useState(bot?.description ?? "");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const go = async (e: FormEvent) => {
		e.preventDefault();
		if (busy) return;
		if (!name.trim()) {
			setError("Give the bot a name of 1 to 40 characters.");
			nameRef.current?.focus();
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await save({ name: name.trim(), description: description.trim() });
			await onSaved();
		} catch (err) {
			setBusy(false);
			setError(failed(err));
			nameRef.current?.focus();
		}
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent className="w-[420px]">
				<DialogBody>
					<DialogHeader>
						<DialogTitle className="[overflow-wrap:anywhere]">
							{bot ? `Edit ${agentName(bot)}` : "Create a bot"}
						</DialogTitle>
						{bot ? null : (
							<DialogDescription>
								It starts with no tools: give it some in Mandates once it's
								made.
							</DialogDescription>
						)}
					</DialogHeader>
					<form id="bot-form" onSubmit={go} className="flex flex-col gap-4">
						<FormField id="bot-name" label="Name" error={error}>
							{(control) => (
								<Input
									{...control}
									ref={nameRef}
									value={name}
									maxLength={40}
									autoComplete="off"
									onChange={(e) => setName(e.target.value)}
									className="h-10"
								/>
							)}
						</FormField>
						<FormField
							id="bot-description"
							label="Description"
							optional
							hint="What it's for, shown to the team. Up to 280 characters."
						>
							{(control) => (
								<Textarea
									{...control}
									value={description}
									maxLength={280}
									onChange={(e) => setDescription(e.target.value)}
								/>
							)}
						</FormField>
					</form>
					<DialogFooter className="justify-end">
						<Button type="button" variant="outline" onClick={onClose}>
							Cancel
						</Button>
						<BusyButton
							type="submit"
							form="bot-form"
							busy={busy}
							saving={bot ? "Saving…" : "Creating…"}
						>
							{bot ? "Save" : "Create bot"}
						</BusyButton>
					</DialogFooter>
				</DialogBody>
			</DialogContent>
		</Dialog>
	);
}
