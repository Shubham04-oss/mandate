import { getRouteApi } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "#/components/icons/icon.tsx";
import {
	PresetPicker,
	SettingRow,
	SettingsCard,
	SettingsGroup,
	SettingsHeader,
	Toggle,
} from "#/components/settings/parts.tsx";
import { useSettings } from "#/components/settings/use-settings.ts";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import type { RunMode } from "#/lib/api/index.ts";
import { scrollBehavior } from "#/lib/preferences.ts";
import { runModeLabel } from "#/lib/schedules.ts";

const appRoute = getRouteApi("/_app");

/** The agent tools the org turns on or off for everyone (docs/settings.md, "Agent tools"). */
const toggles: {
	name: string;
	title: string;
	description: string;
	note?: string;
	/** The core's default, when it's off rather than on. */
	fallback?: "off";
}[] = [
	{
		name: "tools.web_search",
		title: "Web search",
		description:
			"Agents can search the web for sources without opening a browser.",
		note: "Search queries are processed outside India.",
	},
	{
		name: "tools.ask_member",
		title: "Ask a teammate",
		description:
			"Agents can ask other people here a question; each person can still turn this off for themselves.",
	},
	{
		name: "memory.learning",
		title: "Learn from chats",
		description:
			"Agents save lasting facts about people from their chats; each person can still turn this off for themselves.",
	},
	{
		name: "tools.agent_threads",
		title: "Ask another agent",
		description:
			"Agents can ask each other: a teammate's agent or a team bot. A reply that uses anything private waits for its owner to send it.",
		fallback: "off",
	},
];

type MemoryPreset = "off" | "personal" | "shared";
const memoryPresets = [
	["off", "Off", "Agents don't remember anything between chats."],
	["personal", "Personal", "Each person's agent remembers what they tell it."],
	[
		"shared",
		"Personal and shared",
		"Shared Slack channels also keep a memory of their own.",
	],
] as const;

type SchedulePreset = "off" | "ask" | "run";
const schedulePresets = [
	["off", "Off", "Agents never run on their own."],
	["ask", "Ask first", "A new schedule waits for approval before it starts."],
	[
		"run",
		"On their own",
		"Agents set up schedules and start them straight away.",
	],
] as const;

/** Whether a tool's switch shows on: its saved value, else the core's default. */
export const toolOn = (
	values: Record<string, unknown> | null,
	t: { name: string; fallback?: "off" },
) => (values?.[t.name] ?? t.fallback) !== "off";

/** The preset the saved settings add up to. */
export function memoryPreset(v: Record<string, unknown>): MemoryPreset {
	if (v["tools.memory"] === "off") return "off";
	return v["memory.spaces"] === "off" ? "personal" : "shared";
}

export function schedulePreset(v: Record<string, unknown>): SchedulePreset {
	if (v["tools.schedules"] === "off") return "off";
	return v["schedules.creation"] === "run" ? "run" : "ask";
}
const modes = (Object.keys(runModeLabel) as RunMode[]).map((value) => ({
	value,
	label: runModeLabel[value],
}));

/** Organization-wide settings; everyone sees them, only org admins change them. */
export function OrganizationSection() {
	const { me } = appRoute.useLoaderData();
	const { values, error, change } = useSettings("org");
	const locked = values === null || !me.is_admin;
	const on = (t: (typeof toggles)[number]) => toolOn(values, t);
	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow={me.org.name} title="Organization">
				{me.is_admin
					? "What every agent in your organization may use. A change applies to everyone at once."
					: "What every agent in your organization may use. Only org admins can change these."}
			</SettingsHeader>
			<SettingsGroup id="agent-tools-h" title="Agent tools">
				<SettingsCard>
					{toggles.map((t) => (
						<SettingRow
							key={t.name}
							title={t.title}
							description={t.description}
							note={t.note}
							control={
								<Toggle
									aria-label={t.title}
									checked={on(t)}
									disabled={locked}
									onCheckedChange={(next) =>
										void change(t.name, next ? "on" : "off")
									}
								/>
							}
						/>
					))}
				</SettingsCard>
			</SettingsGroup>
			<SettingsGroup id="memory-h" title="Memory">
				<PresetPicker
					label="Memory"
					presets={memoryPresets}
					value={values ? memoryPreset(values) : null}
					disabled={locked}
					onChoose={(p) => {
						void change("tools.memory", p === "off" ? "off" : "on");
						if (p !== "off")
							void change("memory.spaces", p === "shared" ? "on" : "off");
					}}
				/>
			</SettingsGroup>
			<SettingsGroup id="schedule-rules-h" title="Scheduled runs">
				<PresetPicker
					label="Scheduled runs"
					presets={schedulePresets}
					value={values ? schedulePreset(values) : null}
					disabled={locked}
					onChoose={(p) => {
						void change("tools.schedules", p === "off" ? "off" : "on");
						if (p !== "off") void change("schedules.creation", p);
					}}
				/>
				{values && schedulePreset(values) !== "off" ? (
					<More>
						<SettingsCard>
							<Choice
								title="The most a scheduled run may do"
								description="No one watches a scheduled run, so this caps every schedule; a schedule can only ask for less."
								value={String(values["schedules.run_mode"] ?? "writes_ask")}
								options={modes}
								disabled={locked}
								onChange={(v) => void change("schedules.run_mode", v)}
							/>
						</SettingsCard>
					</More>
				) : null}
			</SettingsGroup>
			{error ? (
				<p role="alert" className="m-0 text-danger-text text-ui">
					{error}
				</p>
			) : null}
		</div>
	);
}

/** Finer controls folded under one quiet button, so the presets stay the first thing seen. */
function More({ children }: { children: ReactNode }) {
	const [open, setOpen] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	// what opens may be past the pane's foot: bring it in, clear of the bottom edge
	useEffect(() => {
		if (open)
			box.current?.scrollIntoView({
				block: "nearest",
				behavior: scrollBehavior(),
			});
	}, [open]);
	return (
		<>
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
				className="inline-flex w-fit cursor-pointer items-center gap-1 rounded-item border-0 bg-transparent p-0 pl-1 font-label text-meta text-soft-foreground outline-none transition-[color] duration-140 ease-finish hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
			>
				{open ? "Fewer options" : "More options"}
				<Icon
					name="chevron-down"
					size={14}
					className={`transition-transform duration-120 ease-finish ${open ? "rotate-180" : ""}`}
				/>
			</button>
			{open ? (
				<div ref={box} className="scroll-mb-14">
					{children}
				</div>
			) : null}
		</>
	);
}

function Choice({
	title,
	description,
	value,
	options,
	disabled,
	onChange,
}: {
	title: string;
	description: string;
	value: string;
	options: { value: string; label: string }[];
	disabled: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<SettingRow
			title={title}
			description={description}
			control={
				<Select
					value={value}
					disabled={disabled}
					onValueChange={(next) => {
						if (next) onChange(String(next));
					}}
					items={options}
				>
					<SelectTrigger aria-label={title} className="min-w-44">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{options.map((o) => (
							<SelectItem key={o.value} value={o.value}>
								{o.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			}
		/>
	);
}
