import { getRouteApi, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";
import { BusyButton, InlineError } from "#/components/app/form.tsx";
import {
	Quiet,
	SettingRow,
	SettingsCard,
	SettingsGroup,
	SettingsHeader,
} from "#/components/settings/parts.tsx";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "#/components/ui/alert-dialog.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "#/components/ui/select.tsx";
import { type Agent, api, type Channel } from "#/lib/api/index.ts";
import { brand } from "#/lib/brand.ts";
import { errorText } from "#/lib/errors.ts";
import { ifServed, isUnserved } from "#/lib/served.ts";
import { agentError, takeSlackOutcome } from "#/lib/slack.ts";

const appRoute = getRouteApi("/_app");

const CHANNELS = "/v1/channels";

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
	// removing the app is org-wide, so it asks first
	const [removing, setRemoving] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		// the core mounts the channel routes only where a Slack app is configured; a 404 is asked once
		const r = await ifServed(CHANNELS, api.channels.list);
		setSlack(
			r
				? (r.channels.find((c) => c.kind === "slack") ?? {
						kind: "slack",
						enabled: false,
						linked: false,
					})
				: isUnserved(CHANNELS)
					? "off"
					: "failed",
		);
	}, []);
	useEffect(() => {
		void refresh();
		if (me.is_admin)
			api.agents().then(
				(r) =>
					setTeamAgents(r.items.filter((a) => a.kind === "team" && a.enabled)),
				() => {},
			);
	}, [refresh, me.is_admin]);

	const run = async (
		go: () => Promise<void>,
		words: (e: unknown) => string = errorText,
	) => {
		setBusy(true);
		setProblem(null);
		try {
			await go();
		} catch (e) {
			setProblem(words(e));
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
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow="Connections" title="Slack">
				Talk to your agent in Slack, and get asks for your OK there. Your
				agent's access stays the same as on the web.
			</SettingsHeader>
			{outcome ? (
				<output
					className={`m-0 block rounded-row px-3 py-2.5 text-ui ${outcome.ok ? "bg-ok-soft text-ok-text shadow-ring-ok" : "bg-danger-soft text-danger-text shadow-ring-danger"}`}
				>
					{outcome.text}
				</output>
			) : null}
			{slack === null ? (
				<Quiet>Loading…</Quiet>
			) : slack === "off" ? (
				<Quiet>
					Slack isn't set up for {brand.name} yet.{" "}
					{me.is_admin
						? `Once it is, you can add ${brand.name} to your Slack workspace here.`
						: "Once it is, an org admin adds it to your Slack workspace, then you can link your account here."}
				</Quiet>
			) : slack === "failed" ? (
				<div className="flex flex-wrap items-center gap-3">
					<Quiet>Slack couldn't be loaded.</Quiet>
					<Button
						size="sm"
						variant="outline"
						onClick={() => {
							setSlack(null);
							void refresh();
						}}
					>
						Try again
					</Button>
				</div>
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
										<BusyButton
											size="sm"
											variant="ghost"
											busy={busy}
											onClick={() =>
												setRemoving(slack.installation?.id ?? null)
											}
										>
											Remove
										</BusyButton>
									) : (
										<BusyButton
											size="sm"
											busy={busy}
											onClick={() => away(api.channels.installSlack)}
										>
											Add to Slack
										</BusyButton>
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
													void run(
														() =>
															api.channels.setAgent(id, v === OWN ? null : v),
														agentError,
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
											<BusyButton
												size="sm"
												variant="outline"
												busy={busy}
												onClick={() => run(() => api.channels.unlink("slack"))}
											>
												Unlink
											</BusyButton>
										) : (
											<BusyButton
												size="sm"
												busy={busy}
												onClick={() => away(api.channels.linkSlack)}
											>
												Link Slack
											</BusyButton>
										)
									}
								/>
							</SettingsCard>
						</SettingsGroup>
					) : null}
				</>
			)}
			<InlineError>{problem}</InlineError>
			<p className="m-0 text-meta text-muted-foreground">
				This is for talking to your agent. To let agents read and post in Slack
				for you, turn on Slack in{" "}
				<Link
					to="."
					search={(prev) => ({ ...prev, settings: "tools" as const })}
					className="text-soft-foreground underline underline-offset-3 hover:text-foreground"
				>
					Tools
				</Link>
				.
			</p>
			<AlertDialog
				open={removing !== null}
				onOpenChange={(open) => {
					if (!open) setRemoving(null);
				}}
			>
				<AlertDialogContent className="w-[400px]">
					<AlertDialogHeader>
						<AlertDialogTitle>Remove {brand.name} from Slack?</AlertDialogTitle>
						<AlertDialogDescription>
							No one in your workspace can talk to their agent in Slack until an
							admin adds it again.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Keep it</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								const id = removing;
								setRemoving(null);
								if (id) void run(() => api.channels.remove(id));
							}}
						>
							Remove from Slack
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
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
