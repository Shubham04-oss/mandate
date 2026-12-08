import { getRouteApi, useRouter } from "@tanstack/react-router";
import { type FormEvent, useRef, useState } from "react";
import { toast } from "sonner";
import { BusyButton, InlineError } from "#/components/app/form.tsx";
import {
	CodeInput,
	MfaFactor,
	PersonAvatar,
} from "#/components/auth/parts.tsx";
import {
	SettingRow,
	SettingsCard,
	SettingsHeader,
	SettingsScene,
} from "#/components/settings/parts.tsx";
import { Button } from "#/components/ui/button.tsx";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "#/components/ui/dialog.tsx";
import { ApiError, api, type MfaSetup } from "#/lib/api/index.ts";
import { errorText } from "#/lib/errors.ts";
import { OTP_LENGTH } from "#/lib/otp.ts";
import { roleLabel } from "#/lib/people.ts";

const appRoute = getRouteApi("/_app");

/** Who you are here. Read-only until the core can change a name (ORY-169); the password resets by email. */
export function AccountSection() {
	const { me } = appRoute.useLoaderData();
	const [sending, setSending] = useState(false);
	// on at once after setup here, before the app's `me` reloads
	const [mfaOn, setMfaOn] = useState(me.mfa_enabled);
	const email = me.person.email;
	const sendReset = async () => {
		if (!email) return;
		setSending(true);
		try {
			await api.auth.forgotPassword(email);
			toast(`We sent a link to ${email} to set a new password.`);
		} catch (e) {
			toast(errorText(e));
		} finally {
			setSending(false);
		}
	};
	return (
		<SettingsScene
			scene="galaxy-tilted"
			art={
				<PersonAvatar
					person={me.person}
					className="size-24 text-title shadow-[0_0_0_4px_#0000004d,0_10px_18px_#000000b3]"
				/>
			}
		>
			<SettingsHeader eyebrow="Account" title={me.person.name}>
				{roleLabel[me.role]} at {me.org.name}.
			</SettingsHeader>
			<SettingsCard>
				<SettingRow
					title="Email"
					description="Where sign-in links and codes are sent."
					control={
						<span className="truncate text-ui text-soft-foreground">
							{email}
						</span>
					}
				/>
				<SettingRow
					title="Password"
					description="Get a link by email to set a new one."
					control={
						<Button
							variant="secondary"
							size="sm"
							disabled={!email || sending}
							onClick={sendReset}
						>
							{sending ? "Sending…" : "Send link"}
						</Button>
					}
				/>
				<SettingRow
					title="Two-step sign-in"
					description={
						mfaOn
							? "A code from your authenticator app is asked at sign-in."
							: "Ask for a code from an authenticator app at sign-in."
					}
					control={<TwoStepSetup on={mfaOn} onEnabled={() => setMfaOn(true)} />}
				/>
			</SettingsCard>
		</SettingsScene>
	);
}

/** Why a code didn't turn two-step on, in plain words; `expired` means the QR must be fetched again. */
function codeError(e: unknown): { text: string; expired?: true } {
	if (e instanceof ApiError && e.code === "pending_expired")
		return {
			text: "This setup timed out. Try again to get a new QR code.",
			expired: true,
		};
	return {
		text: errorText(e, {
			code_invalid: "That code isn't right. Enter the one your app shows now.",
			code_expired: "That code has expired. Enter the one your app shows now.",
		}),
	};
}

/** "On", or "Set up" and its dialog: scan the QR (or type its key), then enter the code it shows. */
export function TwoStepSetup({
	on,
	onEnabled,
}: {
	on: boolean;
	onEnabled: () => void;
}) {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	// kept between openings, so a QR already scanned still works
	const [setup, setSetup] = useState<MfaSetup | null>(null);
	const [loading, setLoading] = useState(false);
	const [checking, setChecking] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// a new key clears the six wells after a wrong code
	const [attempt, setAttempt] = useState(0);
	// "Set up" is gone once it's on, so focus lands on the "On" that replaced it
	const onText = useRef<HTMLSpanElement>(null);

	const fetchSetup = async () => {
		setLoading(true);
		setError(null);
		try {
			setSetup(await api.auth.mfaSetup());
		} catch (e) {
			setError(errorText(e));
		} finally {
			setLoading(false);
		}
	};

	const enable = async (e: FormEvent<HTMLFormElement>) => {
		e.preventDefault();
		if (!setup || checking) return;
		const code = String(new FormData(e.currentTarget).get("code") ?? "");
		if (code.length !== OTP_LENGTH) {
			setError(`Enter the ${OTP_LENGTH}-digit code your app shows.`);
			return;
		}
		setChecking(true);
		setError(null);
		try {
			await api.auth.mfaEnable({ challenge: setup.challenge, code });
			setOpen(false);
			onEnabled();
			toast(
				"Two-step sign-in is on. You'll enter a code next time you sign in.",
			);
			void router.invalidate();
		} catch (err) {
			const { text, expired } = codeError(err);
			setError(text);
			if (expired) setSetup(null);
			setAttempt((n) => n + 1);
		} finally {
			setChecking(false);
		}
	};

	return (
		<>
			{on ? (
				<span
					ref={onText}
					tabIndex={-1}
					className="text-ui text-soft-foreground outline-none"
				>
					On
				</span>
			) : (
				<Button
					variant="secondary"
					size="sm"
					onClick={() => {
						setOpen(true);
						if (!setup) void fetchSetup();
					}}
				>
					Set up
				</Button>
			)}
			<Dialog
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					if (!next) setError(null);
				}}
			>
				<DialogContent
					className="w-[420px]"
					finalFocus={() => onText.current ?? true}
				>
					<DialogBody>
						<DialogHeader>
							<DialogTitle>Set up two-step sign-in</DialogTitle>
							<DialogDescription>
								Scan the QR code with an authenticator app, then enter the{" "}
								{OTP_LENGTH}-digit code it shows.
							</DialogDescription>
						</DialogHeader>
						<form
							id="two-step-form"
							onSubmit={enable}
							className="flex flex-col gap-4"
						>
							<MfaFactor setup={setup} />
							<CodeInput
								key={attempt}
								id="two-step-code"
								label="Code from your authenticator app"
								autoFocus={attempt > 0}
							/>
							<InlineError>{error}</InlineError>
						</form>
						<DialogFooter className="justify-end">
							{!setup && !loading && error ? (
								<Button
									type="button"
									variant="outline"
									onClick={() => void fetchSetup()}
								>
									Try again
								</Button>
							) : (
								<Button
									type="button"
									variant="outline"
									onClick={() => setOpen(false)}
								>
									Cancel
								</Button>
							)}
							<BusyButton
								type="submit"
								form="two-step-form"
								busy={checking || !setup}
								saving={checking ? "Checking…" : undefined}
							>
								Turn on
							</BusyButton>
						</DialogFooter>
					</DialogBody>
				</DialogContent>
			</Dialog>
		</>
	);
}
