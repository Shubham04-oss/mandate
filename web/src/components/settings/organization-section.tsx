import { getRouteApi } from "@tanstack/react-router";
import {
	SettingRow,
	SettingsCard,
	SettingsGroup,
	SettingsHeader,
} from "#/components/settings/parts.tsx";
import { useSettings } from "#/components/settings/use-settings.ts";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import type { RunMode } from "#/lib/api/index.ts";
import { runModeLabel } from "#/lib/schedules.ts";

const appRoute = getRouteApi("/_app");

/** The agent tools the org turns on or off for everyone (docs/settings.md, "Agent tools"). */
const toggles: {
	name: string;
	title: string;
	description: string;
	note?: string;
}[] = [
	{
		name: "tools.web_search",
		title: "Web search",
		description:
			"Agents can search the web for sources without opening a browser.",
		note: "Search queries are processed outside India.",
	},
	{
		name: "tools.memory",
		title: "Memory",
		description:
			"Agents can remember facts and preferences, and recall them later.",
	},
	{
		name: "memory.spaces",
		title: "Shared spaces remember too",
		description:
			"A shared Slack channel keeps its own memory, apart from each person's.",
	},
	{
		name: "tools.ask_member",
		title: "Ask a teammate",
		description:
			"Agents can ask other people here a question; each person can still turn this off for themselves.",
	},
	{
		name: "tools.schedules",
		title: "Schedules",
		description: "Agents can run on their own at set times.",
	},
];

const creation = [
	{ value: "ask", label: "Ask first" },
	{ value: "run", label: "Set up straight away" },
];
const modes = (Object.keys(runModeLabel) as RunMode[]).map((value) => ({
	value,
	label: runModeLabel[value],
}));

/** Organization-wide settings; everyone sees them, only org admins change them. */
export function OrganizationSection() {
	const { me } = appRoute.useLoaderData();
	const { values, error, change } = useSettings("org");
	const locked = values === null || !me.is_admin;
	const on = (name: string) => values?.[name] !== "off";
	return (
		<div className="flex flex-col gap-8">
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
								<Switch
									aria-label={t.title}
									checked={on(t.name)}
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
			<SettingsGroup id="schedule-rules-h" title="Scheduled runs">
				<SettingsCard>
					<Choice
						title="When an agent sets up a schedule"
						description="Ask first sends it to the agent's deciders for an OK."
						value={String(values?.["schedules.creation"] ?? "ask")}
						options={creation}
						disabled={locked}
						onChange={(v) => void change("schedules.creation", v)}
					/>
					<Choice
						title="The most a scheduled run may do"
						description="No one is there to watch a scheduled run, so this caps every schedule; a schedule can only ask for less."
						value={String(values?.["schedules.run_mode"] ?? "writes_ask")}
						options={modes}
						disabled={locked}
						onChange={(v) => void change("schedules.run_mode", v)}
					/>
				</SettingsCard>
			</SettingsGroup>
			{error ? (
				<p role="alert" className="m-0 text-[12px] text-danger-foreground">
					{error}
				</p>
			) : null}
		</div>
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
