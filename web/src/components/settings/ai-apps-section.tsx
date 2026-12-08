import { useId, useRef, useState } from "react";
import { Dot } from "#/components/agent/run-on.tsx";
import { BusyButton, InlineError } from "#/components/app/form.tsx";
import {
	Quiet,
	SettingsCard,
	SettingsHeader,
	Toggle,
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
	type LocalSource,
	type LocalSources,
	refreshSources,
	type SourceKind,
	unavailableText,
	useLocalSources,
} from "#/lib/local-sources.ts";

/** Each app's official install page. */
const installPage: Record<SourceKind, string> = {
	claude: "https://docs.claude.com/en/docs/claude-code/setup",
	codex: "https://developers.openai.com/codex/cli",
	agy: "https://antigravity.google",
};

/**
 * The person's own AI apps on this Mac, which a chat can run on: whether each is ready, and the
 * one step it needs. Only in the Mac app; the nav leaves it out anywhere else.
 */
export function AiAppsSection() {
	const { bridge, sources, checked } = useLocalSources();
	return (
		<div className="flex flex-col gap-6">
			<SettingsHeader eyebrow="On this Mac" title="AI apps">
				Chats can run on your own AI apps. When one can't answer, Mandate's
				model does.
			</SettingsHeader>
			{!bridge ? (
				<Quiet>AI apps are managed in Mandate for Mac.</Quiet>
			) : !checked ? (
				<Quiet>Checking…</Quiet>
			) : sources.length ? (
				<SettingsCard>
					{sources.map((s) => (
						<AppRow key={s.kind} source={s} bridge={bridge} />
					))}
				</SettingsCard>
			) : (
				<Quiet>No AI apps to show on this Mac.</Quiet>
			)}
		</div>
	);
}

/** What the row says under the app's name. */
function details(s: LocalSource): string {
	if (s.kind === "agy" && s.unavailableReason === "signed_out")
		return "Sign in from the Antigravity app";
	const why = unavailableText(s);
	const facts =
		s.auth === "signed_in" ? [s.account?.email, s.account?.plan] : [];
	return [why, s.version, ...facts].filter(Boolean).join(" · ");
}

function AppRow({
	source: s,
	bridge,
}: {
	source: LocalSource;
	bridge: LocalSources;
}) {
	const line = useId();
	const [busy, setBusy] = useState(false);
	const [signingIn, setSigningIn] = useState(false);
	const [confirm, setConfirm] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const cancelled = useRef(false);

	const run = async (step: () => Promise<unknown>) => {
		setBusy(true);
		setError(null);
		try {
			await step();
		} catch {
			setError("The Mac app didn't answer. Try again.");
		}
		await refreshSources(bridge, true);
		setBusy(false);
	};
	const failed = (r: { ok: true } | { ok: false; message: string }) => {
		if (!r.ok) setError(r.message);
	};

	const signIn = (kind: "claude" | "codex") =>
		run(async () => {
			cancelled.current = false;
			setSigningIn(true);
			const r = await bridge.signIn(kind).finally(() => setSigningIn(false));
			if (!cancelled.current) failed(r);
		});

	const installed = s.installed && s.unavailableReason !== "not_installed";
	const canSignIn =
		installed &&
		s.kind !== "agy" &&
		s.unavailableReason !== "too_old" &&
		s.auth === "signed_out";
	const kind = s.kind;

	return (
		<li className="flex min-h-[60px] flex-col justify-center gap-2.5 border-border border-t-[0.5px] px-5 py-3 first:border-t-0">
			<div className="flex items-center gap-4">
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<span className="flex items-center gap-2 font-medium text-body">
						<Dot status={s.status} />
						{s.displayName}
						{s.beta ? (
							<span className="font-normal text-meta text-muted-foreground">
								Beta
							</span>
						) : null}
					</span>
					<span
						id={line}
						className="text-meta text-muted-foreground tabular-nums"
					>
						{signingIn ? "Finish in your browser…" : details(s)}
						{installed ? null : (
							<>
								{" · "}
								<a
									href={installPage[s.kind]}
									target="_blank"
									rel="noopener noreferrer nofollow"
									className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
								>
									How to install
								</a>
							</>
						)}
					</span>
				</div>
				{signingIn ? (
					<Button
						variant="outline"
						size="sm"
						onClick={() => {
							cancelled.current = true;
							void bridge.cancelSignIn();
						}}
					>
						Cancel
					</Button>
				) : kind !== "agy" && canSignIn ? (
					<BusyButton
						variant="outline"
						size="sm"
						busy={busy}
						aria-describedby={line}
						onClick={() => void signIn(kind)}
					>
						Sign in
					</BusyButton>
				) : installed && s.auth === "signed_in" ? (
					<BusyButton
						variant="outline"
						size="sm"
						busy={busy}
						aria-describedby={line}
						onClick={() => setConfirm(true)}
					>
						Sign out
					</BusyButton>
				) : (
					<BusyButton
						variant="outline"
						size="sm"
						busy={busy}
						aria-describedby={line}
						onClick={() => void run(() => Promise.resolve())}
					>
						Check again
					</BusyButton>
				)}
				{s.beta && installed ? (
					<Toggle
						aria-label={`Use ${s.displayName}`}
						aria-describedby={line}
						checked={s.status !== "disabled"}
						readOnly={busy}
						onCheckedChange={(on) =>
							void run(() => bridge.setEnabled("agy", on))
						}
					/>
				) : null}
			</div>
			<InlineError>{error}</InlineError>
			<AlertDialog open={confirm} onOpenChange={setConfirm}>
				<AlertDialogContent className="w-[400px]">
					<AlertDialogHeader>
						<AlertDialogTitle>Sign out of {s.displayName}?</AlertDialogTitle>
						<AlertDialogDescription>
							This signs {s.displayName} out on this Mac, in Terminal too.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Keep it</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								setConfirm(false);
								void run(async () => failed(await bridge.signOut(kind)));
							}}
						>
							Sign out
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</li>
	);
}
