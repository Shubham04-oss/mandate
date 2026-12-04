import { useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { useId, useState } from "react";
import { AgentAvatar } from "#/components/agent/agent-avatar.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { type Agent, ApiError, api } from "#/lib/api/index.ts";
import { type AvatarId, avatarFor } from "#/lib/avatars.ts";
import { MAX_ANSWER } from "#/lib/requests.ts";
import { cantSend, type Mate, nextSendTo, type SendTo } from "./threads.ts";

/** A quiet square icon button, as on the panel's headings. */
export const ICON_BUTTON =
	"grid size-8 flex-none cursor-pointer place-items-center rounded-[10px] g2 border-0 bg-transparent p-0 text-muted-foreground transition-[background-color,color] duration-140 ease-finish hover:bg-state-hover hover:text-foreground";

/** The muted tones a teammate's initial sits on, after the design; picked by their id. */
const TONES = ["#6b5246", "#5a4a63", "#4a4a52", "#4d4650"];
const tone = (id: string) => {
	let h = 0;
	for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
	return TONES[h % TONES.length];
};

/** Their agent's character, from the agents you can see when it is one of them. */
const theirCharacter = (
	mate: Mate,
	agents: Pick<Agent, "id" | "avatar">[],
): AvatarId | null =>
	mate.agent
		? avatarFor(agents.find((a) => a.id === mate.agent?.id) ?? mate.agent)
		: null;

/** A teammate as an initial, with their agent's character at its corner once it is known. */
export function MateAvatar({
	mate,
	agents,
	size = 22,
}: {
	mate: Mate;
	agents: Pick<Agent, "id" | "avatar">[];
	size?: number;
}) {
	const character = theirCharacter(mate, agents);
	return (
		<span
			aria-hidden="true"
			className="relative flex-none"
			style={{ width: size, height: size }}
		>
			<span
				className="absolute inset-0 grid place-items-center rounded-full font-semibold text-[#ededed] shadow-[inset_0_0_0_0.5px_#ffffff1a]"
				style={{
					background: `linear-gradient(160deg, ${tone(mate.id)}, #1a1a1d)`,
					fontSize: Math.round(size * 0.41),
				}}
			>
				{mate.name.trim().charAt(0).toUpperCase()}
			</span>
			{character ? (
				<AgentAvatar
					character={character}
					size={Math.round(size * 0.46)}
					className="-right-[3px] -bottom-0.5 absolute drop-shadow-character"
				/>
			) : null}
		</span>
	);
}

/** The gold dot of something that waits on you. */
export function NeedsDot({ label = "needs you" }: { label?: string }) {
	return (
		<span
			role="img"
			aria-label={label}
			className="size-1.5 flex-none rounded-full bg-gold-deep"
		/>
	);
}

/** One teammate's thread: our agent's lines quiet beside its character, theirs as bubbles. */
export function Thread({
	mate,
	ours,
	agents,
	compact = false,
}: {
	mate: Mate;
	ours: AvatarId;
	agents: Pick<Agent, "id" | "avatar">[];
	compact?: boolean;
}) {
	const size = compact ? 22 : 24;
	return (
		<div
			className={cn(
				"flex flex-col",
				compact
					? "gap-1.5 text-[13px] leading-[1.45]"
					: "gap-3.5 text-[14px] leading-normal",
			)}
		>
			{mate.lines.map((l) =>
				l.who === "us" ? (
					<div key={l.key} className="flex items-start gap-2.5">
						<AgentAvatar
							character={ours}
							size={compact ? 16 : 20}
							className={cn(
								"drop-shadow-character",
								compact ? "m-[3px]" : "mt-px",
							)}
						/>
						<p className="m-0 whitespace-pre-wrap pt-px text-dim-foreground [overflow-wrap:anywhere]">
							{l.text}
						</p>
					</div>
				) : l.who === "status" ? (
					<p
						key={l.key}
						className="m-0 text-muted-foreground"
						style={{ paddingLeft: size + 10 }}
					>
						{l.text}
					</p>
				) : (
					<div key={l.key} className="flex items-start gap-2.5">
						<MateAvatar mate={mate} agents={agents} size={size} />
						<div className="flex min-w-0 flex-col gap-0.5">
							{compact || l.who === "their-agent" ? (
								<span className="flex items-center gap-1.5 font-semibold text-[12px] text-foreground">
									{l.who === "their-agent"
										? `${mate.agent?.name ?? "Their agent"}, for ${mate.name}`
										: mate.name}
									{l.who === "their-agent" && mate.waiting ? (
										<NeedsDot />
									) : null}
								</span>
							) : null}
							<p
								className={cn(
									"m-0 whitespace-pre-wrap bg-state-selected text-foreground shadow-hair [overflow-wrap:anywhere]",
									compact
										? "rounded-xl px-2.5 py-1.5"
										: "rounded-2xl px-3 py-2",
								)}
							>
								{l.text}
							</p>
						</div>
					</div>
				),
			)}
		</div>
	);
}

/** What the switch says for each way a reply can go. */
export function sendToLabel(to: SendTo, mate: Mate): string {
	if (to === "auto") return "Auto";
	if (to === "person") return mate.name;
	return mate.agent?.name ?? `${mate.name}'s agent`;
}

/**
 * The glass reply box under a thread, with a switch that goes round Auto, the person and their
 * agent. Only answering their question that waits on you goes anywhere: there is no web way to
 * message their agent, so that choice says so and sends nothing.
 */
export function ReplyBox({
	mate,
	agents,
	onSent,
}: {
	mate: Mate;
	agents: Pick<Agent, "id" | "avatar">[];
	onSent: () => void;
}) {
	const router = useRouter();
	const [to, setTo] = useState<SendTo>("auto");
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const field = useId();
	const blocked = cantSend(to, mate);
	const label = sendToLabel(to, mate);
	const agentName = mate.agent?.name ?? `${mate.name}'s agent`;
	const placeholder =
		to === "auto"
			? `Message ${mate.name} or ${agentName}`
			: to === "person"
				? `Message ${mate.name}`
				: `Ask ${agentName}`;
	const trimmed = text.trim();
	const send = async () => {
		const asked = mate.waiting;
		if (!asked || blocked || !trimmed) return;
		setBusy(true);
		setError(null);
		try {
			// ponytail: what Auto does is undecided; for now it answers the person, as Reply does
			await api.requests.answer(asked.id, {
				action: "self",
				text: trimmed,
				audience: "asker",
			});
			setText("");
			onSent();
			// the badge, the tray and Needs you all count it
			void router.invalidate();
		} catch (e) {
			setError(
				e instanceof ApiError ? e.message : "Something went wrong. Try again.",
			);
		} finally {
			setBusy(false);
		}
	};
	return (
		<form
			onSubmit={(e) => {
				e.preventDefault();
				void send();
			}}
			className="g2 flex flex-none flex-col gap-1 rounded-[20px] bg-state-hover p-1.5 shadow-hair"
		>
			<label htmlFor={field} className="sr-only">
				{placeholder}
			</label>
			<textarea
				id={field}
				rows={2}
				value={text}
				maxLength={MAX_ANSWER}
				disabled={blocked !== null}
				placeholder={blocked ?? placeholder}
				onChange={(e) => setText(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
						e.preventDefault();
						void send();
					}
				}}
				className="block w-full resize-none border-0 bg-transparent px-2 pt-2 pb-0.5 text-[14px] text-foreground leading-[1.4] outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
			/>
			<div className="flex items-center gap-1.5">
				<button
					type="button"
					onClick={() => {
						setTo(nextSendTo(to));
						setError(null);
					}}
					aria-label={`Send to: ${label}. Click to switch`}
					title={blocked ?? "Switch who gets this"}
					className="flex h-7 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-glass-on py-0 pr-2.5 pl-1.5 font-medium text-[12px] text-soft-foreground shadow-hair transition-[background-color] duration-140 ease-finish hover:bg-state-active"
				>
					{to === "auto" ? (
						<Icon
							name="sparkles"
							size={16}
							strokeWidth={1.5}
							aria-hidden="true"
						/>
					) : to === "person" ? (
						<span
							aria-hidden="true"
							className="grid size-4 place-items-center rounded-full font-bold text-[#ededed] text-[8px]"
							style={{
								background: `linear-gradient(160deg, ${tone(mate.id)}, #1a1a1d)`,
							}}
						>
							{mate.name.trim().charAt(0).toUpperCase()}
						</span>
					) : (
						<AgentAvatar
							character={
								theirCharacter(mate, agents) ?? avatarFor({ id: mate.id })
							}
							size={16}
						/>
					)}
					{label}
					<Icon
						name="chevrons-up-down"
						size={12}
						strokeWidth={1.5}
						aria-hidden="true"
					/>
				</button>
				<button
					type="submit"
					aria-label="Send"
					title={blocked ?? "Send"}
					disabled={busy || blocked !== null || !trimmed}
					className="ml-auto grid size-8 flex-none cursor-pointer place-items-center rounded-full border-0 bg-foreground p-0 text-background disabled:cursor-default disabled:opacity-40"
				>
					<Icon name="arrow-up" size={16} strokeWidth={2} />
				</button>
			</div>
			{error ? (
				<p role="alert" className="m-0 px-2 pb-1 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</form>
	);
}

/**
 * The teammates the agent contacted, as a full view: pill tabs, one per teammate (gold when their
 * agent waits on you), their thread, and the reply box. Back returns to all the tools; Expand
 * widens the panel.
 */
export function TeammateThreads({
	mates,
	current,
	ours,
	agents,
	wide,
	onPick,
	onBack,
	onExpand,
	onSent,
}: {
	mates: Mate[];
	/** The teammate in front; the first when not named or not among them. */
	current?: string;
	ours: AvatarId;
	agents: Pick<Agent, "id" | "avatar">[];
	wide: boolean;
	onPick: (id: string) => void;
	onBack: () => void;
	onExpand: () => void;
	onSent: () => void;
}) {
	const mate = mates.find((m) => m.id === current) ?? mates[0];
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-3.5">
			<div className="flex items-center gap-1.5">
				<button
					type="button"
					onClick={onBack}
					aria-label="Back to all tools"
					title="Back"
					className={ICON_BUTTON}
				>
					<Icon name="arrow-left" size={18} strokeWidth={1.5} />
				</button>
				<span className="font-medium text-[14px] text-foreground">
					Teammates
				</span>
				{wide ? null : (
					<button
						type="button"
						onClick={onExpand}
						aria-label="Expand"
						title="Expand"
						className={cn(ICON_BUTTON, "ml-auto")}
					>
						<Icon name="maximize" size={16} strokeWidth={1.5} />
					</button>
				)}
			</div>
			{mate ? (
				<>
					<div
						role="tablist"
						aria-label="Teammates"
						className="flex gap-1 overflow-x-auto rounded-full bg-state-hover p-1"
					>
						{mates.map((m) => {
							const on = m.id === mate.id;
							return (
								<button
									key={m.id}
									type="button"
									role="tab"
									aria-selected={on}
									onClick={() => onPick(m.id)}
									className={cn(
										"flex h-[38px] min-w-0 flex-1 cursor-pointer items-center justify-center gap-2 rounded-full border-0 px-2.5 font-semibold text-[13px] transition-[background-color,color] duration-140 ease-finish",
										on
											? "bg-glass-on text-foreground"
											: "bg-transparent text-muted-foreground hover:bg-state-hover",
									)}
								>
									<MateAvatar mate={m} agents={agents} />
									<span className="truncate">{m.name}</span>
									{m.waiting ? <NeedsDot /> : null}
								</button>
							);
						})}
					</div>
					<div
						role="tabpanel"
						aria-label={mate.name}
						className="min-h-0 flex-1 overflow-y-auto px-1 pt-1"
					>
						<Thread mate={mate} ours={ours} agents={agents} />
					</div>
					<ReplyBox key={mate.id} mate={mate} agents={agents} onSent={onSent} />
				</>
			) : (
				<p className="m-0 px-2 text-muted-foreground text-ui">
					Your agent hasn't asked a teammate anything in this chat.
				</p>
			)}
		</div>
	);
}
