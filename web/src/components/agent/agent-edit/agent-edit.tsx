import { useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { type FormEvent, useState } from "react";
import { AgentAvatar, avatarName } from "#/components/agent/agent-avatar.tsx";
import {
	AgentUnavailable,
	MANAGE_RULE,
	PauseResume,
} from "#/components/app/agent-pages.tsx";
import { FormField, InlineError } from "#/components/app/form.tsx";
import { sceneUrl } from "#/components/auth/auth-layout.tsx";
import { Icon } from "#/components/icons/icon.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { Shimmer } from "#/components/ui/shimmer.tsx";
import { MAX_AGENT_NAME, RENAME_RULE, renameError } from "#/lib/agent-name.ts";
import {
	type AgentProfileData,
	botTeam,
	managesBot,
	offersRename,
	useAgentProfile,
} from "#/lib/agent-profile.ts";
import { ApiError, api, type Me } from "#/lib/api/index.ts";
import {
	AVATARS,
	type AvatarId,
	type AvatarState,
	avatarFor,
} from "#/lib/avatars.ts";
import { errorText, waitFor } from "#/lib/errors.ts";

/**
 * The agent's settings in the wide tools panel (ORY-234): its name, a bot's job, its character and
 * a bot's Pause, laid out as the canvas's "Edit agent" dialog. The core decides who may change
 * each; a refusal turns that part read-only and says who can.
 */

/** The core's longest bot description (core/src/api/team_agents.rs `MAX_DESCRIPTION_CHARS`). */
const MAX_DESCRIPTION = 280;

/** Who may change an agent's character, as the core decides. */
const CHARACTER_RULE =
	"Only its owner, or an org owner or admin, can change this agent's character.";

/** Why an agent's character wasn't changed. */
function avatarError(e: unknown): string {
	if (!(e instanceof ApiError)) return errorText(e);
	if (e.code === "invalid_input") return "Pick one of the characters shown.";
	if (e.status === 403) return CHARACTER_RULE;
	if (e.status === 404) return "This agent no longer exists.";
	if (e.status === 429)
		return `Too many changes. Try again ${waitFor(e.retryAfter)}.`;
	return errorText(e);
}

/** Why a bot's job wasn't changed. */
const jobError = (e: unknown) =>
	errorText(e, {
		invalid_input: `Up to ${MAX_DESCRIPTION} characters, on one line.`,
	});

/** The agent's settings, loaded when opened: the form, or why it can't be shown. */
export function AgentSettingsView({
	id,
	name,
	state,
	me,
	onDone,
}: {
	id: string;
	/** Its name until it loads. */
	name: string;
	state: AvatarState;
	me: Me;
	onDone: () => void;
}) {
	const { data, error, reload } = useAgentProfile(id, true);
	if (data)
		return (
			<AgentEdit
				key={data.agent.id}
				profile={data}
				me={me}
				state={state}
				onDone={onDone}
				onReload={reload}
			/>
		);
	if (error) return <AgentUnavailable error={error} onRetry={reload} />;
	return (
		<p className="m-0 px-2 py-1.5 text-[13px] text-muted-foreground">
			<Shimmer>{`Loading ${name}…`}</Shimmer>
		</p>
	);
}

type Errors = { name?: string; job?: string; character?: string };

/** The form: a scene with the agent's character, its name, a bot's job and the character picker. */
export function AgentEdit({
	profile,
	me,
	state,
	onDone,
	onReload,
}: {
	profile: AgentProfileData;
	me: Me;
	state: AvatarState;
	onDone: () => void;
	onReload: () => void;
}) {
	const { agent, teams } = profile;
	const router = useRouter();
	const team = botTeam(agent);
	const [name, setName] = useState(agent.name);
	const [job, setJob] = useState(agent.description ?? "");
	const [pick, setPick] = useState<AvatarId>(() => avatarFor(agent));
	const [errors, setErrors] = useState<Errors>({});
	const [saved, setSaved] = useState("");
	const [busy, setBusy] = useState(false);
	// the role is only a hint: once the core refuses, that part turns read-only
	const [refused, setRefused] = useState(false);
	const [manageRefused, setManageRefused] = useState(false);
	const editable = offersRename(agent, me) && !refused;
	const manage = managesBot(agent, teams) && !manageRefused;

	const nameChanged = editable && name.trim() !== agent.name;
	const characterChanged = editable && pick !== avatarFor(agent);
	const jobChanged =
		team !== null && manage && job !== (agent.description ?? "");
	const dirty = nameChanged || characterChanged || jobChanged;

	const changed = () => {
		// the sidebar and the chat say the new name, look or state
		void router.invalidate();
		onReload();
	};

	const save = async (e: FormEvent) => {
		e.preventDefault();
		if (busy || !dirty) return;
		setBusy(true);
		setSaved("");
		setErrors({});
		const next: Errors = {};
		let any = false;
		let refusedNow = false;
		if (nameChanged)
			try {
				const renamed = await api.agent.rename(agent.id, name);
				setName(renamed.name);
				any = true;
			} catch (err) {
				if (err instanceof ApiError && err.status === 403) refusedNow = true;
				else next.name = renameError(err);
			}
		// the same rule decides the character: a refused rename won't be let pick one either
		if (characterChanged && !refusedNow)
			try {
				await api.agent.setAvatar(agent.id, pick);
				any = true;
			} catch (err) {
				if (err instanceof ApiError && err.status === 403) refusedNow = true;
				else next.character = avatarError(err);
			}
		if (jobChanged && team)
			try {
				const bot = await api.org.team.agents.update(team, agent.id, {
					description: job,
				});
				setJob(bot.description ?? "");
				any = true;
			} catch (err) {
				if (err instanceof ApiError && err.status === 403)
					setManageRefused(true);
				else next.job = jobError(err);
			}
		if (refusedNow) setRefused(true);
		setErrors(next);
		setBusy(false);
		if (any) {
			if (Object.keys(next).length === 0 && !refusedNow) setSaved("Saved.");
			changed();
		}
	};

	return (
		<form
			onSubmit={save}
			aria-label={`${agent.name} settings`}
			className="flex min-h-0 flex-1 flex-col overflow-y-auto"
		>
			<div className="mx-auto flex w-full max-w-[660px] flex-col">
				<div className="relative h-[170px] flex-none">
					<div
						aria-hidden="true"
						className="absolute inset-0 bg-[center_55%] bg-cover [mask-composite:intersect] [mask-image:linear-gradient(#000_45%,transparent),linear-gradient(90deg,transparent,#000_18%,#000_82%,transparent)]"
						style={{ backgroundImage: `url(${sceneUrl("cluster-violet")})` }}
					/>
					<AgentAvatar
						character={editable ? pick : avatarFor(agent)}
						state={state}
						size={128}
						className="-bottom-11 -translate-x-1/2 absolute left-1/2"
					/>
				</div>
				<div className="flex flex-col gap-[18px] px-6 pt-14 pb-6">
					<div className="text-center">
						<h2 className="m-0 font-medium text-[20px] text-foreground tracking-[-0.025em]">
							{agent.name}
						</h2>
						<p className="mx-auto mt-1.5 mb-0 max-w-[340px] text-[14px] text-muted-foreground [overflow-wrap:anywhere]">
							{agent.description || "Changes apply to new tasks right away."}
						</p>
					</div>

					<div
						className={cn(
							"grid gap-3.5",
							team ? "sm:grid-cols-2" : "grid-cols-1",
						)}
					>
						<FormField
							id="agent-edit-name"
							label="Name"
							hint={
								editable
									? undefined
									: agent.kind !== null
										? RENAME_RULE
										: undefined
							}
							error={errors.name}
						>
							{(control) => (
								<Input
									{...control}
									value={name}
									maxLength={MAX_AGENT_NAME}
									autoComplete="off"
									placeholder="Name your agent"
									disabled={!editable}
									onChange={(e) => {
										setName(e.target.value);
										setSaved("");
									}}
								/>
							)}
						</FormField>
						{team ? (
							<FormField
								id="agent-edit-job"
								label="Job"
								hint={manage ? undefined : MANAGE_RULE}
								error={errors.job}
							>
								{(control) => (
									<Input
										{...control}
										value={job}
										maxLength={MAX_DESCRIPTION}
										autoComplete="off"
										placeholder="What it works on"
										disabled={!manage}
										onChange={(e) => {
											setJob(e.target.value);
											setSaved("");
										}}
									/>
								)}
							</FormField>
						) : null}
					</div>

					<CharacterPicker
						pick={editable ? pick : avatarFor(agent)}
						editable={editable}
						error={errors.character}
						onPick={(id) => {
							setPick(id);
							setSaved("");
						}}
					/>

					<div className="mt-1 flex items-center gap-2">
						{team && manage ? (
							<PauseResume
								agent={agent}
								onChanged={changed}
								onRefused={() => setManageRefused(true)}
							/>
						) : null}
						<output className="min-w-0 flex-1 text-[13px] text-muted-foreground">
							{saved}
						</output>
						<Button type="button" variant="ghost" onClick={onDone}>
							Done
						</Button>
						{editable || manage ? (
							<Button
								type="submit"
								disabled={busy || !dirty}
								focusableWhenDisabled
							>
								{busy ? "Saving…" : "Save changes"}
							</Button>
						) : null}
					</div>
				</div>
			</div>
		</form>
	);
}

/** The 30 characters, searchable by name, the picked one softly filled. */
function CharacterPicker({
	pick,
	editable,
	error,
	onPick,
}: {
	pick: AvatarId;
	editable: boolean;
	error?: string;
	onPick: (id: AvatarId) => void;
}) {
	const [q, setQ] = useState("");
	const query = q.trim().toLowerCase();
	const shown = AVATARS.filter(
		(id) => !query || avatarName(id).toLowerCase().includes(query),
	);
	return (
		<div className="flex flex-col gap-2">
			<div className="flex items-baseline justify-between">
				<span id="agent-edit-character" className="font-label text-ui">
					Character
				</span>
				<span className="text-[13px] text-muted-foreground">
					{avatarName(pick)}
				</span>
			</div>
			{editable ? (
				<>
					<div className="relative">
						<Icon
							name="search"
							size={16}
							strokeWidth={1.5}
							className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-4 text-muted-foreground"
						/>
						<Input
							type="search"
							aria-label="Search characters"
							placeholder={`Search ${AVATARS.length} characters`}
							value={q}
							onChange={(e) => setQ(e.target.value)}
							className="pl-10"
						/>
					</div>
					<fieldset
						aria-labelledby="agent-edit-character"
						className="m-0 grid max-h-[184px] grid-cols-[repeat(auto-fill,minmax(56px,1fr))] gap-1 overflow-y-auto border-0 p-0.5 [scrollbar-width:none]"
					>
						{shown.map((id) => {
							const on = id === pick;
							return (
								<button
									key={id}
									type="button"
									aria-pressed={on}
									// named once: a title equal to the label is read again as its description
									aria-label={avatarName(id)}
									onClick={() => onPick(id)}
									className={cn(
										"grid h-14 cursor-pointer place-items-center rounded-xl g2 border-0 bg-transparent outline-none transition-[background-color] duration-140 ease-finish focus-visible:ring-3 focus-visible:ring-ring/50",
										on
											? "bg-active shadow-ring-strong"
											: "hover:bg-state-hover",
									)}
								>
									<AgentAvatar character={id} size={44} />
								</button>
							);
						})}
						{shown.length === 0 ? (
							<p className="col-span-full m-0 px-2 py-1.5 text-[13px] text-muted-foreground">
								No character by that name.
							</p>
						) : null}
					</fieldset>
				</>
			) : (
				<span className="text-meta text-muted-foreground">
					{CHARACTER_RULE}
				</span>
			)}
			<InlineError>{error}</InlineError>
		</div>
	);
}
