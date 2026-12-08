import {
	SettingRow,
	SettingsCard,
	SettingsGroup,
	SettingsHeader,
	Toggle,
} from "#/components/settings/parts.tsx";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import {
	type Clock,
	clock,
	formatTime,
	reduceMotion,
	usePref,
	writePref,
} from "#/lib/preferences.ts";

export function AppearanceSection() {
	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow="On this device" title="Display">
				How oryxa looks in this browser. Your other devices keep their own.
			</SettingsHeader>
			<SettingsGroup id="display-h" title="Motion and time">
				<SettingsCard>
					<MotionRow />
					<ClockRow />
				</SettingsCard>
			</SettingsGroup>
		</div>
	);
}

function MotionRow() {
	const on = usePref(reduceMotion);
	return (
		<SettingRow
			title="Reduce motion"
			description="Calms the app's animations. When your device asks for less motion, they're calm anyway."
			control={
				<Toggle
					aria-label="Reduce motion"
					checked={on}
					onCheckedChange={(next) => writePref(reduceMotion, next)}
				/>
			}
		/>
	);
}

// An afternoon time shows the difference between the formats best.
const afternoon = new Date(2026, 0, 1, 14, 30).toISOString();

const clockOptions: { value: Clock; label: string }[] = [
	{ value: "system", label: `System (${formatTime(afternoon, "system")})` },
	{ value: "12", label: `12-hour (${formatTime(afternoon, "12")})` },
	{ value: "24", label: `24-hour (${formatTime(afternoon, "24")})` },
];

function ClockRow() {
	const value = usePref(clock);
	return (
		<SettingRow
			title="Time format"
			description="For times across oryxa, such as in Recent chats."
			control={
				<Select
					value={value}
					onValueChange={(next) => {
						if (next) writePref(clock, clock.parse(next));
					}}
					items={clockOptions}
				>
					<SelectTrigger aria-label="Time format" className="min-w-40">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{clockOptions.map((o) => (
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
