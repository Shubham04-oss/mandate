import { type FormEvent, useCallback, useEffect, useState } from "react";
import { StatusMark } from "#/components/icons/status-mark.tsx";
import { Button } from "#/components/ui/button.tsx";
import { Input } from "#/components/ui/input.tsx";
import { RadioGroup, RadioGroupItem } from "#/components/ui/radio-group.tsx";
import {
	type Agent,
	ApiError,
	api,
	type ToolAppMode,
	type ToolTrigger,
	type ToolTriggerType,
} from "#/lib/api/index.ts";
import { configFields, configSummary, toggled } from "#/lib/grants.ts";

const message = (e: unknown) =>
	e instanceof ApiError ? e.message : "Something went wrong. Try again.";

/**
 * An app's triggers (docs/tools.md 18.8): admins tick the types members may use; a member sets
 * one on their own connection, an admin on the org's naming an agent. Each run asks where it asks.
 */
export function TriggersSection({
	slug,
	appName,
	mode,
	admin,
	connected,
}: {
	slug: string;
	appName: string;
	mode: ToolAppMode;
	admin: boolean;
	connected: boolean;
}) {
	const [types, setTypes] = useState<ToolTriggerType[] | null>(null);
	const [triggers, setTriggers] = useState<ToolTrigger[]>([]);
	const [agents, setAgents] = useState<Agent[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [adding, setAdding] = useState(false);

	const load = useCallback(async () => {
		try {
			const t = await api.tools.triggers(slug);
			setTypes(t.types);
			setTriggers(t.triggers);
			setError(null);
		} catch (e) {
			setError(message(e));
		}
	}, [slug]);

	useEffect(() => {
		void load();
	}, [load]);

	// An org trigger names its agent; only admins set those, from the agents they may use.
	useEffect(() => {
		if (mode === "org" && admin)
			api
				.agents()
				.then((a) => setAgents(a.items))
				.catch(() => setAgents([]));
	}, [mode, admin]);

	const act = async (run: () => Promise<unknown>) => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			await run();
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy(false);
			await load();
		}
	};

	if (types && types.length === 0) return null;
	const allowed = (types ?? []).filter((t) => t.allowed);
	const allowedSlugs = allowed.map((t) => t.slug);
	const agentName = (id: string) =>
		agents.find((a) => a.id === id)?.name ??
		(mode === "member" ? "your agent" : id);
	const mayAdd =
		connected && allowed.length > 0 && (mode === "member" || admin);

	return (
		<div className="border-border border-t px-4 py-4">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="flex flex-col gap-0.5">
					<b className="font-semibold text-[13px]">Triggers</b>
					<span className="text-[12px] text-muted-foreground leading-normal">
						An event in {appName} starts{" "}
						{mode === "member" ? "your own agent" : "the agent you name"}. Its
						actions still ask where they ask.
					</span>
				</div>
				{mayAdd && !adding ? (
					<Button variant="outline" size="sm" onClick={() => setAdding(true)}>
						Add trigger
					</Button>
				) : null}
			</div>

			{error ? (
				<p
					role="alert"
					className="m-0 mt-2 text-[12.5px] text-danger-foreground"
				>
					{error}
				</p>
			) : null}

			{admin && types ? (
				<div className="mt-3 flex flex-col gap-1 rounded-[14px] p-3 shadow-[inset_0_0_0_1px_var(--border-quiet)]">
					<span className="mb-1 font-semibold text-[12.5px]">
						Allowed for {mode === "member" ? "members" : "admins"}
					</span>
					{types.map((t) => (
						<label
							key={t.slug}
							title={t.description}
							className="flex cursor-pointer items-center gap-2.5 rounded-[8px] px-1 py-1 text-[13px] hover:bg-hover"
						>
							<input
								type="checkbox"
								checked={t.allowed}
								disabled={busy}
								onChange={(e) =>
									act(() =>
										api.tools.setAllowedTriggers(
											slug,
											toggled(allowedSlugs, t.slug, e.target.checked),
										),
									)
								}
								className="size-[15px] flex-none accent-[var(--text)]"
							/>
							<span className="min-w-0 flex-1 truncate">{t.name}</span>
						</label>
					))}
					<span className="mt-1 text-[11.5px] text-muted-foreground">
						Unticking a type removes the triggers set with it.
					</span>
				</div>
			) : null}

			{adding && types ? (
				<AddTrigger
					slug={slug}
					mode={mode}
					types={allowed}
					agents={agents}
					onDone={async () => {
						setAdding(false);
						await load();
					}}
					onCancel={() => setAdding(false)}
				/>
			) : null}

			{triggers.length === 0 ? (
				<p className="m-0 mt-3 text-[12.5px] text-muted-foreground">
					{!connected
						? `Connect ${appName} to set a trigger.`
						: allowed.length === 0
							? "No trigger types are allowed yet."
							: "No triggers yet."}
				</p>
			) : (
				<ul className="m-0 mt-3 flex list-none flex-col gap-2 p-0">
					{triggers.map((t) => (
						<li
							key={t.id}
							className="flex flex-wrap items-center gap-3 rounded-[14px] px-3.5 py-3 shadow-[inset_0_0_0_1px_var(--border-quiet)]"
						>
							<StatusMark
								mark={t.state === "active" ? "done" : "idle"}
								size={16}
							/>
							<span className="flex min-w-[180px] flex-1 flex-col">
								<span className="font-medium text-[13px]">{t.name}</span>
								<span className="truncate text-[11.5px] text-muted-foreground">
									Starts {agentName(t.agent)}
									{configSummary(t.config)
										? ` · ${configSummary(t.config)}`
										: ""}
									{t.state === "paused" ? " · paused" : ""}
								</span>
							</span>
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								onClick={() =>
									act(() =>
										api.tools.setTriggerState(
											t.id,
											t.state === "active" ? "paused" : "active",
										),
									)
								}
							>
								{t.state === "active" ? "Pause" : "Resume"}
							</Button>
							<Button
								variant="ghost"
								size="sm"
								disabled={busy}
								aria-label={`Remove ${t.name}`}
								onClick={() => act(() => api.tools.removeTrigger(t.id))}
							>
								Remove
							</Button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

function AddTrigger({
	slug,
	mode,
	types,
	agents,
	onDone,
	onCancel,
}: {
	slug: string;
	mode: ToolAppMode;
	types: ToolTriggerType[];
	agents: Agent[];
	onDone: () => Promise<void>;
	onCancel: () => void;
}) {
	const [type, setType] = useState(types[0]?.slug ?? "");
	const [values, setValues] = useState<Record<string, string>>({});
	const [agent, setAgent] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const chosen = types.find((t) => t.slug === type);
	const fields = configFields(chosen?.config);

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (mode === "org" && !agent) {
			setError("Choose the agent it starts.");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const config: Record<string, unknown> = {};
			for (const f of fields) {
				const v = (values[f.name] ?? "").trim();
				if (!v) continue;
				config[f.name] =
					f.kind === "number"
						? Number(v)
						: f.kind === "boolean"
							? v === "true"
							: v;
			}
			await api.tools.addTrigger(slug, {
				type,
				config,
				...(mode === "org" ? { agent } : {}),
			});
			await onDone();
		} catch (err) {
			setBusy(false);
			setError(message(err));
		}
	};

	return (
		<form
			onSubmit={submit}
			className="mt-3 flex flex-col gap-3 rounded-[14px] p-3 shadow-[inset_0_0_0_1.5px_var(--text)]"
		>
			<RadioGroup
				aria-label="Trigger"
				value={type}
				onValueChange={(v) => {
					setType(String(v));
					setValues({});
				}}
				className="gap-1"
			>
				{types.map((t) => (
					// biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
					<label
						key={t.slug}
						className="flex cursor-pointer items-start gap-2.5 rounded-[10px] px-2 py-1.5 text-[13px] hover:bg-hover"
					>
						<RadioGroupItem value={t.slug} className="mt-0.5" />
						<span className="flex flex-col">
							<span className="font-medium">{t.name}</span>
							{t.description ? (
								<span className="text-[11.5px] text-muted-foreground">
									{t.description}
								</span>
							) : null}
						</span>
					</label>
				))}
			</RadioGroup>
			{fields.map((f) => (
				<div key={f.name} className="flex flex-col gap-1">
					<label
						htmlFor={`trigger-${f.name}`}
						className="font-semibold text-[12.5px]"
					>
						{f.title}{" "}
						{f.required ? null : (
							<span className="font-normal text-muted-foreground">
								optional
							</span>
						)}
					</label>
					<Input
						id={`trigger-${f.name}`}
						value={values[f.name] ?? ""}
						required={f.required}
						inputMode={f.kind === "number" ? "numeric" : undefined}
						placeholder={f.description}
						onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
						className="h-9"
					/>
				</div>
			))}
			{mode === "org" ? (
				<div className="flex flex-col gap-1">
					<span id="trigger-agent" className="font-semibold text-[12.5px]">
						Starts
					</span>
					<RadioGroup
						aria-labelledby="trigger-agent"
						value={agent}
						onValueChange={(v) => setAgent(String(v))}
						className="max-h-40 gap-0.5 overflow-y-auto rounded-[12px] p-1 shadow-[inset_0_0_0_1px_var(--border-quiet)]"
					>
						{agents.map((a) => (
							// biome-ignore lint/a11y/noLabelWithoutControl: the radio inside is the control
							<label
								key={a.id}
								className="flex cursor-pointer items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-[13px] hover:bg-hover has-data-checked:bg-hover"
							>
								<RadioGroupItem value={a.id} />
								<span className="min-w-0 flex-1 truncate">{a.name}</span>
							</label>
						))}
					</RadioGroup>
				</div>
			) : null}
			{error ? (
				<p role="alert" className="m-0 text-[12.5px] text-danger-foreground">
					{error}
				</p>
			) : null}
			<div className="flex justify-end gap-2">
				<Button type="button" variant="outline" size="sm" onClick={onCancel}>
					Cancel
				</Button>
				<Button type="submit" size="sm" disabled={busy || !type}>
					Add trigger
				</Button>
			</div>
		</form>
	);
}
