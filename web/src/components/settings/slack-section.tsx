import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import {
	SettingRow,
	SettingsCard,
	SettingsGroup,
	SettingsHeader,
} from "#/components/settings/parts.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import { type Agent, ApiError, api, type Channel } from "#/lib/api/index.ts";
import { takeSlackOutcome } from "#/lib/slack.ts";

const appRoute = getRouteApi("/_app");

/** "Each person's own agent", the value a cleared choice stands for. */
const OWN = "own";

/**
 * Slack: an org admin adds oryxa to the workspace and picks which agent answers there; each person
 * links their own Slack account so the core knows who is speaking. Slack's pages do the sign-ins,
 * and the core keeps the tokens.
 */
export function SlackSection() {
	const { me } = appRoute.useLoaderData();
	const [slack, setSlack] = useState<Channel | null | "off" | "failed">(null);
	const [teamAgents, setTeamAgents] = useState<Agent[]>([]);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	const [outcome] = useState(takeSlackOutcome);

	const refresh = useCallback(
		() =>
			api.channels.list().then(
				(r) =>
					setSlack(
						r.channels.find((c) => c.kind === "slack") ?? {
							kind: "slack",
							enabled: false,
							linked: false,
						},
					),
				// the core mounts the channel routes only where a Slack app is configured
				(e) =>
					setSlack(
						e instanceof ApiError && e.status === 404 ? "off" : "failed",
					),
			),
		[],
	);
	useEffect(() => {
		void refresh();
		if (me.is_admin)
			api.agents().then(
				(r) =>
					setTeamAgents(r.items.filter((a) => a.kind === "team" && a.enabled)),
				() => {},
			);
	}, [refresh, me.is_admin]);

	const run = async (go: () => Promise<void>) => {
		setBusy(true);
		setProblem(null);
		try {
			await go();
		} catch (e) {
			setProblem(
				e instanceof ApiError
					? e.message
					: "That didn't go through. Try again.",
			);
		} finally {
			setBusy(false);
			void refresh();
		}
	};
	// Slack's own page; it sends the browser back to /settings/channels
	const away = (start: () => Promise<{ url: string }>) =>
		run(async () => {
			const { url } = await start();
			window.location.assign(url);
		});

	return (
		<div className="flex flex-col gap-8">
			<SettingsHeader eyebrow="Connections" title="Slack">
				Talk to your agent in Slack, and get asks for your OK there. Your
				agent's access stays the same as on the web.
			</SettingsHeader>
			{outcome ? (
				<output
					className={`m-0 block rounded-lg px-3 py-2.5 text-[12.5px] ${outcome.ok ? "bg-hover text-foreground" : "bg-hover text-danger-foreground"}`}
				>
					{outcome.text}
				</output>
			) : null}
			{slack === null ? (
				<Quiet>Loading…</Quiet>
			) : slack === "off" ? (
				<Quiet>Slack isn't set up for this workspace yet.</Quiet>
			) : slack === "failed" ? (
				<Quiet>Slack couldn't be loaded. Try again in a moment.</Quiet>
			) : (
				<>
					<SettingsGroup id="slack-workspace-h" title="Your workspace">
						<SettingsCard>
							<SettingRow
								title={
									slack.enabled ? "oryxa is in Slack" : "Add oryxa to Slack"
								}
								description={
									slack.enabled
										? "People who link their account can talk to their agent there."
										: me.is_admin
											? "Installs the oryxa app in your Slack workspace. Slack asks you to confirm."
											: "An org admin adds oryxa to your Slack workspace first."
								}
								control={
									!me.is_admin ? null : slack.enabled && slack.installation ? (
										<Button
											size="sm"
											variant="ghost"
											disabled={busy}
											onClick={() => {
												const id = slack.installation?.id;
												if (id) void run(() => api.channels.remove(id));
											}}
										>
											Remove
										</Button>
									) : (
										<Button
											size="sm"
											disabled={busy}
											onClick={() => away(api.channels.installSlack)}
										>
											Add to Slack
										</Button>
									)
								}
							/>
							{me.is_admin && slack.installation ? (
								<SettingRow
									title="Who answers in Slack"
									description="Each person's own agent, or one team agent for everyone."
									control={
										<AgentChoice
											value={slack.installation.agent ?? OWN}
											agents={teamAgents}
											disabled={busy}
											onChange={(v) => {
												const id = slack.installation?.id;
												if (id)
													void run(() =>
														api.channels.setAgent(id, v === OWN ? null : v),
													);
											}}
										/>
									}
								/>
							) : null}
						</SettingsCard>
					</SettingsGroup>
					{slack.enabled ? (
						<SettingsGroup id="slack-you-h" title="You">
							<SettingsCard>
								<SettingRow
									title="Your Slack account"
									description={
										slack.linked
											? "Linked. Messages you send oryxa in Slack run as you."
											: "Sign in with Slack once, so your messages there run as you."
									}
									control={
										slack.linked ? (
											<Button
												size="sm"
												variant="outline"
												disabled={busy}
												onClick={() => run(() => api.channels.unlink("slack"))}
											>
												Unlink
											</Button>
										) : (
											<Button
												size="sm"
												disabled={busy}
												onClick={() => away(api.channels.linkSlack)}
											>
												Link Slack
											</Button>
										)
									}
								/>
							</SettingsCard>
						</SettingsGroup>
					) : null}
				</>
			)}
			{problem ? (
				<p role="alert" className="m-0 text-[12px] text-danger-foreground">
					{problem}
				</p>
			) : null}
		</div>
	);
}

function AgentChoice({
	value,
	agents,
	disabled,
	onChange,
}: {
	value: string;
	agents: Agent[];
	disabled: boolean;
	onChange: (value: string) => void;
}) {
	const options = [
		{ value: OWN, label: "Each person's own agent" },
		...agents.map((a) => ({ value: a.id, label: a.name })),
	];
	return (
		<Select
			value={value}
			disabled={disabled}
			onValueChange={(next) => {
				if (next) onChange(String(next));
			}}
			items={options}
		>
			<SelectTrigger aria-label="Who answers in Slack" className="min-w-48">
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
	);
}

function Quiet({ children }: { children: React.ReactNode }) {
	return <p className="m-0 text-[13px] text-muted-foreground">{children}</p>;
}
