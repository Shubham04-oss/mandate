import { useCallback, useEffect, useState } from "react";
import {
	SettingRow,
	SettingsCard,
	SettingsGroup,
	SettingsHeader,
} from "#/components/settings/parts.tsx";
import { useSettings } from "#/components/settings/use-settings.ts";
import { Button } from "#/components/ui/button.tsx";
import { Switch } from "#/components/ui/switch.tsx";
import { ApiError, api, type Memory, type Schedule } from "#/lib/api/index.ts";
import { clock, formatWhen, usePref } from "#/lib/preferences.ts";
import { runModeLabel, whenText } from "#/lib/schedules.ts";

/** Your agent's own settings: who may ask you through it, what it remembers, and what it runs. */
export function AgentSection() {
	return (
		<div className="flex flex-col gap-8">
			<SettingsHeader eyebrow="You" title="Your agent">
				What your agent keeps about you and does on its own. Changes here are
				yours alone.
			</SettingsHeader>
			<AskMe />
			<Remembers />
			<Schedules />
		</div>
	);
}

function AskMe() {
	const { values, error, change } = useSettings("member");
	const on = values?.["ask_member.accept"] !== "off";
	return (
		<SettingsGroup id="ask-h" title="Teammates">
			<SettingsCard>
				<SettingRow
					title="Teammates can ask me"
					description="Their agents may send you questions, which wait in Requests until you answer, decline or hand them to your agent."
					control={
						<Switch
							aria-label="Teammates can ask me"
							checked={on}
							disabled={values === null}
							onCheckedChange={(next) =>
								void change("ask_member.accept", next ? "on" : "off")
							}
						/>
					}
					note={error ?? undefined}
				/>
			</SettingsCard>
		</SettingsGroup>
	);
}

/** Loaded rows, or why there are none: not set up on this workspace, or a failed load. */
type Load<T> = { rows: T[] } | { off: true } | { failed: true } | null;

function Remembers() {
	const timeFormat = usePref(clock);
	const [load, setLoad] = useState<Load<Memory>>(null);
	const [problem, setProblem] = useState<string | null>(null);
	useEffect(() => {
		api.memory.list().then(
			(r) => setLoad({ rows: r.memories }),
			// the core mounts memory only where it's set up
			(e) =>
				setLoad(
					e instanceof ApiError && e.status === 404
						? { off: true }
						: { failed: true },
				),
		);
	}, []);
	const forget = async (m: Memory) => {
		setProblem(null);
		try {
			await api.memory.forget(m.id);
			setLoad((l) =>
				l && "rows" in l ? { rows: l.rows.filter((x) => x.id !== m.id) } : l,
			);
		} catch (e) {
			setProblem(
				e instanceof ApiError
					? e.message
					: "That didn't go through. Try again.",
			);
		}
	};
	return (
		<SettingsGroup id="memory-h" title="What it remembers">
			<SettingsCard>
				{load === null ? (
					<Quiet>Loading…</Quiet>
				) : "off" in load ? (
					<Quiet>Memory isn't set up on this workspace yet.</Quiet>
				) : "failed" in load ? (
					<Quiet>What your agent remembers couldn't be loaded.</Quiet>
				) : load.rows.length === 0 ? (
					<Quiet>
						Nothing yet. When you tell your agent to remember something, it
						shows here.
					</Quiet>
				) : (
					load.rows.map((m) => (
						<SettingRow
							key={m.id}
							title={<span className="font-normal">{m.text}</span>}
							description={`Saved ${formatWhen(m.saved_at, timeFormat)}`}
							control={
								<Button size="sm" variant="outline" onClick={() => forget(m)}>
									Forget
								</Button>
							}
						/>
					))
				)}
			</SettingsCard>
			{problem ? <Problem>{problem}</Problem> : null}
		</SettingsGroup>
	);
}

function Schedules() {
	const timeFormat = usePref(clock);
	const [load, setLoad] = useState<Load<Schedule>>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const refresh = useCallback(
		() =>
			api.schedules.list().then(
				(r) => setLoad({ rows: r.schedules }),
				(e) =>
					setLoad(
						e instanceof ApiError && e.status === 404
							? { off: true }
							: { failed: true },
					),
			),
		[],
	);
	useEffect(() => {
		void refresh();
	}, [refresh]);
	const act = async (go: () => Promise<void>) => {
		setProblem(null);
		try {
			await go();
		} catch (e) {
			setProblem(
				e instanceof ApiError
					? e.message
					: "That didn't go through. Try again.",
			);
		}
		void refresh();
	};
	return (
		<SettingsGroup id="schedules-h" title="Schedules">
			<SettingsCard>
				{load === null ? (
					<Quiet>Loading…</Quiet>
				) : "off" in load ? (
					<Quiet>Schedules aren't set up on this workspace yet.</Quiet>
				) : "failed" in load ? (
					<Quiet>Schedules couldn't be loaded.</Quiet>
				) : load.rows.length === 0 ? (
					<Quiet>
						None yet. Ask your agent to do something every morning, or once next
						week, and it shows here.
					</Quiet>
				) : (
					load.rows.map((s) => {
						const paused = s.state === "paused";
						return (
							<SettingRow
								key={s.id}
								title={s.title}
								description={[
									whenText(s.when, timeFormat),
									paused
										? "Paused"
										: s.next_run_at
											? `Next ${formatWhen(s.next_run_at, timeFormat)}`
											: "Won't run again",
									runModeLabel[s.effective_run_mode],
									s.target === "slack" ? "In Slack" : "On the web",
								].join(" · ")}
								control={
									<div className="flex flex-none gap-1.5">
										<Button
											size="sm"
											variant="outline"
											onClick={() =>
												act(() =>
													api.schedules.update(s.id, {
														state: paused ? "active" : "paused",
													}),
												)
											}
										>
											{paused ? "Resume" : "Pause"}
										</Button>
										<Button
											size="sm"
											variant="ghost"
											onClick={() => act(() => api.schedules.remove(s.id))}
										>
											Remove
										</Button>
									</div>
								}
							/>
						);
					})
				)}
			</SettingsCard>
			{problem ? <Problem>{problem}</Problem> : null}
		</SettingsGroup>
	);
}

function Quiet({ children }: { children: React.ReactNode }) {
	return (
		<li className="px-4 py-3.5 text-[12.5px] text-muted-foreground">
			{children}
		</li>
	);
}

function Problem({ children }: { children: React.ReactNode }) {
	return (
		<p role="alert" className="m-0 text-[12px] text-danger-foreground">
			{children}
		</p>
	);
}
